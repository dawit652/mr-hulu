import { endpoints, type CallOptions, type HuluClient } from "./client.js";
import {
  CircuitOpenError,
  ForbiddenError,
  HuluApiError,
  NetworkError,
  RateLimitError,
  ServerError,
  TimeoutError,
  type CircuitOpenReason,
} from "./errors.js";
import type { JsonResponse } from "./http.js";
import type { Match, SportConfig } from "./types.js";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitOpenInfo {
  reason: CircuitOpenReason;
  /** The error that opened the circuit. */
  error: unknown;
  /** The failure streak that tripped it; 0 when a 403 or a failed probe opened it. */
  consecutiveFailures: number;
  cooldownMs: number;
  /** Earliest time the next probe may be sent. */
  retryAt: Date;
  /** True when a failed half-open probe re-opened the circuit. */
  reopened: boolean;
}

export interface CircuitCloseInfo {
  /** How long requests were blocked, from first opening to this close. */
  downtimeMs: number;
}

export interface CircuitBreakerOptions {
  /** Calls in a row that fail with 5xx, a network error or a timeout (each after its retries) before opening. */
  failureThreshold: number;
  /** How long the circuit stays open the first time. */
  cooldownMs: number;
  /** Each failed probe multiplies the cooldown by this, up to maxCooldownMs. */
  cooldownMultiplier: number;
  maxCooldownMs: number;
  /** Alert hook. Defaults to console.error so an open circuit is never silent. */
  onCircuitOpen: (info: CircuitOpenInfo) => void;
  onCircuitClose?: (info: CircuitCloseInfo) => void;
  // Injection point, mainly for tests.
  now: () => number;
}

export const DEFAULT_CIRCUIT_BREAKER_OPTIONS: CircuitBreakerOptions = {
  failureThreshold: 3,
  cooldownMs: 15 * 60_000,
  cooldownMultiplier: 2,
  maxCooldownMs: 4 * 60 * 60_000,
  onCircuitOpen: (info) => console.error("[hulu] circuit opened", info),
  now: () => Date.now(),
};

type Outcome = "success" | "failure" | "forbidden" | "rate_limited" | "neutral";

/** What a finished call says about the API's health. */
function classify(err: unknown): Outcome {
  if (err instanceof ForbiddenError) return "forbidden";
  if (err instanceof ServerError || err instanceof NetworkError || err instanceof TimeoutError) return "failure";
  if (err instanceof RateLimitError) return "rate_limited";
  // The server answered (404, other 4xx, unexpected payload), so it is reachable.
  if (err instanceof HuluApiError && !(err instanceof CircuitOpenError)) return "success";
  // Caller cancellation, bad arguments, bugs: nothing to do with the API.
  return "neutral";
}

/**
 * CLOSED -> OPEN after `failureThreshold` failed calls in a row, or at once on a
 * single 403. While OPEN nothing is sent: new calls fail fast with
 * CircuitOpenError, and calls already admitted (waiting in the rate limiter, in
 * a retry sleep, or in flight) are cancelled. After the cooldown the next call
 * is the one HALF_OPEN probe; other calls keep failing fast until it settles.
 * A successful probe closes the circuit; a failed one re-opens it with a
 * longer cooldown.
 *
 * While CLOSED a 429 neither counts nor resets the streak, since HttpClient
 * already honours Retry-After. A probe answered with 429 re-opens.
 */
export class CircuitBreaker {
  readonly options: Readonly<CircuitBreakerOptions>;
  private current: CircuitState = "CLOSED";
  private failures = 0;
  private cooldownMs: number;
  private openUntil = 0;
  private downSince = 0;
  private reason: CircuitOpenReason = "failures";
  private probing = false;
  /** Replaced each time the circuit opens; aborting it cancels everything admitted before. */
  private epoch = new AbortController();

  constructor(options: Partial<CircuitBreakerOptions> = {}) {
    this.options = { ...DEFAULT_CIRCUIT_BREAKER_OPTIONS, ...options };
    this.cooldownMs = this.options.cooldownMs;
  }

  get state(): CircuitState {
    this.refresh();
    return this.current;
  }

  /**
   * Runs one API call through the breaker. `fn` must hand the given signal to
   * its request, so that opening the circuit can cancel it.
   */
  async run<T>(target: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const { epoch, probe } = this.admit(target);
    try {
      const result = await fn(signal ? AbortSignal.any([epoch.signal, signal]) : epoch.signal);
      this.settle(epoch, probe, "success", undefined);
      return result;
    } catch (err) {
      // The circuit opened while this call was waiting, and cancelled it.
      if (epoch.signal.aborted) throw this.openError(target);
      this.settle(epoch, probe, signal?.aborted ? "neutral" : classify(err), err);
      throw err;
    }
  }

  private refresh(): void {
    if (this.current === "OPEN" && this.options.now() >= this.openUntil) this.current = "HALF_OPEN";
  }

  private admit(target: string): { epoch: AbortController; probe: boolean } {
    this.refresh();
    if (this.current === "OPEN" || (this.current === "HALF_OPEN" && this.probing)) {
      throw this.openError(target);
    }
    const probe = this.current === "HALF_OPEN";
    if (probe) this.probing = true;
    return { epoch: this.epoch, probe };
  }

  private settle(epoch: AbortController, probe: boolean, outcome: Outcome, error: unknown): void {
    // Finished after the circuit had already opened: not evidence about the current state.
    if (epoch !== this.epoch) return;
    if (probe) {
      this.probing = false;
      if (outcome === "neutral") return; // let the next call probe instead
      if (outcome === "success") return this.close();
      return this.open(outcome === "failure" ? "failures" : outcome, error, true);
    }
    if (outcome === "success") this.failures = 0;
    else if (outcome === "forbidden") this.open("forbidden", error, false);
    else if (outcome === "failure" && ++this.failures >= this.options.failureThreshold) {
      this.open("failures", error, false);
    }
  }

  private open(reason: CircuitOpenReason, error: unknown, reopened: boolean): void {
    const now = this.options.now();
    const { cooldownMultiplier, maxCooldownMs } = this.options;
    this.cooldownMs = reopened
      ? Math.min(this.cooldownMs * cooldownMultiplier, maxCooldownMs)
      : this.options.cooldownMs;
    if (!reopened) this.downSince = now;
    const consecutiveFailures = reason === "failures" && !reopened ? this.failures : 0;

    this.current = "OPEN";
    this.reason = reason;
    this.openUntil = now + this.cooldownMs;
    this.failures = 0;
    const cancelled = this.epoch;
    this.epoch = new AbortController();
    cancelled.abort();

    notify(this.options.onCircuitOpen, {
      reason,
      error,
      consecutiveFailures,
      cooldownMs: this.cooldownMs,
      retryAt: new Date(this.openUntil),
      reopened,
    });
  }

  private close(): void {
    this.current = "CLOSED";
    this.failures = 0;
    this.cooldownMs = this.options.cooldownMs;
    notify(this.options.onCircuitClose, { downtimeMs: this.options.now() - this.downSince });
  }

  private openError(target: string): CircuitOpenError {
    return new CircuitOpenError(target, new Date(Math.max(this.openUntil, this.options.now())), this.reason);
  }
}

/** A throwing hook must not be able to break the breaker. */
function notify<T>(hook: ((info: T) => void) | undefined, info: T): void {
  try {
    hook?.(info);
  } catch (err) {
    console.error("[hulu] circuit breaker hook threw", err);
  }
}

/** HuluClient with every call sent through a CircuitBreaker. */
export class GuardedHuluClient {
  constructor(
    readonly client: HuluClient,
    readonly breaker: CircuitBreaker = new CircuitBreaker(),
  ) {}

  getMatch(id: number, options: CallOptions = {}): Promise<Match> {
    return this.breaker.run(
      endpoints.match(id),
      (signal) => this.client.getMatch(id, { ...options, signal }),
      options.signal,
    );
  }

  getConfig(options: CallOptions = {}): Promise<SportConfig> {
    return this.breaker.run(
      endpoints.config,
      (signal) => this.client.getConfig({ ...options, signal }),
      options.signal,
    );
  }

  getMatchResponse(id: number, options: CallOptions = {}): Promise<JsonResponse> {
    return this.breaker.run(
      endpoints.match(id),
      (signal) => this.client.getMatchResponse(id, { ...options, signal }),
      options.signal,
    );
  }

  getConfigResponse(options: CallOptions = {}): Promise<JsonResponse> {
    return this.breaker.run(
      endpoints.config,
      (signal) => this.client.getConfigResponse({ ...options, signal }),
      options.signal,
    );
  }
}
