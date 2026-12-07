import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  CircuitBreaker,
  CircuitOpenError,
  ForbiddenError,
  HuluClient,
  NetworkError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
  sharedCircuitBreaker,
  type CircuitBreakerOptions,
} from "../src/hulu/index.js";

const MIN = 60_000;
const ok = () => Promise.resolve("ok");
const fail = (err: Error) => () => Promise.reject(err);
const serverError = () => new ServerError(503, "u", "");
const forbidden = () => new ForbiddenError(403, "u", "");
/** Never settles on its own; rejects with the signal's reason once aborted. */
const waitForAbort = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

/** Breaker on a fake clock (starting at 0), with recorded hooks. Default threshold 3, cooldown 15 min. */
function setup(options: Partial<CircuitBreakerOptions> = {}) {
  let now = 0;
  const onCircuitOpen = vi.fn();
  const onCircuitClose = vi.fn();
  const breaker = new CircuitBreaker({ now: () => now, onCircuitOpen, onCircuitClose, ...options });
  const call = <T>(fn: () => Promise<T>) => breaker.run("/x/", () => fn());
  const quietly = (promise: Promise<unknown>) => promise.catch(() => undefined);
  return { breaker, onCircuitOpen, onCircuitClose, call, quietly, advance: (ms: number) => void (now += ms) };
}

describe("CircuitBreaker", () => {
  it("stays CLOSED through successes, and a success resets the failure streak", async () => {
    const { breaker, call, quietly, onCircuitOpen } = setup();
    await call(ok);
    await quietly(call(fail(serverError())));
    await quietly(call(fail(serverError())));
    await call(ok);
    await quietly(call(fail(serverError())));
    await quietly(call(fail(serverError())));
    expect(breaker.state).toBe("CLOSED");
    expect(onCircuitOpen).not.toHaveBeenCalled();
  });

  it("CLOSED -> OPEN after N failed calls in a row (5xx, network, timeout)", async () => {
    const { breaker, call, onCircuitOpen } = setup();
    for (const err of [serverError(), new NetworkError("down", "u"), new TimeoutError("u", 100)]) {
      await expect(call(fail(err))).rejects.toBe(err);
    }
    expect(breaker.state).toBe("OPEN");
    expect(onCircuitOpen).toHaveBeenCalledTimes(1);
    expect(onCircuitOpen.mock.calls[0]?.[0]).toMatchObject({
      reason: "failures",
      consecutiveFailures: 3,
      cooldownMs: 15 * MIN,
      retryAt: new Date(15 * MIN),
      reopened: false,
    });
  });

  it("CLOSED -> OPEN immediately on a single 403, which still reaches the caller", async () => {
    const { breaker, call, onCircuitOpen } = setup({ failureThreshold: 5 });
    const err = forbidden();
    await expect(call(fail(err))).rejects.toBe(err);
    expect(breaker.state).toBe("OPEN");
    expect(onCircuitOpen.mock.calls[0]?.[0]).toMatchObject({ reason: "forbidden", error: err, consecutiveFailures: 0 });
  });

  it("while OPEN, sends nothing: calls fail fast with CircuitOpenError", async () => {
    const { breaker, call, quietly, advance } = setup();
    await quietly(call(fail(forbidden())));
    advance(15 * MIN - 1);
    const request = vi.fn(ok);
    const err = await breaker.run("/player/sport/config/", request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(err).toMatchObject({ reason: "forbidden", url: "/player/sport/config/", retryAt: new Date(15 * MIN) });
    expect(request).not.toHaveBeenCalled();
    expect(breaker.state).toBe("OPEN");
  });

  it("OPEN -> HALF_OPEN after the cooldown, admitting exactly one probe", async () => {
    const { breaker, call, quietly, advance } = setup();
    await quietly(call(fail(forbidden())));
    advance(15 * MIN);
    expect(breaker.state).toBe("HALF_OPEN");

    let finishProbe!: (value: string) => void;
    const probe = breaker.run("/x/", () => new Promise<string>((resolve) => (finishProbe = resolve)));
    const second = vi.fn(ok);
    await expect(breaker.run("/x/", second)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(second).not.toHaveBeenCalled();
    finishProbe("ok");
    await expect(probe).resolves.toBe("ok");
  });

  it("HALF_OPEN -> CLOSED when the probe succeeds; the next trip uses the base cooldown again", async () => {
    const { breaker, call, quietly, advance, onCircuitOpen, onCircuitClose } = setup();
    await quietly(call(fail(forbidden())));
    advance(15 * MIN);
    await quietly(call(fail(serverError()))); // failed probe: re-opens for 30 min
    advance(30 * MIN);
    await expect(call(ok)).resolves.toBe("ok");
    expect(breaker.state).toBe("CLOSED");
    expect(onCircuitClose).toHaveBeenCalledWith({ downtimeMs: 45 * MIN });

    await quietly(call(fail(forbidden())));
    expect(onCircuitOpen.mock.calls.at(-1)?.[0]).toMatchObject({ cooldownMs: 15 * MIN, reopened: false });
  });

  it("HALF_OPEN -> OPEN when the probe fails, with a longer cooldown each time, capped", async () => {
    const { breaker, call, quietly, advance, onCircuitOpen } = setup({ maxCooldownMs: 50 * MIN });
    for (let i = 0; i < 3; i++) await quietly(call(fail(serverError())));
    advance(15 * MIN);
    await quietly(call(fail(serverError())));
    advance(30 * MIN);
    await quietly(call(fail(new NetworkError("down", "u"))));
    expect(breaker.state).toBe("OPEN");
    expect(onCircuitOpen.mock.calls.map(([info]) => [info.reason, info.cooldownMs, info.reopened])).toEqual([
      ["failures", 15 * MIN, false],
      ["failures", 30 * MIN, true],
      ["failures", 50 * MIN, true],
    ]);
  });

  it("a probe answered with 429 or 403 re-opens the circuit too", async () => {
    const { call, quietly, advance, onCircuitOpen } = setup();
    await quietly(call(fail(forbidden())));
    advance(15 * MIN);
    await quietly(call(fail(new RateLimitError("u", "", 5_000))));
    advance(30 * MIN);
    await quietly(call(fail(forbidden())));
    expect(onCircuitOpen.mock.calls.map(([info]) => [info.reason, info.cooldownMs])).toEqual([
      ["forbidden", 15 * MIN],
      ["rate_limited", 30 * MIN],
      ["forbidden", 60 * MIN],
    ]);
  });

  it("counts a 404 or an invalid payload as the server answering, and ignores 429 while CLOSED", async () => {
    const { breaker, call, quietly } = setup();
    await quietly(call(fail(serverError())));
    await quietly(call(fail(serverError())));
    await quietly(call(fail(new NotFoundError(404, "u", "")))); // resets the streak
    await quietly(call(fail(serverError())));
    await quietly(call(fail(new ValidationError("bad", "u")))); // resets the streak
    await quietly(call(fail(serverError())));
    await quietly(call(fail(serverError())));
    expect(breaker.state).toBe("CLOSED");
    await quietly(call(fail(new RateLimitError("u", "", undefined)))); // neither counts nor resets
    await quietly(call(fail(serverError())));
    expect(breaker.state).toBe("OPEN");
  });

  it("a cancelled probe says nothing about the API: the next call probes instead", async () => {
    const { breaker, call, quietly, advance } = setup();
    await quietly(call(fail(forbidden())));
    advance(15 * MIN);
    const controller = new AbortController();
    const probe = breaker.run("/x/", waitForAbort, controller.signal);
    controller.abort(new Error("user cancelled"));
    await expect(probe).rejects.toThrow("user cancelled");
    expect(breaker.state).toBe("HALF_OPEN");
    await expect(call(ok)).resolves.toBe("ok");
    expect(breaker.state).toBe("CLOSED");
  });

  it("opening cancels calls already admitted, so they send nothing further", async () => {
    const { breaker, call, quietly } = setup();
    const waiting = breaker.run("/player/sport/config/", waitForAbort);
    await quietly(call(fail(forbidden())));
    const err = await waiting.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect((err as CircuitOpenError).url).toBe("/player/sport/config/");
  });

  it("a hook that throws cannot break the breaker", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { breaker, call } = setup({
        onCircuitOpen: () => {
          throw new Error("pager down");
        },
      });
      const err = forbidden();
      await expect(call(fail(err))).rejects.toBe(err);
      expect(breaker.state).toBe("OPEN");
      expect(logged).toHaveBeenCalledWith("[hulu] circuit breaker hook threw", expect.any(Error));
    } finally {
      logged.mockRestore();
    }
  });

  it("alerts through console.error when no onCircuitOpen is given", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await new CircuitBreaker().run("/x/", fail(forbidden())).catch(() => undefined);
      expect(logged).toHaveBeenCalledWith("[hulu] circuit opened", expect.objectContaining({ reason: "forbidden" }));
    } finally {
      logged.mockRestore();
    }
  });
});

describe("HuluClient's circuit breaker (on by default)", () => {
  const fixtureText = readFileSync(new URL("../fixtures/match-82451.json", import.meta.url), "utf8");
  const blocked = () => vi.fn(async () => new Response("<html>blocked</html>", { status: 403 }));

  it("returns normal results while CLOSED", async () => {
    const hulu = new HuluClient({
      baseUrl: "https://guarded.test",
      minIntervalMs: 0,
      fetch: (async () => new Response(fixtureText)) as typeof globalThis.fetch,
      circuitBreaker: new CircuitBreaker({ onCircuitOpen: vi.fn() }),
    });
    const match = await hulu.getMatch(82451);
    expect(match.home.name).toBe("Venezia");
    expect(hulu.circuitBreaker?.state).toBe("CLOSED");
  });

  it("is on by default and shared: after a 403 on one client, another client for the same API sends nothing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fetch = blocked();
      const options = { baseUrl: "https://default-breaker.test", minIntervalMs: 0, fetch: fetch as typeof globalThis.fetch };
      const a = new HuluClient(options);
      const b = new HuluClient(options);
      expect(a.circuitBreaker).toBe(sharedCircuitBreaker("https://default-breaker.test/anything"));
      expect(b.circuitBreaker).toBe(a.circuitBreaker);

      await expect(a.getConfigResponse()).rejects.toBeInstanceOf(ForbiddenError);
      await expect(b.getMatchResponse(1)).rejects.toBeInstanceOf(CircuitOpenError);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith("[hulu] circuit opened", expect.objectContaining({ reason: "forbidden" }));
    } finally {
      logged.mockRestore();
    }
  });

  it("can be turned off for mocks, but not against the real API", () => {
    const mocked = new HuluClient({ circuitBreaker: false, fetch: blocked() as unknown as typeof globalThis.fetch });
    expect(mocked.circuitBreaker).toBeUndefined();
    expect(() => new HuluClient({ circuitBreaker: false })).toThrow("cannot be turned off against https://api.hulusport.com");
  });

  it("after a 403, a request already queued behind the rate limiter is never sent", async () => {
    const fetch = blocked();
    const onCircuitOpen = vi.fn();
    const hulu = new HuluClient({
      baseUrl: "https://guarded-403.test",
      minIntervalMs: 1_000,
      now: () => 0,
      sleep: (_ms, signal) => waitForAbort(signal!), // the queued call waits for its slot until cancelled
      fetch: fetch as typeof globalThis.fetch,
      circuitBreaker: new CircuitBreaker({ onCircuitOpen }),
    });

    const [first, queued] = await Promise.allSettled([hulu.getConfigResponse(), hulu.getMatchResponse(82451)]);
    expect(first).toMatchObject({ status: "rejected", reason: expect.any(ForbiddenError) });
    expect(queued).toMatchObject({ status: "rejected", reason: expect.any(CircuitOpenError) });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onCircuitOpen).toHaveBeenCalledTimes(1);

    await expect(hulu.getConfigResponse()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
