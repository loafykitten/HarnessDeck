/** A throwaway world for HarnessDeck: its own HOME, fake agent CLIs, its own
    tmux socket and a fake internet. Tests and demo mode both run the real
    server inside one. It is not an OS sandbox: it works by handing the server
    nothing that points at the user's files, sessions or accounts. */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Subprocess } from "bun";
import { SANDBOX_MARKER } from "./guard-marker";
import { onInterrupt } from "./interrupt";
import { defaultRoutes, type FakeRoute } from "./internet";

export const REPO = join(import.meta.dir, "..", "..");
const SUPPORT = import.meta.dir;
const FAKE_CLIS = ["claude", "codex", "bunx", "security", "tailscale", "tmux"];

/** The tmux binary to hide behind the wrapper: HD_TEST_TMUX, else PATH. */
function realTmux(): string {
  const found = process.env.HD_TMUX_REAL ?? process.env.HD_TEST_TMUX ?? Bun.which("tmux");
  if (!found || !existsSync(found)) {
    throw new Error("tmux not found: install it (brew install tmux) or set HD_TEST_TMUX=/path/to/tmux");
  }
  return found;
}

export async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

/** Poll until `check` returns something truthy. */
export async function until<T>(
  check: () => T | Promise<T>,
  what = "condition",
  timeoutMs = 8_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ""}`);
    }
    await Bun.sleep(20);
  }
}

export interface ServerProcess {
  pid: number;
  port: number;
  base: string;
  /** Everything the server printed, for failure messages. */
  output(): string;
  /** SIGKILL by default, like a crash: tmux sessions must survive it. */
  stop(signal?: NodeJS.Signals): Promise<void>;
  exited: Promise<number>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  json<T = any>(path: string, init?: RequestInit): Promise<T>;
  send<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

export interface Sandbox {
  root: string;
  home: string;
  dev: string;
  env: Record<string, string>;
  /** Internet requests made by subprocesses (they are refused). */
  violations: string[];
  /** Every refused request so far, forgetting them: for tests that cause one. */
  takeViolations(): string[];
  /** Let the server under test fetch from a loopback port the test opened. */
  allowLoopback(port: number): void;
  /** `path` is inside the sandbox, or this throws. */
  write(path: string, content: string | Uint8Array): string;
  read(path: string): string | null;
  /** Replace the fake internet's answer for a URL prefix. */
  route(prefix: string, response: FakeRoute | null): void;
  /** Requests the server made to the fake internet. */
  requests(): { method: string; url: string; headers: Record<string, string>; body: string }[];
  /** Fake CLI invocations, as [cli, cwd, args]. */
  calls(cli?: string): { cli: string; cwd: string; args: string }[];
  /** Run tmux against the sandbox's private socket. */
  tmux(...args: string[]): { ok: boolean; out: string };
  /** A project under ~/Developer; with `git`, one commit on main. */
  project(name: string, files?: Record<string, string>, opts?: { git?: boolean }): string;
  git(cwd: string, ...args: string[]): string;
  start(opts?: {
    port?: number; env?: Record<string, string>; listenAsDefaultPort?: boolean;
    /** Where the server is started from. Defaults to the repository. */
    cwd?: string;
  }): Promise<ServerProcess>;
  /** Kill everything and delete the sandbox. Throws if anything tried to reach the internet. */
  destroy(): Promise<void>;
}

export interface SandboxOptions {
  /** Where to create it. Defaults to the outer temp dir. */
  base?: string;
}

export async function createSandbox(opts: SandboxOptions = {}): Promise<Sandbox> {
  // requests to the servers started here go straight to them, past any proxy
  // the caller's shell has set
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost";
  const tmux = realTmux();
  const base = opts.base ?? process.env.HD_TMP_BASE ?? tmpdir();
  // realpath: macOS's /var is a symlink, and the app compares real paths
  const root = realpathSync(mkdtempSync(join(base, "hd-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  const socket = join(root, "t.sock");
  const routesPath = join(root, "routes.json");
  const requestLog = join(root, "requests.jsonl");
  const netLog = join(root, "violations.log");
  const token = crypto.randomUUID();
  writeFileSync(join(root, SANDBOX_MARKER), token);

  const children = new Set<Subprocess>();
  const forget = onInterrupt(() => {
    for (const child of children) child.kill("SIGKILL");
    if (existsSync(socket)) Bun.spawnSync([tmux, "-S", socket, "kill-server"]);
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [home, bin, tmp, join(home, "Developer"), join(home, ".fake")]) {
    mkdirSync(dir, { recursive: true });
  }
  // an interactive zsh with no rc file at all offers to create one
  writeFileSync(join(home, ".zshrc"), "");
  // background repacking would race the tests that copy repositories
  writeFileSync(join(home, ".gitconfig"), "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n");

  for (const name of FAKE_CLIS) {
    const target = join(bin, name);
    writeFileSync(target, readFileSync(join(SUPPORT, "fakes", name)));
    chmodSync(target, 0o755);
  }
  // a repository's .env must not reach anything running in here
  writeFileSync(join(bin, "bun"), `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' --no-env-file "$@"\n`);
  chmodSync(join(bin, "bun"), 0o755);

  const violations: string[] = [];
  // Anything a subprocess (git, curl, a CLI) sends off-machine goes to the
  // "proxy", which records the request line and hangs up.
  const proxy: Server = createServer(connection => {
    connection.once("data", data => {
      violations.push(data.toString().split("\r\n")[0]);
      connection.destroy();
    });
    connection.on("error", () => {});
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  proxy.unref();
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

  // Built from scratch, never inherited: no TMUX, no API keys, no overrides.
  const env: Record<string, string> = {
    HOME: home,
    ZDOTDIR: home,
    PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    TMPDIR: tmp,
    TZ: "UTC",
    LANG: "en_US.UTF-8",
    SHELL: "/bin/sh",
    HD_SANDBOX: root,
    HD_SANDBOX_TOKEN: token,
    // the app's path overrides, pinned so nothing else can set them
    HD_CODEX_CONFIG: join(home, ".codex", "config.toml"),
    HARNESSDECK_SESSIONS_PATH: join(home, ".config", "harnessdeck", "sessions.json"),
    HD_SUPPORT: SUPPORT,
    HD_TMUX_REAL: tmux,
    HD_TMUX_SOCKET: socket,
    TMUX_TMPDIR: root,
    HD_NET_ROUTES: routesPath,
    HD_NET_REQUESTS: requestLog,
    HD_NET_LOG: netLog,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    no_proxy: "127.0.0.1,localhost,::1",
    NO_PROXY: "127.0.0.1,localhost,::1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Sandbox",
    GIT_AUTHOR_EMAIL: "sandbox@example.invalid",
    GIT_COMMITTER_NAME: "Sandbox",
    GIT_COMMITTER_EMAIL: "sandbox@example.invalid",
  };

  const routes: Record<string, FakeRoute> = defaultRoutes();
  const saveRoutes = () => writeFileSync(routesPath, JSON.stringify(routes));
  saveRoutes();

  const servers = new Set<ServerProcess>();
  const lines = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

  const runTmux = (...args: string[]) => {
    const result = Bun.spawnSync([join(bin, "tmux"), ...args], { env });
    return { ok: result.exitCode === 0, out: result.stdout.toString() };
  };

  /** `path` relative to HOME, refused if it lands outside the sandbox, by name
      or through a link. */
  const inside = (path: string) => {
    const full = resolve(home, path);
    // the link itself, not what it points to: a dangling one still leads outside
    const present = (at: string) => lstatSync(at, { throwIfNoEntry: false }) !== undefined;
    let existing = full;
    while (!present(existing)) existing = dirname(existing);
    let real = "";
    try {
      real = realpathSync(existing);
    } catch { /* leads nowhere: refused below */ }
    for (const candidate of [full, real]) {
      if (candidate !== root && !candidate.startsWith(root + sep)) {
        throw new Error(`refusing to write outside the sandbox: ${path}`);
      }
    }
    return full;
  };

  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.toString().trim();
  };

  const sandbox: Sandbox = {
    root,
    home,
    dev: join(home, "Developer"),
    env,
    violations,
    takeViolations() {
      const found = [...violations.splice(0), ...lines(netLog)];
      rmSync(netLog, { force: true });
      return found;
    },
    allowLoopback(port) {
      for (const host of ["127.0.0.1", "localhost"]) sandbox.route(`http://${host}:${port}/`, { pass: true });
    },
    write(path, content) {
      const full = inside(path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
      return full;
    },
    read(path) {
      const full = resolve(home, path);
      return existsSync(full) ? readFileSync(full, "utf8") : null;
    },
    route(prefix, response) {
      if (response) routes[prefix] = response;
      else delete routes[prefix];
      saveRoutes();
    },
    requests: () => lines(requestLog).map(line => JSON.parse(line)),
    calls(cli) {
      return lines(join(home, ".fake", "calls.log"))
        .map(line => {
          const [name, cwd, args] = line.split("\t");
          return { cli: name, cwd, args: args ?? "" };
        })
        .filter(call => !cli || call.cli === cli);
    },
    tmux: runTmux,
    git,
    project(name, files = {}, projectOpts = {}) {
      const dir = inside(join("Developer", name));
      mkdirSync(dir, { recursive: true });
      for (const [path, content] of Object.entries(files)) sandbox.write(join(dir, path), content);
      if (projectOpts.git) {
        git(dir, "init", "-q", "-b", "main");
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "--allow-empty", "-m", "initial");
      }
      return dir;
    },
    async start(startOpts = {}) {
      const port = startOpts.port ?? await freePort();
      const child: Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
        [process.execPath, "--no-env-file", "--preload", join(SUPPORT, "server-preload.ts"), join(REPO, "server", "index.ts")],
        {
          cwd: startOpts.cwd ?? REPO,
          env: {
            ...env,
            // listenAsDefaultPort: the app believes it is on 4553 (which turns
            // Tailscale setup on) while the preload binds a random port
            ...(startOpts.listenAsDefaultPort
              ? { PORT: "4553", HD_LISTEN_PORT: String(port) }
              : { PORT: String(port) }),
            ...startOpts.env,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      children.add(child);
      let output = "";
      const drain = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
      };
      void drain(child.stdout);
      void drain(child.stderr);
      const base = `http://127.0.0.1:${port}`;
      const serverProcess: ServerProcess = {
        pid: child.pid,
        port,
        base,
        output: () => output,
        exited: child.exited,
        async stop(signal = "SIGKILL") {
          child.kill(signal);
          await child.exited;
          children.delete(child);
          servers.delete(serverProcess);
        },
        fetch: (path, init) => fetch(base + path, init),
        async json<T>(path: string, init?: RequestInit): Promise<T> {
          const res = await fetch(base + path, init);
          const text = await res.text();
          if (!res.ok) throw new Error(`${path} → ${res.status} ${text}`);
          return JSON.parse(text) as T;
        },
        async send<T>(method: string, path: string, body?: unknown) {
          const res = await fetch(base + path, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          return { status: res.status, body: await res.json().catch(() => null) as T };
        },
      };
      servers.add(serverProcess);
      try {
        await Promise.race([
          until(() => output.includes("HarnessDeck →"), "server to start"),
          child.exited.then(code => { throw new Error(`server exited with ${code}`); }),
        ]);
      } catch (error) {
        throw new Error(`${error}\n${output}`);
      }
      return serverProcess;
    },
    async destroy() {
      for (const server of [...servers]) await server.stop();
      for (const child of children) child.kill("SIGKILL");
      runTmux("kill-server");
      proxy.close();
      const reached = [...violations, ...lines(netLog)];
      await rm(root, { recursive: true, force: true });
      forget();
      if (reached.length) {
        throw new Error(`something tried to reach the internet or an unexpected local port:\n${reached.join("\n")}`);
      }
    },
  };
  return sandbox;
}
