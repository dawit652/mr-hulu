import { HttpClient, type HttpClientOptions, type JsonResponse } from "./http.js";
import { parseConfig, parseMatch, type ParseOptions } from "./normalize.js";
import type { Match, SportConfig } from "./types.js";

export const endpoints = {
  match: (id: number) => `/player/sport/events/${id}/`,
  config: "/player/sport/config/",
} as const;

export interface HuluClientOptions extends Partial<HttpClientOptions>, ParseOptions {
  /** Default `locale` query parameter. */
  locale?: string;
}

export interface CallOptions {
  locale?: string;
  signal?: AbortSignal;
}

/**
 * Read-only client for the public sport endpoints.
 *
 * Every method throws a HuluApiError subclass on failure: ForbiddenError,
 * NotFoundError, RateLimitError, ServerError, TimeoutError, NetworkError or
 * ValidationError. Retryable ones have already been retried per the options.
 * getMatch and getConfig skip individual invalid markets or config entries and
 * report them via `onWarning`.
 */
export class HuluClient {
  readonly http: HttpClient;
  private readonly locale: string;
  private readonly parseOptions: ParseOptions;

  constructor({ locale = "en", onWarning, ...httpOptions }: HuluClientOptions = {}) {
    this.http = new HttpClient(httpOptions);
    this.locale = locale;
    this.parseOptions = onWarning ? { onWarning } : {};
  }

  async getMatch(id: number, options: CallOptions = {}): Promise<Match> {
    const res = await this.getMatchResponse(id, options);
    return parseMatch(res.data, res.url, this.parseOptions);
  }

  async getConfig(options: CallOptions = {}): Promise<SportConfig> {
    const res = await this.getConfigResponse(options);
    return parseConfig(res.data, res.url, this.parseOptions);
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

  private get(path: string, { locale = this.locale, signal }: CallOptions): Promise<JsonResponse> {
    return this.http.getJson(path, { query: { locale }, ...(signal ? { signal } : {}) });
  }
}
