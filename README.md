# mr-hulu

A typed, read-only client for the public Hulusport sport endpoints:

| Method | Endpoint |
| --- | --- |
| `getMatch(id)` | `GET https://api.hulusport.com/player/sport/events/{id}/?locale=en` |
| `getConfig()` | `GET https://api.hulusport.com/player/sport/config/?locale=en` |

## Usage

```ts
import { HuluClient, NotFoundError, RateLimitError } from "./src/hulu/index.js";

const hulu = new HuluClient({
  timeoutMs: 10_000,
  maxRetries: 2, // at most 3 attempts
  minIntervalMs: 1_000, // at most one request start per second from this client
  onRetry: ({ attempt, delayMs, error }) => console.warn(`retry ${attempt} in ${delayMs}ms`, error.message),
});

try {
  const match = await hulu.getMatch(82451);
  const threeWay = match.markets.find((m) => m.name === "3 way");
  console.log(match.home.name, "vs", match.away.name, match.kickoff, threeWay?.outcomes);
} catch (err) {
  if (err instanceof NotFoundError) { /* event removed */ }
  else if (err instanceof RateLimitError) { /* err.retryAfterMs */ }
  else throw err;
}
```

`parseMatch(json)` / `parseConfig(json)` validate and normalize a payload without any network access.

Repeat requests are cheap. The client remembers each response's `Last-Modified` / `ETag` and revalidates with `If-Modified-Since` / `If-None-Match`; on `304 Not Modified` it returns the previous result, the very same parsed object, without parsing again. Identical calls made while one is in flight share that request, and cancelling one caller only cancels the request once every caller has cancelled. Results can be shared between calls, so treat them as read-only.

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `locale` | `"en"` | Default `locale` query param; override per call. |
| `timeoutMs` | `15000` | Per-attempt timeout, including reading the body. |
| `maxRetries` | `2` | Retries after the first attempt (so at most 3 attempts) for 429, 5xx, timeouts and network errors. |
| `retryBaseDelayMs` / `retryMaxDelayMs` | `1000` / `30000` | Exponential backoff with jitter (50–100% of `base * 2^n`, capped). |
| `maxRetryAfterMs` | `120000` | A 429 asking to wait longer than this is thrown, not waited out. |
| `responseCacheSize` | `256` | Responses remembered per client for conditional requests, least recently used dropped first. `0` disables. |
| `minIntervalMs` | `1000` | Minimum gap between request starts, shared by concurrent calls. Values below 1000 are refused against the real API (see [Rate limits and budget](#rate-limits-and-budget)). |
| `userAgent` | `mr-hulu-client/0.1 (+https://github.com/dawit652/mr-hulu)` | Honest client name plus a contact URL. |
| `headers` | | Extra headers sent with every request, on top of the defaults `Accept: application/json` and `Accept-Encoding: gzip, deflate, br`. |
| `onRetry` | | Called before each retry sleep. |
| `onWarning` | `console.warn` | Called for each market (`getMatch`) or config entry (`getConfig`) skipped as invalid, with its path and raw ids. |
| `circuitBreaker` | shared per API | The [circuit breaker](#circuit-breaker). Pass your own `CircuitBreaker` for other thresholds or alert hooks; `false` turns it off for mocks and is refused against the real API. |

## Request spacing

`minIntervalMs` is enforced by one limiter shared by every client in the process that talks to the same API origin, so creating a second `HuluClient` cannot double the request rate. A different origin (for example a local mock server) gets its own budget. Pass `limiter` to share a budget explicitly or to isolate a client in tests. Separate processes do not share a budget.

Spacing is checked against the actual previous start, so a timer that fires late can only delay requests, never bunch them. A 429 pauses every client sharing the limiter until its `Retry-After` has passed (or the backoff delay, when there is none), not just the call that received it; calls already queued inside the pause re-queue behind it.

## Errors

All errors extend `HuluApiError` and carry the request `url`.

| Error | When | Retried |
| --- | --- | --- |
| `ForbiddenError` | 403, usually the CDN refusing the request | No |
| `NotFoundError` | 404 (message includes the API's `detail`) | No |
| `RateLimitError` | 429; `retryAfterMs` from `Retry-After` | Yes |
| `ServerError` | 5xx | Yes |
| `TimeoutError` | exceeded `timeoutMs` | Yes |
| `NetworkError` | DNS, TLS, connection reset | Yes |
| `ValidationError` | body is not JSON, fails the schema outside the lists of markets or config entries, or every entry of one such list fails; `issues` gives each failing path | No |
| `HttpError` | any other non-2xx | No |
| `CircuitOpenError` | the circuit breaker is open, so nothing was sent; carries `retryAt` and `reason` | No |

Cancelling via `signal` rejects with your abort reason and never retries.

A single invalid market does not fail `getMatch`: that market is dropped whole (a market missing an outcome would show misleading odds), the rest are returned, and `onWarning` receives `{ type: "skipped_market", path, marketId, outcomeId, message }`, e.g. `market_instances[3].outcome_instances[0].odds`.

Likewise, one invalid entry in any config list (sport types, categories, tournaments, market groups, market or outcome templates) does not fail `getConfig`: it is dropped and `onWarning` receives `{ type: "skipped_config_item", path, itemId, message }`, e.g. `market_templates[12].display_layout`.

## Fixtures and tests

```bash
npm run fixtures                  # refresh fixtures/match-82451.json and fixtures/config.json
npm run fixtures -- 82451 83012   # other matches
npm test
```

Fixtures are saved exactly as received, and only after they pass validation. `fixtures/manifest.json` records the source URL, fetch time and `Last-Modified` for each file.

## Circuit breaker

Every `HuluClient` sends its requests through a `CircuitBreaker`. By default it is one breaker per API, shared by every client in the process (`sharedCircuitBreaker`), so a 403 seen by any client stops all of them:

- **Opens** after `failureThreshold` (default 3) calls in a row fail with a 5xx, a network error or a timeout, each after its own retries, or immediately on a single 403.
- **While open, nothing is sent.** New calls reject with `CircuitOpenError`, and calls already waiting (in the rate limiter, a retry sleep, or in flight) are cancelled.
- **After the cooldown** (default 15 minutes) the next call is the only probe; other calls keep failing fast. Success closes the circuit. A failed probe re-opens it with double the cooldown, up to `maxCooldownMs` (default 4 hours).
- `onCircuitOpen` is the alert hook (default `console.error`), with the reason (`forbidden`, `failures` or `rate_limited`). `onCircuitClose` reports how long requests were blocked.

A 404 or an unexpected payload counts as the server answering. A 429 neither counts nor resets the streak, since `HttpClient` already honours `Retry-After`, but a probe answered with 429 re-opens the circuit.

For your own alerts or thresholds, create one breaker and give it to every client you make; clients you don't give it to keep using the shared default breaker:

```ts
const breaker = new CircuitBreaker({ onCircuitOpen: (info) => alertOps(`Hulusport circuit open: ${info.reason}`) });
const hulu = new HuluClient({ circuitBreaker: breaker });
```

## Load testing

```bash
npm run load-test
```

Starts a mock of the API on `127.0.0.1` (`scripts/mock-server.ts`) that replays the fixtures, with configurable latency, `Last-Modified` / ETag / 304, and injectable 429, 403 and 5xx responses, then drives the client against it: stampedes from several clients, duplicate calls, conditional polling, a 429 storm, a 403 block, a 5xx outage, raw client capacity, and the production defaults in real time. Every request goes through a guard that refuses any host other than `127.0.0.1`, so nothing reaches Hulusport. It prints PASS/FAIL per check and exits non-zero on failure.

## Rate limits and budget

The API publishes no limits: no `Cache-Control`, no rate-limit headers, and no 429 seen so far. Its responses are cached by Cloudflare for roughly 30–40 seconds. So the client caps itself instead:

- **Hard ceiling: 1 request start per second, so 3,600 requests per hour**, for every client in the process talking to `https://api.hulusport.com`, including retries and circuit-breaker probes. With the built-in `fetch`, a lower `minIntervalMs` is refused. Separate processes or machines each get their own budget, so run one.
- **No URL more often than every ~40 seconds.** Faster than Cloudflare's cache only returns the same data (as a cheap 304, but still a request).
- **A 429 pauses everything** until its `Retry-After`; **a 403 stops everything** (the circuit breaker is on by default and cannot be turned off against the real API).

**Matches per hour.** Plan scheduled work at about 3,000 requests per hour, leaving one slot in six free so retries, probes and one-off calls don't push scheduled polls late. Polling the lists takes about 102 of those (the live list every 40 s: 90; the prematch list every 5 min: 12; config every 6 h). That leaves **about 2,900 match requests per hour**:

| How often each match is refreshed | Matches you can cover |
| --- | --- |
| Once (one-off fetches) | ~2,900 per hour |
| Every 5 minutes | ~240 |
| Every 60 seconds | ~48 |
| Every 40 seconds (as fresh as the cache allows) | ~32 |

For example, 24 live matches every 40 s use 2,160 requests per hour; the remaining ~740 cover all 1,162 prematch matches once every ~95 minutes. The list endpoints carry each event's main markets for every event in a single request, so fetch match details only where you need all of a match's markets.
