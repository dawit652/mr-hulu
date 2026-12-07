import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HTTP_OPTIONS,
  ForbiddenError,
  HttpClient,
  HttpError,
  HuluClient,
  NetworkError,
  NotFoundError,
  RateLimitError,
  RateLimiter,
  ServerError,
  TimeoutError,
  ValidationError,
  parseRetryAfter,
  type HttpClientOptions,
} from "../src/hulu/index.js";

type Reply = Response | Error | "hang";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** HttpClient wired to a scripted fetch, a no-op sleep that records delays, and fixed jitter. */
function setup(replies: Reply[], options: Partial<HttpClientOptions> = {}) {
  const sleeps: number[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reply = replies.shift();
    if (!reply) throw new Error("fetch called more times than scripted");
    if (reply === "hang") {
      return new Promise((_, reject) => {
        if (init?.signal?.aborted) return reject(init.signal.reason);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const onRetry = vi.fn();
  let clock = 0; // moves only when the client sleeps; these tests make one call at a time
  const http = new HttpClient({
    baseUrl: "https://api.test",
    limiter: new RateLimiter(),
    minIntervalMs: 0,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 1_000,
    random: () => 1,
    fetch: fetch as typeof globalThis.fetch,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    onRetry,
    ...options,
  });
  return { http, fetch, sleeps, onRetry };
}

describe("HttpClient.getJson", () => {
  it("returns parsed JSON, raw text and the full URL", async () => {
    const { http, fetch } = setup([json({ ok: true })]);
    const res = await http.getJson("/x/", { query: { locale: "en", skip: undefined } });
    expect(res).toMatchObject({ url: "https://api.test/x/?locale=en", status: 200, data: { ok: true }, text: '{"ok":true}' });
    const headers = fetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/json");
  });

  it("retries 5xx with exponential backoff, then succeeds", async () => {
    const { http, sleeps, onRetry } = setup([json({}, 502), json({}, 503), json({ ok: 1 })]);
    await expect(http.getJson("/x/")).resolves.toMatchObject({ data: { ok: 1 } });
    expect(sleeps).toEqual([100, 200]);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ attempt: 1, delayMs: 100 });
    expect(onRetry.mock.calls[0]?.[0].error).toBeInstanceOf(ServerError);
  });

  it("caps backoff at retryMaxDelayMs and jitters within [50%, 100%]", async () => {
    const fail = () => json({}, 500);
    const { http, sleeps } = setup([fail(), fail(), fail(), fail(), fail()], { maxRetries: 4, random: () => 0 });
    await expect(http.getJson("/x/")).rejects.toBeInstanceOf(ServerError);
    expect(sleeps).toEqual([50, 100, 200, 400]);

    const capped = setup([fail(), fail(), fail(), fail(), fail(), fail()], { maxRetries: 5 });
    await expect(capped.http.getJson("/x/")).rejects.toBeInstanceOf(ServerError);
    expect(capped.sleeps).toEqual([100, 200, 400, 800, 1_000]);
  });

  it("makes at most 3 attempts by default (1 try + 2 retries)", async () => {
    const fail = () => json({}, 503);
    const { http, fetch } = setup([fail(), fail(), fail(), fail()]);
    await expect(http.getJson("/x/")).rejects.toBeInstanceOf(ServerError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("gives up after maxRetries and throws the last error", async () => {
    const { http, fetch } = setup([json({}, 500), json({}, 500), json({}, 504)], { maxRetries: 2 });
    const err = await http.getJson("/x/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("waits out a 429 Retry-After in seconds", async () => {
    const { http, sleeps } = setup([json({}, 429, { "retry-after": "7" }), json({ ok: 1 })]);
    await expect(http.getJson("/x/")).resolves.toMatchObject({ data: { ok: 1 } });
    expect(sleeps).toEqual([7_000]);
  });

  it("falls back to backoff for a 429 without Retry-After", async () => {
    const { http, sleeps } = setup([json({}, 429), json({ ok: 1 })]);
    await http.getJson("/x/");
    expect(sleeps).toEqual([100]);
  });

  it("throws a 429 immediately when Retry-After exceeds maxRetryAfterMs", async () => {
    const { http, fetch, sleeps } = setup([json({}, 429, { "retry-after": "600" })], { maxRetryAfterMs: 60_000 });
    const err = await http.getJson("/x/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterMs).toBe(600_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry 403", async () => {
    const { http, fetch } = setup([new Response("<html>blocked</html>", { status: 403 })]);
    const err = await http.getJson("/x/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).bodySnippet).toContain("blocked");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry 404 and surfaces the API's detail message", async () => {
    const { http, fetch } = setup([json({ detail: "Event not found." }, 404)]);
    await expect(http.getJson("/x/")).rejects.toThrow(NotFoundError);
    expect(fetch).toHaveBeenCalledTimes(1);
    const again = setup([json({ detail: "Event not found." }, 404)]);
    await expect(again.http.getJson("/x/")).rejects.toThrow("Event not found.");
  });

  it("turns a slow response into a TimeoutError and retries it", async () => {
    const { http, fetch } = setup(["hang", json({ ok: 1 })], { timeoutMs: 20 });
    await expect(http.getJson("/x/")).resolves.toMatchObject({ data: { ok: 1 } });
    expect(fetch).toHaveBeenCalledTimes(2);

    const once = setup(["hang"], { timeoutMs: 20, maxRetries: 0 });
    const err = await once.http.getJson("/x/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect((err as TimeoutError).timeoutMs).toBe(20);
  });

  it("propagates caller cancellation without retrying", async () => {
    const { http, fetch } = setup(["hang", json({})], { timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = http.getJson("/x/", { signal: controller.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort(new Error("user cancelled"));
    await expect(pending).rejects.toThrow("user cancelled");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not start a request when the signal is already aborted", async () => {
    const { http, fetch } = setup([json({})]);
    await expect(http.getJson("/x/", { signal: AbortSignal.abort(new Error("gone")) })).rejects.toThrow("gone");
    expect(fetch).not.toHaveBeenCalled();
  });

  // These two use the real default sleep, whose own rejection on abort is a generic AbortError.
  it("rejects with the caller's own reason when cancelled while waiting for a start slot", async () => {
    const fetch = vi.fn(async () => json({}));
    const http = new HttpClient({
      baseUrl: "https://cancel-slot.test",
      minIntervalMs: 60_000,
      now: () => 0,
      fetch: fetch as typeof globalThis.fetch,
    });
    await http.getJson("/first/"); // takes the only slot for the next minute
    const controller = new AbortController();
    const waiting = http.getJson("/second/", { signal: controller.signal });
    const reason = new Error("user cancelled");
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects with the caller's own reason when cancelled while waiting to retry", async () => {
    const controller = new AbortController();
    const reason = new Error("user cancelled");
    const fetch = vi.fn(async () => json({}, 503));
    const http = new HttpClient({
      baseUrl: "https://cancel-retry.test",
      minIntervalMs: 0,
      fetch: fetch as typeof globalThis.fetch,
      onRetry: () => controller.abort(reason), // cancel just as the retry wait begins
    });
    await expect(http.getJson("/x/", { signal: controller.signal })).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("wraps connection failures in NetworkError and retries them", async () => {
    const { http } = setup([new TypeError("fetch failed"), json({ ok: 1 })]);
    await expect(http.getJson("/x/")).resolves.toMatchObject({ data: { ok: 1 } });

    const once = setup([new TypeError("fetch failed")], { maxRetries: 0 });
    await expect(once.http.getJson("/x/")).rejects.toBeInstanceOf(NetworkError);
  });

  it("rejects a non-JSON 200 body with ValidationError", async () => {
    const { http } = setup([new Response("<html>maintenance</html>", { status: 200 })]);
    await expect(http.getJson("/x/")).rejects.toBeInstanceOf(ValidationError);
  });

  // Spacing tests run on fake timers from t=0 and record when each request actually started.
  // Each uses its own made-up origin, because the default limiter is shared per origin process-wide.
  const spaced = (baseUrl: string, startedAt: number[], extra: Partial<HttpClientOptions> = {}) => ({
    baseUrl,
    minIntervalMs: 1_000,
    now: () => Date.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    fetch: (async () => {
      startedAt.push(Date.now());
      return json({});
    }) as typeof globalThis.fetch,
    ...extra,
  });
  const onFakeTime = async (calls: () => Promise<unknown>[]) => {
    vi.useFakeTimers({ now: 0 });
    try {
      const all = Promise.all(calls());
      await vi.advanceTimersByTimeAsync(10_000);
      await all;
    } finally {
      vi.useRealTimers();
    }
  };

  it("spaces request starts by minIntervalMs, even when called concurrently", async () => {
    const startedAt: number[] = [];
    const http = new HttpClient(spaced("https://spacing.test", startedAt, { limiter: new RateLimiter() }));
    await onFakeTime(() => [http.getJson("/a/"), http.getJson("/b/"), http.getJson("/c/")]);
    expect(startedAt).toEqual([0, 1_000, 2_000]);
  });

  it("never starts two requests closer than minIntervalMs, even when a timer fires late", async () => {
    const startedAt: number[] = [];
    let late = 30; // the first wait overruns, as when the event loop is busy parsing a response
    const http = new HttpClient(
      spaced("https://strict-spacing.test", startedAt, {
        limiter: new RateLimiter(),
        sleep: (ms: number) => {
          const overrun = late;
          late = 0;
          return new Promise<void>((resolve) => setTimeout(resolve, ms + overrun));
        },
      }),
    );
    await onFakeTime(() => [http.getJson("/a/"), http.getJson("/b/"), http.getJson("/c/")]);
    expect(startedAt).toEqual([0, 1_030, 2_030]);
  });

  it("after a 429, holds every caller until Retry-After has passed, not just the one that got it", async () => {
    const startedAt: number[] = [];
    const replies = [json({}, 429, { "retry-after": "5" }), json({}), json({})];
    const http = new HttpClient(
      spaced("https://pause.test", startedAt, {
        limiter: new RateLimiter(),
        fetch: (async () => {
          startedAt.push(Date.now());
          return replies.shift()!;
        }) as typeof globalThis.fetch,
      }),
    );
    await onFakeTime(() => [http.getJson("/a/"), http.getJson("/b/")]);
    // Without the shared pause, /b/ would have gone out at 1000 ms, inside the 5 s the server asked for.
    expect(startedAt).toEqual([0, 5_000, 6_000]);
  });

  it("refuses a floor below 1000 ms against the real API with the built-in fetch", () => {
    expect(() => new HttpClient({ minIntervalMs: 500 })).toThrow(RangeError);
    expect(() => new HuluClient({ minIntervalMs: 0 })).toThrow("must be at least 1000 ms against https://api.hulusport.com");
    expect(() => new HttpClient()).not.toThrow();
    // A mocked fetch, or any other origin such as the local mock server, is not real traffic.
    expect(() => new HttpClient({ minIntervalMs: 0, fetch: vi.fn() as unknown as typeof globalThis.fetch })).not.toThrow();
    expect(() => new HttpClient({ minIntervalMs: 0, baseUrl: "http://127.0.0.1:1" })).not.toThrow();
  });

  it("shares one start budget across separately created clients for the same API", async () => {
    const startedAt: number[] = [];
    const a = new HuluClient(spaced("https://shared-budget.test", startedAt));
    const b = new HuluClient(spaced("https://shared-budget.test", startedAt));
    await onFakeTime(() => [a.getConfigResponse(), b.getConfigResponse(), a.getMatchResponse(1)]);
    expect(startedAt).toEqual([0, 1_000, 2_000]);
  });

  it("keeps a separate budget for each API origin", async () => {
    const startedAt: number[] = [];
    const one = new HttpClient(spaced("https://budget-one.test", startedAt));
    const two = new HttpClient(spaced("https://budget-two.test", startedAt));
    await onFakeTime(() => [one.getJson("/x/"), two.getJson("/x/")]);
    expect(startedAt).toEqual([0, 0]);
  });

  it("uses an explicitly passed limiter, e.g. to share one budget across origins", async () => {
    const startedAt: number[] = [];
    const limiter = new RateLimiter();
    const one = new HttpClient(spaced("https://budget-three.test", startedAt, { limiter }));
    const two = new HttpClient(spaced("https://budget-four.test", startedAt, { limiter }));
    await onFakeTime(() => [one.getJson("/x/"), two.getJson("/x/")]);
    expect(startedAt).toEqual([0, 1_000]);
  });
});

/** Real fetch against a local server, to check what actually goes over the wire. No external traffic. */
describe("HttpClient on the wire", () => {
  let server: Server;
  let baseUrl = "";
  let seenHeaders: IncomingHttpHeaders = {};
  const body = JSON.stringify({ ok: true });

  beforeAll(async () => {
    server = createServer((req, res) => {
      seenHeaders = req.headers;
      if (req.url === "/gzip/") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(body));
      } else if (req.url === "/br/") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "br" }).end(brotliCompressSync(body));
      } else if (req.url === "/stall/") {
        // Headers arrive, then the body never finishes.
        res.writeHead(200, { "content-type": "application/json" }).write('{"partial":');
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const client = (options: Partial<HttpClientOptions> = {}) => new HttpClient({ baseUrl, minIntervalMs: 0, ...options });

  it("sends Accept, a fixed Accept-Encoding and an honest User-Agent with a contact URL", async () => {
    await client().getJson("/gzip/");
    expect(seenHeaders.accept).toBe("application/json");
    expect(seenHeaders["accept-encoding"]).toBe("gzip, deflate, br");
    expect(seenHeaders["user-agent"]).toBe(DEFAULT_HTTP_OPTIONS.userAgent);
    expect(seenHeaders["user-agent"]).toMatch(/^mr-hulu-client\/\S+ \(\+https:\/\/\S+\)$/);
  });

  it("decodes gzip and brotli bodies", async () => {
    const http = client();
    await expect(http.getJson("/gzip/")).resolves.toMatchObject({ data: { ok: true } });
    await expect(http.getJson("/br/")).resolves.toMatchObject({ data: { ok: true } });
  });

  it("times out when the body stalls after the headers arrive", async () => {
    const err = await client({ timeoutMs: 100, maxRetries: 0 }).getJson("/stall/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
  });
});

describe("parseRetryAfter", () => {
  it("handles seconds, HTTP dates, past dates and junk", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(parseRetryAfter("120", now)).toBe(120_000);
    expect(parseRetryAfter("Mon, 07 Dec 2026 12:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Mon, 07 Dec 2026 11:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});

describe("conditional requests and shared in-flight requests", () => {
  const lastModified = "Mon, 07 Dec 2026 12:45:45 GMT";
  const sentHeaders = (fetch: { mock: { calls: unknown[][] } }, call: number) =>
    (fetch.mock.calls[call]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;
  const client = (fetch: unknown, options: Partial<HttpClientOptions> = {}) =>
    new HttpClient({ baseUrl: "https://conditional.test", minIntervalMs: 0, fetch: fetch as typeof globalThis.fetch, ...options });

  it("revalidates with If-Modified-Since and, on 304, returns the previous result", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: 1 }, 200, { "last-modified": lastModified }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const http = client(fetch);
    const first = await http.getJson("/x/");
    const second = await http.getJson("/x/");

    expect(sentHeaders(fetch, 0)).not.toHaveProperty("If-Modified-Since");
    expect(sentHeaders(fetch, 1)["If-Modified-Since"]).toBe(lastModified);
    expect(first.notModified).toBe(false);
    expect(second).toMatchObject({ status: 304, notModified: true, text: first.text });
    expect(second.data).toBe(first.data);
  });

  it("revalidates with If-None-Match when the server sent an ETag", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: 1 }, 200, { etag: '"v1"' }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const http = client(fetch);
    await http.getJson("/x/");
    await expect(http.getJson("/x/")).resolves.toMatchObject({ notModified: true });
    expect(sentHeaders(fetch, 1)["If-None-Match"]).toBe('"v1"');
  });

  it("does not revalidate a response that had no validators", async () => {
    const fetch = vi.fn(async () => json({ ok: 1 }));
    const http = client(fetch);
    await http.getJson("/x/");
    await http.getJson("/x/");
    expect(sentHeaders(fetch, 1)).not.toHaveProperty("If-Modified-Since");
    expect(sentHeaders(fetch, 1)).not.toHaveProperty("If-None-Match");
  });

  it("forgets the least recently used response beyond responseCacheSize", async () => {
    const fetch = vi.fn(async () => json({ ok: 1 }, 200, { "last-modified": lastModified }));
    const http = client(fetch, { responseCacheSize: 1 });
    await http.getJson("/a/");
    await http.getJson("/b/"); // pushes /a/ out
    await http.getJson("/a/");
    expect(sentHeaders(fetch, 2)).not.toHaveProperty("If-Modified-Since");
  });

  it("treats a 304 it did not ask for as an HttpError", async () => {
    const http = client(vi.fn(async () => new Response(null, { status: 304 })));
    await expect(http.getJson("/x/")).rejects.toBeInstanceOf(HttpError);
  });

  it("shares one request between identical calls made while it is in flight", async () => {
    const fetch = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return json({ ok: 1 });
    });
    const http = client(fetch);
    const [a, b] = await Promise.all([http.getJson("/x/"), http.getJson("/x/")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("starts a new request once the shared one has finished", async () => {
    const fetch = vi.fn(async () => json({ ok: 1 }));
    const http = client(fetch);
    await http.getJson("/x/");
    await http.getJson("/x/");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("one caller cancelling does not cancel the shared request for the others", async () => {
    let sentSignal: AbortSignal | undefined;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentSignal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json({ ok: 1 });
    });
    const http = client(fetch);
    const controller = new AbortController();
    const cancelled = http.getJson("/x/", { signal: controller.signal });
    const kept = http.getJson("/x/");
    const reason = new Error("user cancelled");
    controller.abort(reason);

    await expect(cancelled).rejects.toBe(reason);
    await expect(kept).resolves.toMatchObject({ data: { ok: 1 } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentSignal?.aborted).toBe(false);
  });

  it("cancels the shared request once every caller has cancelled", async () => {
    let sentSignal: AbortSignal | undefined;
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      sentSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    });
    const http = client(fetch);
    const first = new AbortController();
    const second = new AbortController();
    const a = http.getJson("/x/", { signal: first.signal });
    const b = http.getJson("/x/", { signal: second.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    first.abort(new Error("first"));
    expect(sentSignal?.aborted).toBe(false);
    second.abort(new Error("second"));
    await expect(a).rejects.toThrow("first");
    await expect(b).rejects.toThrow("second");
    expect(sentSignal?.aborted).toBe(true);
  });

  it("HuluClient returns the very same parsed Match on 304, without parsing again", async () => {
    const text = readFileSync(new URL("../fixtures/match-82451.json", import.meta.url), "utf8");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(text, { headers: { "last-modified": lastModified } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const hulu = new HuluClient({ baseUrl: "https://conditional-client.test", minIntervalMs: 0, fetch });
    const first = await hulu.getMatch(82451);
    const second = await hulu.getMatch(82451);
    expect(second).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("HuluClient", () => {
  const fixtureText = readFileSync(new URL("../fixtures/match-82451.json", import.meta.url), "utf8");

  function client(replies: Reply[], locale?: string) {
    const fetch = vi.fn(async () => {
      const reply = replies.shift();
      if (!(reply instanceof Response)) throw new Error("unexpected call");
      return reply;
    });
    return {
      fetch,
      hulu: new HuluClient({ minIntervalMs: 0, fetch: fetch as typeof globalThis.fetch, ...(locale ? { locale } : {}) }),
    };
  }

  it("fetches and normalizes a match from the expected URL", async () => {
    const { hulu, fetch } = client([new Response(fixtureText)]);
    const match = await hulu.getMatch(82451);
    expect(match.home.name).toBe("Venezia");
    expect(String(fetch.mock.calls[0]?.at(0))).toBe("https://api.hulusport.com/player/sport/events/82451/?locale=en");
  });

  it("uses the client locale by default and a per-call override", async () => {
    const { hulu, fetch } = client([new Response(fixtureText), new Response(fixtureText)], "am");
    await hulu.getMatch(82451);
    await hulu.getMatch(82451, { locale: "en" });
    expect(fetch.mock.calls.map((c) => new URL(String(c.at(0))).searchParams.get("locale"))).toEqual(["am", "en"]);
  });

  it("validates the match id before making a request", async () => {
    const { hulu, fetch } = client([]);
    await expect(hulu.getMatch(0)).rejects.toBeInstanceOf(RangeError);
    await expect(hulu.getMatch(1.5)).rejects.toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports schema problems with the request URL", async () => {
    const { hulu } = client([json({ id: 1 })]);
    const err = await hulu.getMatch(1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).url).toContain("/player/sport/events/1/");
  });

  it("passes skipped-market warnings to onWarning, tagged with the request URL", async () => {
    const broken = JSON.parse(fixtureText);
    broken.market_instances[3].outcome_instances[0].odds = "N/A";
    const fetch = vi.fn(async () => new Response(JSON.stringify(broken)));
    const onWarning = vi.fn();
    const hulu = new HuluClient({ minIntervalMs: 0, fetch: fetch as typeof globalThis.fetch, onWarning });

    const match = await hulu.getMatch(82451);
    expect(match.markets).toHaveLength(broken.market_instances.length - 1);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0]?.[0]).toMatchObject({
      source: "https://api.hulusport.com/player/sport/events/82451/?locale=en",
      path: "market_instances[3].outcome_instances[0].odds",
    });
  });

  it("passes skipped config-entry warnings to onWarning, tagged with the request URL", async () => {
    const broken = JSON.parse(readFileSync(new URL("../fixtures/config.json", import.meta.url), "utf8"));
    broken.market_templates[12].display_layout = 5;
    const fetch = vi.fn(async () => new Response(JSON.stringify(broken)));
    const onWarning = vi.fn();
    const hulu = new HuluClient({ minIntervalMs: 0, fetch: fetch as typeof globalThis.fetch, onWarning });

    const config = await hulu.getConfig();
    expect(config.marketTemplates).toHaveLength(broken.market_templates.length - 1);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0]?.[0]).toMatchObject({
      type: "skipped_config_item",
      source: "https://api.hulusport.com/player/sport/config/?locale=en",
      path: "market_templates[12].display_layout",
    });
  });
});
