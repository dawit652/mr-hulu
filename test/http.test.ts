import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HTTP_OPTIONS,
  ForbiddenError,
  HttpClient,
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
  const http = new HttpClient({
    baseUrl: "https://api.test",
    minIntervalMs: 0,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 1_000,
    random: () => 1,
    fetch: fetch as typeof globalThis.fetch,
    sleep: async (ms) => void sleeps.push(ms),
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

  it("spaces request starts by minIntervalMs, even when called concurrently", async () => {
    const { http, sleeps } = setup([json({}), json({}), json({})], { minIntervalMs: 1_000, now: () => 0 });
    await Promise.all([http.getJson("/a/"), http.getJson("/b/"), http.getJson("/c/")]);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  // Each test below uses its own made-up origin, because the default limiter is shared per origin process-wide.
  const spaced = (baseUrl: string, sleeps: number[], extra: Partial<HttpClientOptions> = {}) => ({
    baseUrl,
    minIntervalMs: 1_000,
    now: () => 0,
    sleep: async (ms: number) => void sleeps.push(ms),
    fetch: (async () => json({})) as typeof globalThis.fetch,
    ...extra,
  });

  it("shares one start budget across separately created clients for the same API", async () => {
    const sleeps: number[] = [];
    const a = new HuluClient(spaced("https://shared-budget.test", sleeps));
    const b = new HuluClient(spaced("https://shared-budget.test", sleeps));
    await Promise.all([a.getConfigResponse(), b.getConfigResponse(), a.getMatchResponse(1)]);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("keeps a separate budget for each API origin", async () => {
    const sleeps: number[] = [];
    const one = new HttpClient(spaced("https://budget-one.test", sleeps));
    const two = new HttpClient(spaced("https://budget-two.test", sleeps));
    await Promise.all([one.getJson("/x/"), two.getJson("/x/")]);
    expect(sleeps).toEqual([]);
  });

  it("uses an explicitly passed limiter, e.g. to share one budget across origins", async () => {
    const sleeps: number[] = [];
    const limiter = new RateLimiter();
    const one = new HttpClient(spaced("https://budget-three.test", sleeps, { limiter }));
    const two = new HttpClient(spaced("https://budget-four.test", sleeps, { limiter }));
    await Promise.all([one.getJson("/x/"), two.getJson("/x/")]);
    expect(sleeps).toEqual([1_000]);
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
