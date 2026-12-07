/**
 * Local stand-in for the Hulusport API, for load and failure testing. It
 * replays the saved fixtures, listens on 127.0.0.1 only, and never talks to
 * the real API.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";

export type Fault =
  | { status: 429; retryAfterSeconds?: number }
  | { status: 403 }
  | { status: 500 | 502 | 503 | 504 };

export interface RecordedRequest {
  /** Arrival time, ms since the server started (high resolution). */
  at: number;
  path: string;
  /** The client sent If-None-Match or If-Modified-Since. */
  conditional: boolean;
  status: number;
  /** Body bytes put on the wire. */
  bytes: number;
}

export interface MockServerOptions {
  /** Added to every response, plus up to latencyJitterMs at random. */
  latencyMs: number;
  latencyJitterMs: number;
  /** The payloads "change" this often (new ETag / Last-Modified), like Cloudflare refreshing its copy. */
  refreshEveryMs: number;
  /** Also send an ETag. The real API sends only Last-Modified, which has 1-second resolution. */
  etag: boolean;
  /** Fault to inject for a request, or undefined for a normal response. Can be swapped mid-run. */
  fault?: (request: { index: number; at: number; path: string }) => Fault | undefined;
}

export interface MockServer {
  baseUrl: string;
  /** performance.now() when the server started; `RecordedRequest.at` is relative to it. */
  startedAt: number;
  requests: RecordedRequest[];
  options: MockServerOptions;
  close(): Promise<void>;
}

const DEFAULTS: MockServerOptions = { latencyMs: 0, latencyJitterMs: 0, refreshEveryMs: 30_000, etag: false };

const body = (name: string) => {
  const raw = readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
  return { raw, gzip: gzipSync(raw) };
};

export async function startMockServer(options: Partial<MockServerOptions> = {}): Promise<MockServer> {
  const settings: MockServerOptions = { ...DEFAULTS, ...options };
  const match = body("match-82451.json");
  const config = body("config.json");
  const requests: RecordedRequest[] = [];
  const startedAt = performance.now();
  const startedWallClock = Date.now();

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const at = performance.now() - startedAt;
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const conditional = req.headers["if-none-match"] !== undefined || req.headers["if-modified-since"] !== undefined;
    const record = (status: number, bytes: number) => requests.push({ at, path, conditional, status, bytes });
    const index = requests.length;

    const fault = settings.fault?.({ index, at, path });
    if (fault) {
      const detail = JSON.stringify({ detail: `Injected ${fault.status}` });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (fault.status === 429 && fault.retryAfterSeconds !== undefined) headers["retry-after"] = String(fault.retryAfterSeconds);
      record(fault.status, detail.length);
      return respond(res, fault.status, headers, detail);
    }

    const payload = /^\/player\/sport\/events\/\d+\/$/.test(path) ? match : path === "/player/sport/config/" ? config : null;
    if (!payload) {
      const detail = JSON.stringify({ detail: "Not found." });
      record(404, detail.length);
      return respond(res, 404, { "content-type": "application/json" }, detail);
    }

    // Validators change once per refresh period, as Cloudflare's copy does.
    const version = Math.floor(at / settings.refreshEveryMs);
    const lastModified = new Date(startedWallClock + version * settings.refreshEveryMs).toUTCString();
    const etag = `"v${version}"`;
    const validators: Record<string, string> = { "last-modified": lastModified, ...(settings.etag ? { etag } : {}) };

    const ifNoneMatch = req.headers["if-none-match"];
    const ifModifiedSince = req.headers["if-modified-since"];
    const notModified =
      ifNoneMatch !== undefined
        ? settings.etag && ifNoneMatch === etag
        : ifModifiedSince !== undefined && Date.parse(ifModifiedSince) >= Date.parse(lastModified);
    if (notModified) {
      record(304, 0);
      return respond(res, 304, validators, undefined);
    }

    const gzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    const bytes = gzip ? payload.gzip : payload.raw;
    record(200, bytes.length);
    respond(res, 200, { "content-type": "application/json", ...validators, ...(gzip ? { "content-encoding": "gzip" } : {}) }, bytes);
  };

  const respond = (res: ServerResponse, status: number, headers: Record<string, string>, payload: string | Buffer | undefined) => {
    const send = () => res.writeHead(status, headers).end(payload);
    const delay = settings.latencyMs + Math.random() * settings.latencyJitterMs;
    if (delay > 0) setTimeout(send, delay);
    else send();
  };

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    startedAt,
    requests,
    options: settings,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
