/** Loaded into the server under test (`bun --preload`): every non-loopback
    fetch is answered from the sandbox's route table, and a URL that isn't in
    it is recorded as a violation and refused. */
import { appendFileSync, readFileSync } from "node:fs";
import type { FakeRoute } from "./internet";

const { HD_NET_ROUTES, HD_NET_REQUESTS, HD_NET_LOG, HD_LISTEN_PORT } = process.env;
if (!HD_NET_ROUTES || !HD_NET_REQUESTS || !HD_NET_LOG) {
  throw new Error("server-preload is only for sandboxed servers");
}

const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  if (LOOPBACK.has(new URL(request.url).hostname)) return realFetch(input, init);

  appendFileSync(HD_NET_REQUESTS, JSON.stringify({
    method: request.method,
    url: request.url,
    headers: Object.fromEntries(request.headers),
    body: request.body ? await request.text() : "",
  }) + "\n");

  const routes = JSON.parse(readFileSync(HD_NET_ROUTES, "utf8")) as Record<string, FakeRoute>;
  // the longest matching prefix wins, so a test can override one endpoint
  const prefix = Object.keys(routes)
    .filter(candidate => request.url.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (!prefix) {
    appendFileSync(HD_NET_LOG, `${request.method} ${request.url}\n`);
    throw new Error(`no internet in tests: ${request.url}`);
  }
  const route = routes[prefix];
  return new Response(route.body ?? "", { status: route.status ?? 200, headers: route.headers });
}, { preconnect: () => {} }) as typeof fetch;

if (HD_LISTEN_PORT) {
  const serve = Bun.serve.bind(Bun);
  (Bun as { serve: unknown }).serve = (options: object) => serve({ ...options, port: Number(HD_LISTEN_PORT) } as never);
}
