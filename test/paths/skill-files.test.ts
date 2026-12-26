/** The skills editor reads and writes files by a path the browser supplies. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, type Sandbox, type ServerProcess } from "../support/sandbox";
import { raw } from "../support/http";

let box: Sandbox;
let server: ServerProcess;
let claude: string;
let codex: string;

const manifest = "---\nname: tidy\ndescription: tidies\n---\nbody\n";

beforeAll(async () => {
  box = await createSandbox();
  claude = join(box.home, ".claude/skills");
  codex = join(box.home, ".codex/skills");
  box.write("secret.md", "SECRET");
  box.write(".claude/settings.json", "{}");
  box.write(join(claude, "tidy/SKILL.md"), manifest);
  box.write(join(claude, "tidy/notes.md"), "notes");
  symlinkSync(join(box.home, "secret.md"), join(claude, "tidy/leak.md"));
  symlinkSync(box.home, join(claude, "tidy/homedir"));
  symlinkSync(join(box.home, "not-yet-there.md"), join(claude, "tidy/dangling.md"));
  // a skill whose manifest is a link to something private
  mkdirSync(join(claude, "sneaky"), { recursive: true });
  box.write("private-manifest", "---\ndescription: SECRET\n---\nSECRET\n");
  symlinkSync(join(box.home, "private-manifest"), join(claude, "sneaky/SKILL.md"));
  // a skill the user keeps elsewhere and links in: that is allowed
  box.write("dotfiles/linked/SKILL.md", "---\nname: linked\ndescription: from dotfiles\n---\n");
  symlinkSync(join(box.home, "dotfiles/linked"), join(claude, "linked"));
  server = await box.start();
});
afterAll(() => box.destroy());

const fileUrl = (skill: string, path: string) =>
  `/api/skills/${encodeURIComponent(skill)}/file?path=${encodeURIComponent(path)}`;
const readFile = async (skill: string, path: string) => {
  const res = await server.fetch(fileUrl(skill, path));
  return { status: res.status, body: await res.text() };
};
const writeFile = async (skill: string, path: string, content: string) =>
  (await server.fetch(fileUrl(skill, path), { method: "PUT", body: content })).status;

const escapes = [
  "../../settings.json",
  "../../../secret.md",
  "notes.md/../../../settings.json",
  "..",
  "",
  "leak.md",
  "homedir/secret.md",
  "homedir/.claude/settings.json",
  "dangling.md",
];

test("reads files inside a skill", async () => {
  expect(await readFile("tidy", "notes.md")).toEqual({ status: 200, body: "notes" });
});

test.each([...escapes, "/etc/hosts"])("never reads %p", async path => {
  const res = await readFile("tidy", path);
  expect(res.status).toBe(404);
  expect(res.body).not.toContain("SECRET");
});

test.each(escapes)("never writes %p", async path => {
  expect(await writeFile("tidy", path, "OWNED")).toBe(400);
  expect(box.read("secret.md")).toBe("SECRET");
  expect(box.read(".claude/settings.json")).toBe("{}");
  expect(box.read("not-yet-there.md")).toBeNull();
});

test("an absolute path is treated as relative to the skill", async () => {
  expect(await writeFile("tidy", join(box.home, "secret.md"), "OWNED")).toBe(400);
  expect(box.read("secret.md")).toBe("SECRET");
});

test("the editor cannot create new files", async () => {
  expect(await writeFile("tidy", "new.md", "x")).toBe(400);
  expect(existsSync(join(claude, "tidy/new.md"))).toBe(false);
});

test("listing and detail views do not follow a manifest out of its skill", async () => {
  const list = await (await server.fetch("/api/skills")).text();
  const detail = await (await server.fetch("/api/skills/sneaky")).text();
  expect(list + detail).not.toContain("SECRET");
});

test("a skill folder that is itself a link works", async () => {
  expect((await readFile("linked", "SKILL.md")).body).toContain("from dotfiles");
});

test.each(["..", "../..", "tidy/..", "a/b", ".", "%2e%2e"])("%p is not a skill name", async name => {
  const encoded = encodeURIComponent(name);
  for (const [method, path] of [
    ["GET", `/api/skills/${encoded}`],
    ["DELETE", `/api/skills/${encoded}`],
    ["GET", `/api/skills/${encoded}/file?path=SKILL.md`],
  ]) {
    const res = await raw(server.port, { method, path });
    expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
  }
  expect(box.read(".claude/settings.json")).toBe("{}");
  expect(existsSync(join(claude, "tidy/SKILL.md"))).toBe(true);
});

test("an edit reaches every harness that has the skill, and sync makes them equal", async () => {
  box.write(join(claude, "shared/SKILL.md"), manifest);
  expect((await server.send("POST", "/api/skills/shared/sync", { to: "codex" })).status).toBe(200);
  expect(box.read(join(codex, "shared/SKILL.md"))).toBe(manifest);
  const listed = await server.json<{ name: string; harnesses: string[] }[]>("/api/skills");
  expect(listed.find(s => s.name === "shared")?.harnesses).toEqual(["claude", "codex"]);

  expect(await writeFile("shared", "SKILL.md", "edited")).toBe(200);
  expect(box.read(join(claude, "shared/SKILL.md"))).toBe("edited");
  expect(box.read(join(codex, "shared/SKILL.md"))).toBe("edited");
});

test("sync refuses a destination that is not a harness", async () => {
  for (const to of ["../../x", "claude", ""]) {
    expect((await server.send("POST", "/api/skills/tidy/sync", { to })).status).toBe(400);
  }
});

test("deleting a linked skill removes the link, not the folder it points to", async () => {
  expect((await server.send("DELETE", "/api/skills/linked")).status).toBe(200);
  expect(() => lstatSync(join(claude, "linked"))).toThrow();
  expect(box.read("dotfiles/linked/SKILL.md")).toContain("from dotfiles");
});

describe("generating a skill", () => {
  const generate = (name: string, prompt: string) =>
    server.send<{ job?: string; error?: string }>("POST", "/api/skills/generate", { name, prompt });
  const finished = async (job: string) => {
    for (;;) {
      const state = await server.json<{ status: string }>(`/api/skills/jobs/${job}`);
      if (state.status !== "running") return state.status;
      await Bun.sleep(20);
    }
  };

  test("runs the agent inside the new skill folder", async () => {
    const { status, body } = await generate("From Prompt!", "make a thing");
    expect(status).toBe(202);
    expect(await finished(body.job!)).toBe("done");
    expect(box.read(join(claude, "From-Prompt/SKILL.md"))).toContain("made by the fake");
    expect(box.calls("claude").find(c => c.args.startsWith("-p"))?.cwd).toBe(join(claude, "From-Prompt"));
  });

  test("leaves nothing behind when it fails", async () => {
    const { body } = await generate("broken", "MAKE-IT-FAIL");
    expect(await finished(body.job!)).toBe("error");
    expect(existsSync(join(claude, "broken"))).toBe(false);
  });

  test("never overwrites an existing skill", async () => {
    expect((await generate("tidy", "replace it")).body.error).toContain("already exists");
    expect(box.read(join(claude, "tidy/SKILL.md"))).toBe(manifest);
  });
});
