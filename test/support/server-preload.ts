/** Loaded into the server under test (`bun --preload`):

    - every `fetch` is answered from the sandbox's route table, loopback ones
      included, and a URL that isn't in it is recorded and refused before any
      connection is made;
    - the Claude Agent SDK is pointed at the sandbox's fake `claude`, never the
      program bundled with it. */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { plugin } from "bun";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type { FakeRoute } from "./internet";

const { HD_SANDBOX, HD_NET_ROUTES, HD_NET_REQUESTS, HD_NET_LOG, HD_LISTEN_PORT } = process.env;
if (!HD_SANDBOX || !HD_NET_ROUTES || !HD_NET_REQUESTS || !HD_NET_LOG) {
  throw new Error("server-preload is only for sandboxed servers");
}

const SDK = "@anthropic-ai/claude-agent-sdk";
const claude = join(HD_SANDBOX, "bin", "claude");
const { query } = sdk;
const sandboxed: typeof query = args =>
  query({ ...args, options: { ...args.options, pathToClaudeCodeExecutable: claude } });
plugin({
  name: "sandboxed-claude-sdk",
  setup(build) {
    build.module(SDK, () => ({ loader: "object", exports: { ...sdk, query: sandboxed } }));
  },
});
// fail closed: a server that could still start the real program must not start
if ((await import(SDK)).query !== sandboxed) throw new Error("could not replace the Claude SDK");

const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const routes = JSON.parse(readFileSync(HD_NET_ROUTES, "utf8")) as Record<string, FakeRoute>;
  // the longest matching prefix wins, so a test can override one endpoint
  const prefix = Object.keys(routes)
    .filter(candidate => request.url.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix && routes[prefix].pass && LOOPBACK.has(new URL(request.url).hostname)) {
    // a redirect would skip this check, so it is handed back instead
    return realFetch(input, { ...init, redirect: "manual" });
  }

  appendFileSync(HD_NET_REQUESTS, JSON.stringify({
    method: request.method,
    url: request.url,
    headers: Object.fromEntries(request.headers),
    body: request.body ? await request.text() : "",
  }) + "\n");

  if (!prefix) {
    appendFileSync(HD_NET_LOG, `${request.method} ${request.url}\n`);
    throw new Error(`not faked in this sandbox: ${request.url}`);
  }
  const route = routes[prefix];
  return new Response(route.body ?? "", { status: route.status ?? 200, headers: route.headers });
}, { preconnect: () => {} }) as typeof fetch;

if (HD_LISTEN_PORT) {
  const serve = Bun.serve.bind(Bun);
  (Bun as { serve: unknown }).serve = (options: object) => serve({ ...options, port: Number(HD_LISTEN_PORT) } as never);
}
