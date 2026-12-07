import { afterEach, describe, expect, it } from "vitest";
import { startMockServer, type MockServer } from "../scripts/mock-server.js";

describe("mock API server (load-test tooling)", () => {
  let server: MockServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("serves the fixtures on 127.0.0.1 with Last-Modified, and 404s anything else", async () => {
    server = await startMockServer();
    expect(new URL(server.baseUrl).hostname).toBe("127.0.0.1");
    const match = await fetch(`${server.baseUrl}/player/sport/events/123/?locale=en`);
    expect(match.status).toBe(200);
    expect(match.headers.get("last-modified")).toBeTruthy();
    expect(((await match.json()) as { id: number }).id).toBe(82451);
    expect((await fetch(`${server.baseUrl}/player/sport/config/?locale=en`)).status).toBe(200);
    expect((await fetch(`${server.baseUrl}/nope/`)).status).toBe(404);
    expect(server.requests.map((r) => r.status)).toEqual([200, 200, 404]);
  });

  it("answers a matching If-Modified-Since with 304 until the content refreshes", async () => {
    server = await startMockServer({ refreshEveryMs: 60_000 });
    const first = await fetch(`${server.baseUrl}/player/sport/events/1/`);
    await first.arrayBuffer();
    const again = await fetch(`${server.baseUrl}/player/sport/events/1/`, {
      headers: { "If-Modified-Since": first.headers.get("last-modified")! },
    });
    expect(again.status).toBe(304);
    expect(server.requests.at(-1)).toMatchObject({ status: 304, conditional: true, bytes: 0 });
  });

  it("injects faults, including Retry-After on 429", async () => {
    server = await startMockServer();
    server.options.fault = ({ index }) => (index === 0 ? { status: 429, retryAfterSeconds: 3 } : { status: 403 });
    const limited = await fetch(`${server.baseUrl}/player/sport/config/`);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3");
    expect((await fetch(`${server.baseUrl}/player/sport/config/`)).status).toBe(403);
  });
});
