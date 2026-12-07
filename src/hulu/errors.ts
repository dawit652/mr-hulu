import type { z } from "zod";

/** Base class for every error this client throws. */
export class HuluApiError extends Error {
  constructor(
    message: string,
    readonly url: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Non-2xx response. Subclasses cover the statuses callers usually branch on. */
export class HttpError extends HuluApiError {
  constructor(
    readonly status: number,
    url: string,
    /** First 500 chars of the response body, for logs. */
    readonly bodySnippet: string,
    message = `HTTP ${status} from ${url}`,
  ) {
    super(message, url);
  }
}

/**
 * 403. Usually the CDN/WAF refusing the request. Never retried: repeating the
 * same request will not change the answer, and backing off is the right move.
 */
export class ForbiddenError extends HttpError {}

/** 404, e.g. an event id that does not exist or was removed. */
export class NotFoundError extends HttpError {}

/** 429. `retryAfterMs` is parsed from the Retry-After header when present. */
export class RateLimitError extends HttpError {
  constructor(
    url: string,
    bodySnippet: string,
    readonly retryAfterMs: number | undefined,
  ) {
    super(429, url, bodySnippet);
  }
}

/** 5xx. */
export class ServerError extends HttpError {}

/** The request (including reading the body) exceeded `timeoutMs`. */
export class TimeoutError extends HuluApiError {
  constructor(url: string, readonly timeoutMs: number) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`, url);
  }
}

/** DNS failure, connection reset, TLS error, etc. */
export class NetworkError extends HuluApiError {}

/** The body was not JSON, or did not match the expected schema. */
export class ValidationError extends HuluApiError {
  constructor(
    message: string,
    url: string,
    readonly issues: readonly z.core.$ZodIssue[] = [],
  ) {
    super(message, url);
  }
}

export function isRetryable(err: unknown): boolean {
  return (
    err instanceof RateLimitError ||
    err instanceof ServerError ||
    err instanceof TimeoutError ||
    err instanceof NetworkError
  );
}
