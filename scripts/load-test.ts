/**
 * Local load and failure test. Starts the mock API (scripts/mock-server.ts) on
 * 127.0.0.1 and drives the client against it. Every request goes through a
 * guard that refuses any other host, so nothing ever reaches Hulusport.
 *
 *   npm run load-test
 *
 * Most scenarios use a scaled-down floor (20-50 ms instead of 1000 ms) so they
 * finish in seconds; the spacing logic does not depend on the scale. The last
 * scenario runs the production defaults in real time.
 */
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CircuitBreaker,
  GuardedHuluClient,
  HuluClient,
  parseConfig,
  parseMatch,
  type CircuitOpenInfo,
} from "../src/hulu/index.js";
import { startMockServer, type MockServer } from "./mock-server.js";

interface Check {
  ok: boolean;
  text: string;
}
interface Result {
  title: string;
  checks: Check[];
  notes: string[];
}

const check = (ok: boolean, text: string): Check => ({ ok, text });
const ms = (value: number) => `${value.toFixed(1)} ms`;
const quiet = () => {};
/** Starts are timed inside the guard fetch, a few microseconds after the limiter decides; allow for that. */
const MEASUREMENT_SLACK_MS = 1;

/** fetch that only ever talks to 127.0.0.1, recording when each request started (performance.now()). */
function localOnly(starts: number[] = []): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1") throw new Error(`Load test refused a request to ${url.origin}`);
    starts.push(performance.now());
    return fetch(input, init);
  };
}

function minGap(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let gap = Infinity;
  for (let i = 1; i < sorted.length; i++) gap = Math.min(gap, sorted[i]! - sorted[i - 1]!);
  return gap;
}

/** Circuit-open periods on the server's timeline, from onCircuitOpen calls recorded with performance.now(). */
function openPeriods(server: MockServer, opens: { at: number; info: CircuitOpenInfo }[]) {
  return opens.map(({ at, info }) => ({ from: at - server.startedAt, to: at - server.startedAt + info.cooldownMs }));
}

function requestsWhileOpen(server: MockServer, periods: { from: number; to: number }[]): number {
  // A request arriving within 1 ms of opening was already on the wire when the circuit opened.
  return server.requests.filter((r) => periods.some((p) => r.at > p.from + 1 && r.at < p.to)).length;
}

async function withServer<T>(options: Parameters<typeof startMockServer>[0], run: (server: MockServer) => Promise<T>) {
  const server = await startMockServer(options);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

const stampede = () =>
  withServer({}, async (server): Promise<Result> => {
    const interval = 50;
    const clientCount = 5;
    const calls = 100;
    const starts: number[] = [];
    const clients = Array.from(
      { length: clientCount },
      () => new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: interval, fetch: localOnly(starts), onWarning: quiet }),
    );
    const t0 = performance.now();
    await Promise.all(Array.from({ length: calls }, (_, i) => clients[i % clientCount]!.getMatch(100_000 + i)));
    const elapsed = performance.now() - t0;
    const gap = minGap(starts);
    const rate = ((starts.length - 1) / (Math.max(...starts) - Math.min(...starts))) * 1000;
    return {
      title: `Stampede: ${clientCount} separately created clients, ${calls} concurrent calls, ${interval} ms floor`,
      checks: [
        check(server.requests.length === calls, `${server.requests.length} requests reached the server (expected ${calls})`),
        check(gap >= interval - MEASUREMENT_SLACK_MS, `closest two request starts: ${ms(gap)} apart (floor ${interval} ms, ${MEASUREMENT_SLACK_MS} ms measurement slack)`),
      ],
      notes: [
        `sustained ${rate.toFixed(2)} req/s against a cap of ${(1000 / interval).toFixed(0)} req/s; took ${(elapsed / 1000).toFixed(1)} s`,
        `closest two arrivals at the server: ${ms(minGap(server.requests.map((r) => r.at)))} apart`,
      ],
    };
  });

const duplicates = () =>
  withServer({ latencyMs: 20 }, async (server): Promise<Result> => {
    const callers = 500;
    const hulu = new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: 50, fetch: localOnly(), onWarning: quiet });
    const results = await Promise.all(Array.from({ length: callers }, () => hulu.getMatch(82451)));
    return {
      title: `Duplicate stampede: ${callers} concurrent calls for the same match`,
      checks: [
        check(server.requests.length === 1, `${server.requests.length} request reached the server (expected 1)`),
        check(results.every((r) => r === results[0]), `all ${callers} callers got the same parsed object`),
      ],
      notes: [],
    };
  });

const polling = () =>
  withServer({ refreshEveryMs: 1_000 }, async (server): Promise<Result> => {
    const ids = Array.from({ length: 10 }, (_, i) => 200_000 + i);
    const rounds = 10;
    const hulu = new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: 20, fetch: localOnly(), onWarning: quiet });
    const previous = new Map<number, unknown>();
    let reused = 0;
    for (let round = 0; round < rounds; round++) {
      const matches = await Promise.all(ids.map((id) => hulu.getMatch(id)));
      matches.forEach((match, i) => {
        if (previous.get(ids[i]!) === match) reused++;
        previous.set(ids[i]!, match);
      });
    }
    const total = server.requests.length;
    const notModified = server.requests.filter((r) => r.status === 304).length;
    const fullSize = server.requests.find((r) => r.status === 200)?.bytes ?? 0;
    const sent = server.requests.reduce((sum, r) => sum + r.bytes, 0);
    return {
      title: `Polling ${ids.length} matches x ${rounds} rounds while the content refreshes every second`,
      checks: [
        check(server.requests.slice(ids.length).every((r) => r.conditional), "every repeat request was conditional"),
        check(notModified > 0 && reused === notModified, `${notModified} of ${total} answered 304; ${reused} results reused without parsing`),
      ],
      notes: [
        `${(sent / 1024).toFixed(0)} KB on the wire instead of ${((total * fullSize) / 1024).toFixed(0)} KB ` +
          `(${(100 - (sent / (total * fullSize)) * 100).toFixed(0)}% less)`,
      ],
    };
  });

const rateLimited = () =>
  withServer({}, async (server): Promise<Result> => {
    const interval = 50;
    const calls = 60;
    const retryAfter = 1;
    let stormStart: number | undefined;
    server.options.fault = ({ index, at }) => {
      if (index === 10) stormStart = at;
      return stormStart !== undefined && at - stormStart < 1_200 ? { status: 429, retryAfterSeconds: retryAfter } : undefined;
    };
    const hulu = new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: interval, fetch: localOnly(), onWarning: quiet });
    const settled = await Promise.allSettled(Array.from({ length: calls }, (_, i) => hulu.getMatchResponse(300_000 + i)));
    const limited = server.requests.filter((r) => r.status === 429);
    const ignored = server.requests.filter((r) => limited.some((l) => r.at > l.at && r.at < l.at + retryAfter * 1000)).length;
    const completed = settled.filter((s) => s.status === "fulfilled").length;
    return {
      title: `429 storm: every request answered 429 (Retry-After ${retryAfter} s) for 1.2 s, ${calls} queued calls`,
      checks: [
        check(ignored === 0, `${ignored} requests were sent while the server was asking us to wait`),
        check(completed === calls, `${completed} of ${calls} calls completed`),
      ],
      notes: [`${limited.length} requests got 429; ${server.requests.length} requests in total`],
    };
  });

const forbidden = () =>
  withServer({}, async (server): Promise<Result> => {
    let healthy = false;
    let blockedAt: number | undefined;
    server.options.fault = ({ index, at }) => {
      if (healthy || index < 15) return undefined;
      blockedAt ??= at;
      return { status: 403 };
    };
    const opens: { at: number; info: CircuitOpenInfo }[] = [];
    let closedAt: number | undefined;
    const breaker = new CircuitBreaker({
      cooldownMs: 600,
      onCircuitOpen: (info) => opens.push({ at: performance.now(), info }),
      onCircuitClose: () => (closedAt = performance.now() - server.startedAt),
    });
    const hulu = new GuardedHuluClient(
      new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: 20, fetch: localOnly(), onWarning: quiet }),
      breaker,
    );

    // 200 queued calls; the 16th request is answered 403.
    await Promise.allSettled(Array.from({ length: 200 }, (_, i) => hulu.getMatchResponse(400_000 + i)));
    // Keep calling for 3 s; the server stops blocking 1.5 s in.
    const t0 = performance.now();
    setTimeout(() => (healthy = true), 1_500);
    for (let i = 0; performance.now() - t0 < 3_000; i++) {
      await hulu.getMatchResponse(500_000 + i).catch(quiet);
      await sleep(25);
    }

    const sentWhileOpen = requestsWhileOpen(server, openPeriods(server, opens));
    const probes = server.requests.filter((r) => blockedAt !== undefined && r.at > blockedAt && r.at <= (closedAt ?? Infinity)).length;
    return {
      title: "403: the 16th request is blocked; 200 calls queued, then a call every 25 ms for 3 s",
      checks: [
        check(sentWhileOpen === 0, `${sentWhileOpen} requests were sent while the circuit was open`),
        check(probes === opens.length, `${probes} probe requests for ${opens.length} cooldowns (one each)`),
        check(closedAt !== undefined, "the circuit closed once the server stopped blocking"),
      ],
      notes: [`cooldowns: ${opens.map((o) => `${o.info.cooldownMs} ms (${o.info.reason})`).join(", ")}`],
    };
  });

const outage = () =>
  withServer({}, async (server): Promise<Result> => {
    const outageMs = 1_500;
    const interval = 20;
    server.options.fault = ({ at }) => (at < outageMs ? { status: 503 } : undefined);
    const opens: { at: number; info: CircuitOpenInfo }[] = [];
    let closed = false;
    const breaker = new CircuitBreaker({
      cooldownMs: 500,
      onCircuitOpen: (info) => opens.push({ at: performance.now(), info }),
      onCircuitClose: () => (closed = true),
    });
    const hulu = new GuardedHuluClient(
      new HuluClient({
        baseUrl: server.baseUrl,
        minIntervalMs: interval,
        retryBaseDelayMs: 20,
        retryMaxDelayMs: 100,
        fetch: localOnly(),
        onWarning: quiet,
      }),
      breaker,
    );
    const t0 = performance.now();
    for (let i = 0; performance.now() - t0 < 3_000; i++) {
      await Promise.allSettled(Array.from({ length: 10 }, (_, j) => hulu.getMatchResponse(800_000 + i * 10 + j)));
      await sleep(25);
    }
    const duringOutage = server.requests.filter((r) => r.at < outageMs).length;
    const sentWhileOpen = requestsWhileOpen(server, openPeriods(server, opens));
    return {
      title: `5xx outage: every request answered 503 for ${outageMs / 1000} s under continuous load`,
      checks: [
        check(sentWhileOpen === 0, `${sentWhileOpen} requests were sent while the circuit was open`),
        check(closed, "the circuit closed once the server recovered"),
      ],
      notes: [
        `${duringOutage} requests during the outage; the floor alone would have allowed ${Math.floor(outageMs / interval)}`,
      ],
    };
  });

const capacity = () =>
  withServer({}, async (server): Promise<Result> => {
    const timeIt = (fn: () => unknown, runs: number) => {
      const t0 = performance.now();
      for (let i = 0; i < runs; i++) fn();
      return (performance.now() - t0) / runs;
    };
    const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
    const matchJson = fixture("match-82451.json");
    const configJson = fixture("config.json");
    const matchParse = timeIt(() => parseMatch(matchJson, "bench", { onWarning: quiet }), 50);
    const configParse = timeIt(() => parseConfig(configJson, "bench", { onWarning: quiet }), 5);

    const drive = async (hulu: HuluClient, nextId: () => number, seconds: number) => {
      let done = 0;
      const until = performance.now() + seconds * 1000;
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          while (performance.now() < until) {
            await hulu.getMatch(nextId());
            done++;
          }
        }),
      );
      return done / seconds;
    };
    let id = 600_000;
    // Worst case: every response a full 200 that must be decompressed and parsed.
    const full = await drive(
      new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: 0, responseCacheSize: 0, fetch: localOnly(), onWarning: quiet }),
      () => id++,
      3,
    );
    // Repeat polling: every response a 304, answered from the parsed result.
    let n = 0;
    const revalidated = await drive(
      new HuluClient({ baseUrl: server.baseUrl, minIntervalMs: 0, fetch: localOnly(), onWarning: quiet }),
      () => 900_000 + (n++ % 8),
      2,
    );
    return {
      title: "Client capacity with no floor (local only, how fast the client itself can go)",
      checks: [check(full >= 10, `${full.toFixed(0)} full match responses/s handled; the production cap is 1/s`)],
      notes: [
        `parse cost: match ${ms(matchParse)}, config ${ms(configParse)}`,
        `${revalidated.toFixed(0)} revalidated (304) match calls/s`,
      ],
    };
  });

const productionDefaults = () =>
  withServer({ latencyMs: 150, latencyJitterMs: 100 }, async (server): Promise<Result> => {
    const starts: number[] = [];
    const hulu = new HuluClient({ baseUrl: server.baseUrl, fetch: localOnly(starts), onWarning: quiet });
    const calls = 8;
    await Promise.all(Array.from({ length: calls }, (_, i) => hulu.getMatch(700_000 + i)));
    const gap = minGap(starts);
    return {
      title: `Production defaults in real time: ${calls} concurrent calls, 150-250 ms server latency`,
      checks: [
        check(server.requests.length === calls, `${server.requests.length} requests reached the server (expected ${calls})`),
        check(gap >= 1000 - MEASUREMENT_SLACK_MS, `closest two request starts: ${ms(gap)} apart (floor 1000 ms, ${MEASUREMENT_SLACK_MS} ms measurement slack)`),
      ],
      notes: [],
    };
  });

const scenarios = [stampede, duplicates, polling, rateLimited, forbidden, outage, capacity, productionDefaults];

console.log("Local load test: every request goes to 127.0.0.1; any other host is refused.\n");
let failed = 0;
for (const scenario of scenarios) {
  const { title, checks, notes } = await scenario();
  console.log(title);
  for (const { ok, text } of checks) {
    if (!ok) failed++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${text}`);
  }
  for (const note of notes) console.log(`        ${note}`);
  console.log();
}
console.log(failed === 0 ? "All checks passed." : `${failed} check(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
