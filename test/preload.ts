import "./support/guard";
import { plugin } from "bun";

const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  throw new Error(`no internet in tests: ${url}`);
}, { preconnect: () => {} }) as typeof fetch;

/** Lets `bun test` import the frontend's rune-using modules (*.svelte.ts). */
plugin({
  name: "svelte-module",
  setup(build) {
    build.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
      const { compileModule } = await import("../web/node_modules/svelte/src/compiler/index.js" as string);
      const js = new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(path).text());
      return { contents: compileModule(js, { filename: path, generate: "client" }).js.code, loader: "js" };
    });
  },
});
