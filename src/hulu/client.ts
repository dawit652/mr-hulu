import { sharedCircuitBreaker, type CircuitBreaker } from "./circuit-breaker.js";
import { HttpClient, REAL_API_ORIGIN, isRealApiTraffic, type HttpClientOptions, type JsonResponse } from "./http.js";
import { parseConfig, parseMatch, type ParseOptions } from "./normalize.js";
import type { Match, SportConfig } from "./types.js";

export const endpoints = {
  match: (id: number) => `/player/sport/events/${id}/`,
  config: "/player/sport/config/",
} as const;

export interface HuluClientOptions extends Partial<HttpClientOptions>, ParseOptions {
  /** Default `locale` query parameter. */
  locale?: string;
  /**
   * Stops every request after a 403 or repeated failures. Defaults to the breaker
   * shared by all clients in this process for the same API (sharedCircuitBreaker).
   * Pass your own for different thresholds or alert hooks, or `false` to turn it
   * off for mocks; turning it off is refused against the real API.
   */
  circuitBreaker?: CircuitBreaker | false;
}

export interface CallOptions {
  locale?: string;
  signal?: AbortSignal;
}

/**
 * Read-only client for the public sport endpoints.
 *
 * Every method throws a HuluApiError subclass on failure: ForbiddenError,
 * NotFoundError, RateLimitError, ServerError, TimeoutError, NetworkError,
 * ValidationError, or CircuitOpenError when the circuit breaker is open and
 * nothing was sent. Retryable ones have already been retried per the options.
 * getMatch and getConfig skip individual invalid markets or config entries and
 * report them via `onWarning`.
 */
export class HuluClient {
  readonly http: HttpClient;
  /** Undefined only when turned off with `circuitBreaker: false`. */
  readonly circuitBreaker: CircuitBreaker | undefined;
  /** Parsed results keyed by response body, so a 304 returns the same object without re-parsing. */
  private readonly parsed = new WeakMap<object, unknown>();
  private readonly locale: string;
  private readonly parseOptions: ParseOptions;

  constructor({ locale = "en", onWarning, circuitBreaker, ...httpOptions }: HuluClientOptions = {}) {
    this.http = new HttpClient(httpOptions);
    if (circuitBreaker === false && isRealApiTraffic(this.http.options)) {
      throw new RangeError(`The circuit breaker cannot be turned off against ${REAL_API_ORIGIN}`);
    }
    this.circuitBreaker = circuitBreaker === false ? undefined : (circuitBreaker ?? sharedCircuitBreaker(this.http.options.baseUrl));
    this.locale = locale;
    this.parseOptions = onWarning ? { onWarning } : {};
  }

  async getMatch(id: number, options: CallOptions = {}): Promise<Match> {
    const res = await this.getMatchResponse(id, options);
    return this.parseOnce(res, () => parseMatch(res.data, res.url, this.parseOptions));
  }

  async getConfig(options: CallOptions = {}): Promise<SportConfig> {
    const res = await this.getConfigResponse(options);
    return this.parseOnce(res, () => parseConfig(res.data, res.url, this.parseOptions));
  }

  /** Unvalidated response, including the raw body text. Used for saving fixtures. */
  async getMatchResponse(id: number, options: CallOptions = {}): Promise<JsonResponse> {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new RangeError(`Match id must be a positive integer, got ${id}`);
    }
    return this.get(endpoints.match(id), options);
  }

  getConfigResponse(options: CallOptions = {}): Promise<JsonResponse> {
    return this.get(endpoints.config, options);
  }

  /** Every request goes through here, and through the circuit breaker. */
  private get(path: string, { locale = this.locale, signal }: CallOptions): Promise<JsonResponse> {
    const request = (requestSignal: AbortSignal | undefined) =>
      this.http.getJson(path, { query: { locale }, ...(requestSignal ? { signal: requestSignal } : {}) });
    return this.circuitBreaker ? this.circuitBreaker.run(path, request, signal) : request(signal);
  }

  /**
   * Parses each response body once. A 304, or a request shared by concurrent
   * calls, returns the same object, so treat results as read-only.
   */
  private parseOnce<T>(res: JsonResponse, parse: () => T): T {
    const body = res.data;
    if (typeof body !== "object" || body === null) return parse();
    if (this.parsed.has(body)) return this.parsed.get(body) as T;
    const value = parse();
    this.parsed.set(body, value);
    return value;
  }
}
