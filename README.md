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

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `locale` | `"en"` | Default `locale` query param; override per call. |
| `timeoutMs` | `15000` | Per-attempt timeout, including reading the body. |
| `maxRetries` | `2` | Retries after the first attempt (so at most 3 attempts) for 429, 5xx, timeouts and network errors. |
| `retryBaseDelayMs` / `retryMaxDelayMs` | `1000` / `30000` | Exponential backoff with jitter (50–100% of `base * 2^n`, capped). |
| `maxRetryAfterMs` | `120000` | A 429 asking to wait longer than this is thrown, not waited out. |
| `minIntervalMs` | `1000` | Minimum gap between request starts, shared by concurrent calls. |
| `userAgent` | `mr-hulu-client/0.1 (+https://github.com/dawit652/mr-hulu)` | Honest client name plus a contact URL. |
| `headers` | | Extra headers sent with every request, on top of the defaults `Accept: application/json` and `Accept-Encoding: gzip, deflate, br`. |
| `onRetry` | | Called before each retry sleep. |
| `onWarning` | `console.warn` | Called for each market (`getMatch`) or config entry (`getConfig`) skipped as invalid, with its path and raw ids. |

## Request spacing

`minIntervalMs` is enforced by one limiter shared by every client in the process that talks to the same API origin, so creating a second `HuluClient` cannot double the request rate. A different origin (for example a local mock server) gets its own budget. Pass `limiter` to share a budget explicitly or to isolate a client in tests. Separate processes do not share a budget.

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
