import { setTimeout as delay } from "node:timers/promises";
import {
  ForbiddenError,
  HttpError,
  HuluApiError,
  NetworkError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
  isRetryable,
} from "./errors.js";

export interface RetryInfo {
  url: string;
  /** 1-based number of the retry about to happen. */
  attempt: number;
  delayMs: number;
  error: HuluApiError;
}

export interface HttpClientOptions {
  baseUrl: string;
  /** Per-attempt budget covering connect, headers and body. */
  timeoutMs: number;
  /** Retries after the first attempt, for 429, 5xx, timeouts and network errors. 2 = at most 3 attempts. */
  maxRetries: number;
  /** Backoff for attempt n is ~retryBaseDelayMs * 2^n, jittered, capped at retryMaxDelayMs. */
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  /**
   * How many responses (by URL) to remember for conditional requests, dropping
   * the least recently used first. 0 disables conditional requests.
   */
  responseCacheSize: number;
  /** A 429 whose Retry-After exceeds this is thrown immediately instead of waited out. */
  maxRetryAfterMs: number;
  /**
   * Minimum gap between request starts, enforced by `limiter`. By default that
   * limiter is shared by every client in this process for the same API origin. 0 disables.
   */
  minIntervalMs: number;
  /** Identifies this client honestly, with a contact URL. Never a browser string. */
  userAgent: string;
  headers: Record<string, string>;
  onRetry?: (info: RetryInfo) => void;
  // Injection points, mainly for tests.
  fetch: typeof fetch;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  random: () => number;
  /** Spaces request starts. Defaults to the process-wide limiter for baseUrl's origin. */
  limiter?: RateLimiter;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  signal?: AbortSignal;
}

export interface JsonResponse {
  url: string;
  status: number;
  headers: Headers;
  /** Raw body exactly as received. */
  text: string;
  /** Parsed body. Not validated. */
  data: unknown;
  /** True when the server answered 304: this is the remembered response, with the very same `data` object. */
  notModified: boolean;
}

interface CachedResponse {
  etag: string | null;
  lastModified: string | null;
  response: JsonResponse;
}

/** A request shared by every identical call made while it is in flight. */
interface InFlight {
  promise: Promise<JsonResponse>;
  controller: AbortController;
  /** Callers still waiting for it; when this drops to 0 the request is cancelled. */
  waiting: number;
}

export const DEFAULT_HTTP_OPTIONS: HttpClientOptions = {
  baseUrl: "https://api.hulusport.com",
  timeoutMs: 15_000,
  maxRetries: 2,
  retryBaseDelayMs: 1_000,
  retryMaxDelayMs: 30_000,
  maxRetryAfterMs: 120_000,
  responseCacheSize: 256,
  minIntervalMs: 1_000,
  userAgent: "mr-hulu-client/0.1 (+https://github.com/dawit652/mr-hulu)",
  headers: {},
  fetch: (...args) => globalThis.fetch(...args),
  sleep: (ms, signal) => delay(ms, undefined, signal ? { signal } : {}),
  // High resolution, so spacing holds below a millisecond.
  now: () => performance.timeOrigin + performance.now(),
  random: Math.random,
};

/**
 * Spaces request starts at least `intervalMs` apart. Slots are reserved
 * synchronously, so concurrent callers queue up instead of racing.
 * Client-side politeness; unrelated to the server's 429.
 */
export class RateLimiter {
  private nextSlotAt = 0;
  private lastStartAt = -Infinity;
  private pausedUntil = 0;

  /** Reserves the next start slot and returns how long to wait for it (0 = start now). */
  reserve(now: number, intervalMs: number): number {
    const startAt = Math.max(now, this.nextSlotAt);
    if (intervalMs > 0) this.nextSlotAt = startAt + intervalMs;
    return startAt - now;
  }

  /**
   * Call when a reserved slot comes up. Records the start and returns 0 if the
   * previous start was at least `intervalMs` ago and no pause is in force;
   * otherwise returns how much longer to wait. Timers can fire late (for
   * example while a response is being parsed), so reserved slots alone do not
   * guarantee the spacing.
   */
  tryStart(now: number, intervalMs: number): number {
    const earliest = Math.max(this.pausedUntil, this.lastStartAt + intervalMs);
    if (now < earliest) return earliest - now;
    this.lastStartAt = now;
    return 0;
  }

  /** Holds every start until `until`, e.g. for a 429's Retry-After, and moves the queue behind it. */
  pauseUntil(until: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, until);
    this.nextSlotAt = Math.max(this.nextSlotAt, until);
  }

  isPaused(now: number): boolean {
    return now < this.pausedUntil;
  }
}

/** The real API. Over the real network it is never paced faster than one request start per second. */
export const REAL_API_ORIGIN = "https://api.hulusport.com";
export const REAL_API_MIN_INTERVAL_MS = 1_000;

/** True when these options would send real requests to the real API (built-in fetch, real origin). */
export function isRealApiTraffic(options: Pick<HttpClientOptions, "baseUrl" | "fetch">): boolean {
  return options.fetch === DEFAULT_HTTP_OPTIONS.fetch && new URL(options.baseUrl).origin === REAL_API_ORIGIN;
}

const sharedLimiters = new Map<string, RateLimiter>();

/**
 * The process-wide limiter for a base URL's origin. Every client for the same
 * API shares it, so creating a second client cannot double the request rate.
 */
export function sharedLimiter(baseUrl: string): RateLimiter {
  const origin = new URL(baseUrl).origin;
  let limiter = sharedLimiters.get(origin);
  if (!limiter) {
    limiter = new RateLimiter();
    sharedLimiters.set(origin, limiter);
  }
  return limiter;
}

export class HttpClient {
  /** Responses that can be revalidated, least recently used first. */
  private readonly cache = new Map<string, CachedResponse>();
  private readonly inflight = new Map<string, InFlight>();
  readonly options: Readonly<HttpClientOptions>;
  private readonly limiter: RateLimiter;

  constructor(options: Partial<HttpClientOptions> = {}) {
    this.options = { ...DEFAULT_HTTP_OPTIONS, ...options };
    if (isRealApiTraffic(this.options) && this.options.minIntervalMs < REAL_API_MIN_INTERVAL_MS) {
      throw new RangeError(
        `minIntervalMs must be at least ${REAL_API_MIN_INTERVAL_MS} ms against ${REAL_API_ORIGIN}, got ${this.options.minIntervalMs}`,
      );
    }
    this.limiter = this.options.limiter ?? sharedLimiter(this.options.baseUrl);
  }

  buildUrl(path: string, query: RequestOptions["query"] = {}): string {
    const url = new URL(path, this.options.baseUrl);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * GETs JSON. Identical calls made while one is in flight share that request,
   * and a remembered response is revalidated with If-None-Match/If-Modified-Since.
   */
  async getJson(path: string, { query, signal }: RequestOptions = {}): Promise<JsonResponse> {
    const url = this.buildUrl(path, query);
    signal?.throwIfAborted();
    let shared = this.inflight.get(url);
    if (!shared) {
      const controller = new AbortController();
      const entry: InFlight = {
        controller,
        waiting: 0,
        promise: this.request(url, controller.signal).finally(() => {
          if (this.inflight.get(url) === entry) this.inflight.delete(url);
        }),
      };
      this.inflight.set(url, entry);
      shared = entry;
    }
    return this.join(shared, signal);
  }

  /** Waits for a shared request. A caller's signal cancels only its own wait, unless it was the last one waiting. */
  private join(shared: InFlight, signal: AbortSignal | undefined): Promise<JsonResponse> {
    shared.waiting++;
    return new Promise<JsonResponse>((resolve, reject) => {
      let left = false;
      const leave = (): boolean => {
        if (left) return false;
        left = true;
        shared.waiting--;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (shared.waiting === 0) shared.controller.abort(signal!.reason);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (res) => leave() && resolve(res),
        (err: unknown) => leave() && reject(err),
      );
    });
  }

  private async request(url: string, signal: AbortSignal): Promise<JsonResponse> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      await withAbortReason(this.throttle(signal), signal);
      try {
        return await this.attemptOnce(url, signal);
      } catch (err) {
        if (!(err instanceof HuluApiError) || !isRetryable(err)) throw err;
        const delayMs = this.retryDelay(err, attempt);
        if (err instanceof RateLimitError) {
          // The server asked us to slow down: hold every caller sharing the limiter, not just this one.
          this.limiter.pauseUntil(this.options.now() + (err.retryAfterMs ?? delayMs ?? 0));
        }
        if (attempt >= this.options.maxRetries || delayMs === undefined) throw err;
        this.options.onRetry?.({ url, attempt: attempt + 1, delayMs, error: err });
        // After a 429 the next attempt waits out the pause in throttle().
        if (!(err instanceof RateLimitError)) await withAbortReason(this.options.sleep(delayMs, signal), signal);
      }
    }
  }

  private async attemptOnce(url: string, signal: AbortSignal | undefined): Promise<JsonResponse> {
    const { timeoutMs } = this.options;
    const timeout = AbortSignal.timeout(timeoutMs);
    const cached = this.cachedResponse(url);
    let res: Response;
    let text: string;
    try {
      res = await this.options.fetch(url, {
        headers: {
          Accept: "application/json",
          // Explicit so it is the same over http and https (fetch's own default differs).
          "Accept-Encoding": "gzip, deflate, br",
          "User-Agent": this.options.userAgent,
          ...conditionalHeaders(cached),
          ...this.options.headers,
        },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await res.text();
    } catch (err) {
      // Caller cancellation is not an API failure: surface their reason untouched.
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) throw new TimeoutError(url, timeoutMs);
      throw new NetworkError(`Network error requesting ${url}: ${(err as Error).message}`, url, { cause: err });
    }

    // Unchanged since the response we revalidated: hand that back, already parsed.
    if (res.status === 304 && cached) return { ...cached.response, status: 304, notModified: true };
    if (!res.ok) throw toHttpError(res, url, text, this.options.now());

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ValidationError(`Response from ${url} is not valid JSON`, url);
    }
    const response: JsonResponse = { url, status: res.status, headers: res.headers, text, data, notModified: false };
    this.remember(url, response);
    return response;
  }

  /** Waits for this request's start slot on the (usually shared) limiter. */
  private async throttle(signal: AbortSignal | undefined): Promise<void> {
    // Even with no floor (0), a client still waits out a pause set by a 429.
    const interval = Math.max(0, this.options.minIntervalMs);
    let waitMs = this.limiter.reserve(this.options.now(), interval);
    for (;;) {
      if (waitMs > 0) await this.options.sleep(waitMs, signal);
      const now = this.options.now();
      waitMs = this.limiter.tryStart(now, interval);
      if (waitMs <= 0) return;
      // A 429 paused everyone after this slot was reserved: queue again behind the pause.
      if (this.limiter.isPaused(now)) waitMs = this.limiter.reserve(now, interval);
    }
  }

  /** Returns undefined when the server asks us to wait longer than we are willing to. */
  private retryDelay(err: HuluApiError, attempt: number): number | undefined {
    if (err instanceof RateLimitError && err.retryAfterMs !== undefined) {
      return err.retryAfterMs <= this.options.maxRetryAfterMs ? err.retryAfterMs : undefined;
    }
    const { retryBaseDelayMs, retryMaxDelayMs, random } = this.options;
    const ceiling = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attempt);
    // "Equal jitter": wait between 50% and 100% of the ceiling.
    return Math.round(ceiling / 2 + (ceiling / 2) * random());
  }

  /** The remembered response for a URL, marking it most recently used. */
  private cachedResponse(url: string): CachedResponse | undefined {
    const entry = this.cache.get(url);
    if (entry) {
      this.cache.delete(url);
      this.cache.set(url, entry);
    }
    return entry;
  }

  /** Remembers a response that can be revalidated, dropping the least recently used beyond the limit. */
  private remember(url: string, response: JsonResponse): void {
    this.cache.delete(url);
    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");
    if (!etag && !lastModified) return;
    this.cache.set(url, { etag, lastModified, response });
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= this.options.responseCacheSize) break;
      this.cache.delete(oldest);
    }
  }
}

function toHttpError(res: Response, url: string, body: string, nowMs: number): HttpError {
  const snippet = body.slice(0, 500);
  const detail = errorDetail(body);
  const message = `HTTP ${res.status} from ${url}${detail ? `: ${detail}` : ""}`;
  if (res.status === 403) return new ForbiddenError(403, url, snippet, message);
  if (res.status === 404) return new NotFoundError(404, url, snippet, message);
  if (res.status === 429) {
    return new RateLimitError(url, snippet, parseRetryAfter(res.headers.get("retry-after"), nowMs));
  }
  if (res.status >= 500) return new ServerError(res.status, url, snippet, message);
  return new HttpError(res.status, url, snippet, message);
}

function conditionalHeaders(cached: CachedResponse | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  if (cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;
  return headers;
}

/** The API reports errors as `{"detail": "..."}`. */
function errorDetail(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "detail" in parsed && typeof parsed.detail === "string") {
      return parsed.detail;
    }
  } catch {
    // Not JSON (e.g. a CDN HTML error page).
  }
  return undefined;
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/**
 * A cancelled sleep rejects with a generic AbortError. Surface the caller's own
 * abort reason instead, as a cancelled request does.
 */
async function withAbortReason<T>(waiting: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  try {
    return await waiting;
  } catch (err) {
    throw signal?.aborted ? signal.reason : err;
  }
}
