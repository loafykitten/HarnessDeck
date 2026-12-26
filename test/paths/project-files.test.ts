/** What the browser can learn about files on this machine: the project list
    and tree, and the static file server. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createSandbox, type Sandbox, type ServerProcess } from "../support/sandbox";
import { raw } from "../support/http";
import type { Project } from "../../server/projects/projects";
import type { ProjectTree, TreeNode } from "../../server/projects/files";

let box: Sandbox;
let server: ServerProcess;

beforeAll(async () => {
  box = await createSandbox();
  const app = box.project("app", {
    "package.json": JSON.stringify({ dependencies: { svelte: "1" }, devDependencies: { vite: "1" } }),
    "bun.lock": "",
    "tsconfig.json": "{}",
    "src/main.ts": "",
    ".gitignore": "*.log\nnode_modules/\n",
  }, { git: true });
  box.write(join(app, "new-file.md"), "");
  box.write(join(app, "debug.log"), "");
  box.write(join(app, "node_modules/pkg/index.js"), "");
  box.write(join(app, ".worktrees/x/file"), "");
  // a folder outside ~/Developer, reachable only through links
  box.write("outside/Cargo.toml", "");
  box.write("outside/top-secret-filename", "");
  symlinkSync(join(box.home, "outside"), join(app, "shortcut"));
  symlinkSync(join(box.home, "outside"), join(box.dev, "linked-project"));
  box.write(join(box.dev, "a-file-not-a-project"), "");
  mkdirSync(join(box.dev, ".hidden"));
  server = await box.start();
});
afterAll(() => box.destroy());

const tree = (name: string) => server.json<ProjectTree>(`/api/projects/${encodeURIComponent(name)}/tree?fresh=1`);
const flatten = (node: TreeNode): TreeNode[] => [node, ...(node.children ?? []).flatMap(flatten)];

test("lists only real folders directly under ~/Developer", async () => {
  const projects = await server.json<Project[]>("/api/projects");
  expect(projects.map(p => p.name)).toEqual(["app"]);
});

test("the tree shows git status and skips dependency folders", async () => {
  const { root, git, truncated } = await tree("app");
  expect({ git, truncated }).toEqual({ git: true, truncated: false });
  const status = Object.fromEntries(flatten(root).map(n => [n.path, n.git]));
  expect(status["src/main.ts"]).toBe("tracked");
  expect(status["new-file.md"]).toBe("untracked");
  expect(status["debug.log"]).toBe("ignored");
  expect(Object.keys(status).filter(p => /node_modules|\.worktrees|\.git\//.test(p))).toEqual([]);
});

test("the tree names a link but never looks through it", async () => {
  const nodes = flatten((await tree("app")).root);
  expect(nodes.find(n => n.path === "shortcut")).toMatchObject({ kind: "file" });
  expect(JSON.stringify(nodes)).not.toContain("top-secret-filename");
});

test.each(["..", ".", "../outside", "app/../..", "linked-project", "a-file-not-a-project", "/etc", "nope"])(
  "%p is not a project: no tree, no stack",
  async name => {
    for (const view of ["tree", "stack"]) {
      const res = await raw(server.port, { path: `/api/projects/${encodeURIComponent(name)}/${view}` });
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("top-secret-filename");
    }
  },
);

test("detects the stack", async () => {
  expect(await server.json<object>("/api/projects/app/stack"))
    .toEqual({ stack: ["Bun", "Svelte", "Vite", "TypeScript"] });
});

test("reports git state and recent activity", async () => {
  const older = box.project("older", { a: "1" }, { git: true });
  box.git(older, "checkout", "-q", "-b", "feature/x");
  box.git(older, "branch", "spare");
  box.write(join(older, "a"), "2");
  box.write(join(older, "b"), "3");
  // activity comes from Claude Code's transcript folder for that path
  const slug = older.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = box.write(join(box.home, ".claude/projects", slug, "s.jsonl"), "{}");
  utimesSync(transcript, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));

  const found = (await server.json<Project[]>("/api/projects")).find(p => p.name === "older")!;
  expect(found.lastActivity).toBe(Date.parse("2026-01-02T03:04:05Z"));
  expect(found.git).toEqual({ branch: "feature/x", ahead: null, dirty: 2, branches: ["spare"], worktrees: [] });
});

describe("static files", () => {
  test.each([
    "/../package.json", "/../../server/index.ts", "/%2e%2e/%2e%2e/package.json", "/..%2f..%2fpackage.json",
    "/assets/..%2f..%2f..%2fpackage.json", "/assets/../../../README.md", "//etc/hosts",
    "/..%5c..%5cpackage.json",
  ])("%s serves nothing from outside the web build", async path => {
    const res = await raw(server.port, { path });
    expect(res.text).not.toContain('"dependencies"');
    expect(res.text).not.toContain("Bun.serve");
    expect(res.text).not.toContain("## Running it");
    expect(res.text).not.toContain("localhost\n");
  });

  test("unknown routes get the app, unknown API routes get 404", async () => {
    const page = await server.fetch("/some/deep/link");
    expect(await page.text()).toContain('<div id="app">');
    expect((await server.fetch("/api/unknown")).status).toBe(404);
  });

  test("serves the prebuilt gzip when the client accepts it", async () => {
    const html = await (await server.fetch("/")).text();
    const script = html.match(/src="(\/assets\/[^"]+\.js)"/)![1];
    const packed = await server.fetch(script, { headers: { "accept-encoding": "gzip" }, decompress: false } as RequestInit);
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(packed.headers.get("cache-control")).toContain("immutable");
    const plain = await server.fetch(script, { headers: { "accept-encoding": "gzip;q=0" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(gunzipSync(new Uint8Array(await packed.arrayBuffer())).toString()).toBe(await plain.text());
  });
});
