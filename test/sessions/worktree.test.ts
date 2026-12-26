/** An isolated chat gets its own checkout, and deleting the chat must never
    throw work away. Driven through the API against real git repositories. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, type Sandbox, type ServerProcess } from "../support/sandbox";
import type { ChatSession } from "../../shared/chat";

let box: Sandbox;
let server: ServerProcess;

beforeAll(async () => {
  box = await createSandbox();
  server = await box.start();
});
afterAll(() => box.destroy());

const repo = (name: string) => box.project(name, { "README.md": `# ${name}\n` }, { git: true });
const isolated = (project: string, name: string) =>
  server.send<ChatSession & { error?: string }>("POST", "/api/chat/sessions", { project, name, worktree: true });
const remove = (id: string) => server.send("DELETE", `/api/chat/sessions/${id}`);
const branches = (dir: string) => box.git(dir, "branch", "--format=%(refname:short)").split("\n").sort();

async function chatIn(project: string) {
  const dir = repo(project);
  const { body } = await isolated(project, "task");
  return { dir, id: body.id, tree: join(dir, body.worktree!) };
}

test("the chat works on its own branch and the main checkout stays clean", async () => {
  const dir = repo("lantern");
  const { status, body } = await isolated("lantern", "Fix: the Auth bug!");
  expect(status).toBe(201);
  expect(body.worktree).toBe(".worktrees/worktree-fix-the-auth-bug");
  const tree = join(dir, body.worktree!);
  expect(box.git(tree, "branch", "--show-current")).toBe("worktree-fix-the-auth-bug");
  expect(box.git(dir, "branch", "--show-current")).toBe("main");
  box.write(join(tree, "new.txt"), "work");
  expect(box.git(dir, "status", "--porcelain")).toBe("");
  // hidden through the local exclude file, without editing tracked files
  expect(box.read(join(dir, ".git/info/exclude"))).toContain(".worktrees/");
  expect(existsSync(join(dir, ".gitignore"))).toBe(false);
});

test("two chats with one name get two checkouts", async () => {
  repo("orchard");
  const first = await isolated("orchard", "same");
  const second = await isolated("orchard", "same");
  expect([first.body.worktree, second.body.worktree])
    .toEqual([".worktrees/worktree-same", ".worktrees/worktree-same-2"]);
});

test.each([
  ["a plain folder", () => box.project("plain")],
  ["a folder inside some other repository", () => {
    box.git(box.dev, "init", "-q");
    return box.project("nested");
  }],
])("refuses to isolate %s", async (_, make) => {
  const dir = make();
  const res = await isolated(dir.split("/").pop()!, "x");
  expect(res.status).toBe(404);
  expect(res.body.error).toContain("not a git repository");
  expect(existsSync(join(dir, ".worktrees"))).toBe(false);
  rmSync(join(box.dev, ".git"), { recursive: true, force: true });
});

test("refuses a repository where a worktree could bring its own git config", async () => {
  const dir = repo("configured");
  box.git(dir, "config", "extensions.worktreeConfig", "true");
  const res = await isolated("configured", "x");
  expect(res.body.error).toContain("worktreeConfig");
});

test("never runs hooks or fsmonitor programs the repository configures", async () => {
  const dir = repo("hooked");
  const marker = join(box.root, "ran-repo-code");
  const script = box.write(join(dir, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(script, 0o755);
  box.git(dir, "config", "core.fsmonitor", script);
  rmSync(marker, { force: true }); // setting up may itself have triggered it

  const { body } = await isolated("hooked", "x");
  expect(body.worktree).not.toBeNull();
  await server.json("/api/projects");
  await server.json("/api/projects/hooked/tree");
  await remove(body.id);
  expect(existsSync(marker)).toBe(false);
});

describe("deleting the chat", () => {
  test("removes a checkout with nothing to lose", async () => {
    const { dir, id, tree } = await chatIn("clean");
    expect((await remove(id)).status).toBe(200);
    expect(existsSync(tree)).toBe(false);
    expect(branches(dir)).toEqual(["main"]);
  });

  test("removes one whose commits are already merged", async () => {
    const { dir, id, tree } = await chatIn("merged");
    box.write(join(tree, "feature.txt"), "done");
    box.git(tree, "add", "-A");
    box.git(tree, "commit", "-qm", "feature");
    box.git(dir, "merge", "-q", "worktree-task");
    await remove(id);
    expect(existsSync(tree)).toBe(false);
    expect(branches(dir)).toEqual(["main"]);
  });

  test("keeps uncommitted work", async () => {
    const { id, tree } = await chatIn("dirty");
    box.write(join(tree, "draft.txt"), "not saved anywhere else");
    await remove(id);
    expect(box.read(join(tree, "draft.txt"))).toBe("not saved anywhere else");
  });

  test("keeps commits that exist nowhere else", async () => {
    const { dir, id, tree } = await chatIn("unmerged");
    box.write(join(tree, "feature.txt"), "done");
    box.git(tree, "add", "-A");
    box.git(tree, "commit", "-qm", "only here");
    await remove(id);
    expect(existsSync(tree)).toBe(true);
    expect(branches(dir)).toContain("worktree-task");
  });

  test("keeps commits on a detached HEAD, even though the branch is merged", async () => {
    const { id, tree } = await chatIn("detached");
    box.git(tree, "checkout", "-q", "--detach");
    box.git(tree, "commit", "-q", "--allow-empty", "-m", "floating");
    await remove(id);
    expect(existsSync(tree)).toBe(true);
  });

  test("does not follow a rewritten commondir the agent could have planted", async () => {
    const { dir, id, tree } = await chatIn("planted");
    const evil = repo("evil-config");
    const marker = join(box.root, "ran-planted-filter");
    box.git(evil, "config", "filter.x.clean", `touch ${marker}; cat`);
    box.write(join(evil, ".git/info/attributes"), "* filter=x\n");
    box.write(join(dir, ".git/worktrees/worktree-task/commondir"), join(evil, ".git") + "\n");
    box.write(join(tree, "README.md"), "changed\n");
    await remove(id);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(tree)).toBe(true);
  });

  test("tidies up when the checkout was already deleted by hand", async () => {
    const { dir, id, tree } = await chatIn("vanished");
    rmSync(tree, { recursive: true });
    await remove(id);
    expect(branches(dir)).toEqual(["main"]);
  });
});
