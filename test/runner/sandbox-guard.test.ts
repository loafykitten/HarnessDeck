/** The promises the other tests rest on: they refuse to run outside a sandbox,
    nothing reaches one from the repository's .env, and the server inside one
    cannot call out. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox, REPO, type Sandbox, type ServerProcess } from "../support/sandbox";
import { raw } from "../support/http";
import { reply } from "../support/internet";

let box: Sandbox;
let outside: string;

beforeAll(async () => {
  box = await createSandbox();
  // in the test run's temp folder, but not inside this sandbox
  outside = mkdtempSync(join(tmpdir(), "outside-"));
});
afterAll(() => box.destroy());

const testFiles = readdirSync(join(REPO, "test"), { recursive: true, encoding: "utf8" })
  .filter(path => path.endsWith(".test.ts"));

test.each(testFiles)("%s imports the guard before anything else", path => {
  const firstImport = readFileSync(join(REPO, "test", path), "utf8").match(/^import .*$/m)![0];
  expect(firstImport).toStartWith('import "../support/guard";');
});

/** `bun test` as someone might type it, from a folder with no bunfig.toml.
    Two files: Bun reports a module that failed to load only to whoever
    imported it first, so the second is the one a mere `throw` would let in. */
function bareBunTest(env: Record<string, string>) {
  const folder = join(outside, "plain", "parsing");
  mkdirSync(join(outside, "plain", "support"), { recursive: true });
  mkdirSync(folder, { recursive: true });
  for (const name of ["guard.ts", "guard-marker.ts"]) {
    writeFileSync(join(outside, "plain", "support", name), readFileSync(join(REPO, "test", "support", name)));
  }
  for (const file of ["a", "b"]) {
    writeFileSync(join(folder, `${file}.test.ts`), `import "../support/guard";
      import { test } from "bun:test";
      import { writeFileSync } from "node:fs";
      test("${file}", () => writeFileSync(${JSON.stringify(join(outside, `ran-${file}`))}, ""));`);
  }
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "test"], { cwd: folder, env });
  return { code: result.exitCode, output: result.stderr.toString() + result.stdout.toString() };
}

const ran = () => readdirSync(outside).filter(name => name.startsWith("ran-")).sort();

test("test files refuse to run with an ordinary HOME, whatever the variables claim", () => {
  const home = join(outside, "ordinary-home");
  mkdirSync(home, { recursive: true });
  for (const env of <Record<string, string>[]>[
    {},
    { HD_SANDBOX: outside, HD_SANDBOX_TOKEN: "guess" },
    // a real sandbox's variables, but a HOME that is not its home
    { HD_SANDBOX: box.root, HD_SANDBOX_TOKEN: box.env.HD_SANDBOX_TOKEN },
  ]) {
    const { code, output } = bareBunTest({ PATH: box.env.PATH, ...env, HOME: home });
    expect(code).not.toBe(0);
    expect(output).toContain("bun run test");
  }
  expect(ran()).toEqual([]);
  // and they do run inside one, so the refusals above are the guard's
  expect(bareBunTest(box.env).code).toBe(0);
  expect(ran()).toEqual(["ran-a", "ran-b"]);
});

test("the sandbox refuses to write outside itself", () => {
  const target = join(outside, "sentinel");
  writeFileSync(target, "untouched");
  symlinkSync(outside, join(box.home, "way-out"));
  symlinkSync(join(outside, "not-yet"), join(box.home, "dangling"));
  for (const path of [target, join("way-out", "sentinel"), join("way-out", "new", "file"), "dangling", "../../escaped"]) {
    expect(() => box.write(path, "OWNED")).toThrow("outside the sandbox");
  }
  expect(readFileSync(target, "utf8")).toBe("untouched");
  expect(existsSync(join(outside, "not-yet"))).toBe(false);
});

test("requests to a sandbox's server skip the caller's proxy", async () => {
  let proxied = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { proxied++; return new Response("[]"); } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("direct") });
  const script = join(outside, "request.ts");
  writeFileSync(script, `
    import { createSandbox } from ${JSON.stringify(join(REPO, "test", "support", "sandbox"))};
    const box = await createSandbox();
    console.log(await fetch("http://127.0.0.1:${server.port}/").then(res => res.text()));
    await box.destroy();`);
  try {
    const url = `http://127.0.0.1:${proxy.port}`;
    const { NO_PROXY: _, no_proxy: __, ...env } = process.env;
    const child = Bun.spawn([process.execPath, "--no-env-file", script],
      { env: { ...env, HTTP_PROXY: url, http_proxy: url }, stdout: "pipe", stderr: "inherit" });
    expect((await new Response(child.stdout).text()).trim()).toBe("direct");
    expect(proxied).toBe(0);
  } finally {
    proxy.stop(true);
    server.stop(true);
  }
});

test("a .env where the server starts cannot point it outside", async () => {
  const config = 'model_provider = "acme"\n';
  const sentinel = join(outside, "config.toml");
  const registry = join(outside, "sessions.json");
  writeFileSync(sentinel, config);
  writeFileSync(registry, "[]");
  const folder = join(outside, "with-env");
  mkdirSync(folder);
  writeFileSync(join(folder, ".env"), [
    `HD_CODEX_CONFIG=${sentinel}`, `HARNESSDECK_SESSIONS_PATH=${registry}`,
    // not pinned by the sandbox: only --no-env-file keeps this one out
    "HARNESSDECK_ALLOWED_HOSTS=evil.example",
  ].join("\n"));
  box.write(".codex/config.toml", config);
  box.project("demo");

  const server = await box.start({ cwd: folder });
  expect((await server.send("PUT", "/api/codex/mode", { mode: "oauth" })).status).toBe(200);
  expect((await server.send("POST", "/api/sessions", { project: "demo", name: "main" })).status).toBe(201);
  expect((await raw(server.port, { host: "evil.example" })).status).toBe(403);
  await server.stop();

  expect(box.read(".codex/config.toml")).toBe('# model_provider = "acme"\n');
  expect(box.read(".config/harnessdeck/sessions.json")).toContain("cc-demo--main");
  expect(readFileSync(sentinel, "utf8")).toBe(config);
  expect(readFileSync(registry, "utf8")).toBe("[]");
});

test("the server's fetches are refused before they connect, loopback included", async () => {
  let hits = 0;
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (hits++, new Response("no")) });
  let server: ServerProcess | undefined;
  try {
    server = await box.start();
    const install = (url: string) => server!.send<{ error?: string }>("POST", "/api/skills/install", { url });
    const refused = await install(`http://127.0.0.1:${local.port}/s.zip`);
    expect(refused.body.error).toContain("not faked");
    // an allowed port that redirects elsewhere is not followed there
    box.route("https://example.invalid/", reply(""));
    const hop = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: () => Response.redirect(`http://127.0.0.1:${local.port}/s.zip`) });
    box.allowLoopback(hop.port!);
    expect((await install(`http://127.0.0.1:${hop.port}/s.zip`)).body.error).toContain("HTTP 302");
    hop.stop(true);
    expect((await install("https://elsewhere.invalid/s.zip")).body.error).toContain("not faked");
    expect(hits).toBe(0);
    expect(box.takeViolations()).toEqual([
      `GET http://127.0.0.1:${local.port}/s.zip`, "GET https://elsewhere.invalid/s.zip",
    ]);
  } finally {
    await server?.stop();
    local.stop(true);
  }
});
