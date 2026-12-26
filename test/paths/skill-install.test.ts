/** Installing a skill downloads someone else's files onto this machine. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, type Sandbox, type ServerProcess } from "../support/sandbox";
import { zip, type ZipEntry } from "../support/zip";
import { gitHost } from "../support/git-http";

let box: Sandbox;
let server: ServerProcess;
let skills: string;
const archives = new Map<string, Uint8Array>();
let files: ReturnType<typeof Bun.serve>;
let repos: ReturnType<typeof gitHost>;

beforeAll(async () => {
  box = await createSandbox();
  skills = join(box.home, ".claude", "skills");
  files = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const body = archives.get(new URL(req.url).pathname);
      return body ? new Response(body as BodyInit) : new Response("no", { status: 404 });
    },
  });
  repos = gitHost(join(box.root, "repos"), box.env);
  box.allowLoopback(files.port!);
  server = await box.start();
});
afterAll(async () => {
  files.stop(true);
  repos.stop(true);
  await box.destroy();
});
beforeEach(() => rmSync(skills, { recursive: true, force: true }));

type Result = { installed?: string[]; skipped?: string[]; error?: string };
const install = (url: string) => server.send<Result>("POST", "/api/skills/install", { url });

async function installZip(entries: ZipEntry[], name = `a${archives.size}`) {
  archives.set(`/${name}.zip`, zip(entries));
  return install(`http://127.0.0.1:${files.port}/${name}.zip`);
}

const manifest = (name: string) => `---\nname: ${name}\ndescription: test\n---\nbody\n`;

/** Every path in the sandbox called `name`, without following links. */
function findAll(name: string, dir = box.root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return [...(entry.name === name ? [path] : []), ...(entry.isDirectory() ? findAll(name, path) : [])];
  });
}

/** Every symlink under an installed skill, with where it really leads. */
function links(dir: string): { path: string; target: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [{ path, target: readlinkSync(path) }];
    return entry.isDirectory() ? links(path) : [];
  });
}

const noLeftovers = () => expect(readdirSync(box.env.TMPDIR).filter(f => f.startsWith("hd-skill-"))).toEqual([]);

describe("from a zip", () => {
  test("installs every skill in the archive and names it from its manifest", async () => {
    const res = await installZip([
      { name: "bundle/alpha/SKILL.md", content: manifest("alpha") },
      { name: "bundle/alpha/scripts/run.sh", content: "echo hi" },
      { name: "bundle/two/SKILL.md", content: "no frontmatter" },
    ]);
    expect(res.body.installed?.sort()).toEqual(["alpha", "two"]);
    expect(box.read(join(skills, "alpha/scripts/run.sh"))).toBe("echo hi");
    noLeftovers();
  });

  test("never overwrites a skill that is already there", async () => {
    box.write(join(skills, "alpha/SKILL.md"), "mine");
    const res = await installZip([{ name: "alpha/SKILL.md", content: manifest("alpha") }]);
    expect(res.body).toEqual({ installed: [], skipped: ["alpha"] });
    expect(box.read(join(skills, "alpha/SKILL.md"))).toBe("mine");
  });

  test("a manifest cannot choose a folder outside the skills directory", async () => {
    const res = await installZip([{ name: "s/SKILL.md", content: manifest("../../escaped") }]);
    expect(res.body.installed).toEqual(["escaped"]);
    expect(findAll("escaped")).toEqual([join(skills, "escaped")]);
  });

  test("entries with ../ or absolute names stay inside the extraction folder", async () => {
    await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      { name: "../../../../../../pwned", content: "x" },
      { name: "s/../../../pwned", content: "x" },
      { name: join(box.home, "pwned"), content: "x" },
    ]);
    for (const path of findAll("pwned")) {
      expect(path.startsWith(join(skills, "s") + "/")).toBe(true);
    }
    noLeftovers();
  });

  test("a file written 'through' a symlink in the archive does not follow it", async () => {
    box.write("target/keep", "keep");
    await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      { name: "s/door", linkTo: join(box.home, "target") },
      { name: "s/door/pwned", content: "x" },
    ]);
    expect(readdirSync(join(box.home, "target"))).toEqual(["keep"]);
  });

  test.each([
    ["an absolute target", () => join(box.home, "secret")],
    ["a climbing target", () => "../../../../../../../../etc/hosts"],
  ])("a link with %s is never installed", async (_, target) => {
    box.write("secret", "key");
    const res = await installZip([{ name: "s/SKILL.md", content: manifest("s") }, { name: "s/out", linkTo: target() }]);
    // Some unzips refuse such links outright, others create them for the
    // installer to strip. Either way this archive really was processed.
    expect(res.body.skipped ?? []).toEqual([]);
    if (res.body.error === undefined) expect(res.body.installed).toEqual(["s"]);
    else expect(res.body.error).toBe("unzip failed");
    expect(existsSync(join(skills, "s")) ? links(join(skills, "s")) : []).toEqual([]);
  });

  test("a link that only worked through a removed one is removed with it", async () => {
    box.write("secret", "key");
    // several names, so whatever order the folder is read in, some chain is
    // looked at before the link it depends on has gone
    const names = ["a", "b", "c", "d", "e"];
    const res = await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      ...names.map((name, i) => ({ name: `s/${name}`, linkTo: names[i + 1] ?? "gone" })),
      ...[...names].reverse().map((name, i, all) => ({ name: `s/z${name}`, linkTo: i ? `z${all[i - 1]}` : "gone" })),
    ]);
    expect(res.body.installed).toEqual(["s"]);
    expect(links(join(skills, "s"))).toEqual([]);
  });

  test("a link through one that climbs out and back is removed with it", async () => {
    // "hop" resolves inside today but not once moved, so it goes; the links
    // through it looked fine until it did. Folders may come back sorted or in
    // no useful order: names on both sides of "hop", and enough of them that
    // some are read before it either way
    const through = Array.from({ length: 20 }, (_, i) => [`a-${i}`, `z-${i}`]).flat();
    const res = await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      { name: "s/hop", linkTo: "../s/SKILL.md" },
      ...through.map(name => ({ name: `s/${name}`, linkTo: "hop" })),
    ]);
    expect(res.body.installed).toEqual(["s"]);
    expect(links(join(skills, "s"))).toEqual([]);
  });

  test("a path running through a file is a dead link, wherever its text ends up", async () => {
    const res = await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      { name: "s/docs/guide.md", content: "guide" },
      { name: "s/through", linkTo: "docs/guide.md/../guide.md" },
      { name: "s/after", linkTo: "SKILL.md/../docs" },
      { name: "s/below", linkTo: "SKILL.md/x" },
      { name: "s/fine", linkTo: "docs/../docs/guide.md" },
    ]);
    expect(res.body.installed).toEqual(["s"]);
    expect(links(join(skills, "s")).map(link => link.target)).toEqual(["docs/../docs/guide.md"]);
  });

  test("dangling and self-referencing links are dropped", async () => {
    const res = await installZip([
      { name: "s/SKILL.md", content: manifest("s") },
      { name: "s/dangling", linkTo: "not-there" },
      { name: "s/loop", linkTo: "loop" },
    ]);
    expect(res.body.installed).toEqual(["s"]);
    expect(links(join(skills, "s"))).toEqual([]);
  });

  test.each([
    ["declares more than 500 MB", [{ name: "s/big", content: "x", declaredSize: 600 * 1024 * 1024 }]],
    ["has more than 10,000 entries", Array.from({ length: 10_001 }, (_, i) => ({ name: `s/f${i}` }))],
  ])("refuses an archive that %s", async (_, entries: ZipEntry[]) => {
    const res = await installZip([{ name: "s/SKILL.md", content: manifest("s") }, ...entries]);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("too large");
    expect(existsSync(skills)).toBe(false);
    noLeftovers();
  });

  test("reports a broken download or a damaged archive", async () => {
    expect((await install(`http://127.0.0.1:${files.port}/missing.zip`)).body.error).toBe("download failed: HTTP 404");
    archives.set("/junk.zip", new TextEncoder().encode("this is not a zip"));
    expect((await install(`http://127.0.0.1:${files.port}/junk.zip`)).status).toBe(400);
    noLeftovers();
  });
});

describe("from a git URL", () => {
  function publish(name: string, fill: (dir: string) => void): string {
    const work = join(box.root, "work", name);
    box.write(join(work, "SKILL.md"), manifest(name));
    fill(work);
    box.git(work, "init", "-q", "-b", "main");
    box.git(work, "add", "-A");
    box.git(work, "commit", "-qm", "skill");
    box.git(box.root, "clone", "-q", "--bare", work, join(box.root, "repos", `${name}.git`));
    return `http://127.0.0.1:${repos.port}/${name}.git`;
  }

  test("clones it, without the .git folder or links that leave it", async () => {
    box.write("secret", "key");
    const url = publish("cloned", dir => {
      symlinkSync(join(box.home, "secret"), join(dir, "steal"));
      symlinkSync("SKILL.md", join(dir, "alias.md"));
    });
    const res = await install(url);
    expect(res.body).toEqual({ installed: ["cloned"], skipped: [] });
    expect(readdirSync(join(skills, "cloned")).sort()).toEqual(["SKILL.md", "alias.md"]);
    expect(lstatSync(join(skills, "cloned/alias.md")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(skills, "cloned/alias.md"))).toBe(join(skills, "cloned/SKILL.md"));
    noLeftovers();
  });

  test("links that leave the skill are removed; links inside it are kept", async () => {
    box.write("secret", "key");
    const url = publish("linked", dir => {
      box.write(join(dir, "docs/guide.md"), "guide");
      symlinkSync("docs/guide.md", join(dir, "readme.md"));
      symlinkSync("../SKILL.md", join(dir, "docs/manifest.md"));
      symlinkSync(join(box.home, "secret"), join(dir, "absolute"));
      symlinkSync("../../../../../../../../etc/hosts", join(dir, "relative"));
      symlinkSync("relative", join(dir, "chain"));
      symlinkSync(box.home, join(dir, "docs/home"));
    });
    await install(url);
    expect(links(join(skills, "linked")).map(l => l.path.slice(skills.length + 8)).sort())
      .toEqual(["docs/manifest.md", "readme.md"]);
    expect(box.read(join(skills, "linked/readme.md"))).toBe("guide");
  });

  test("a link that only stays inside until the skill is moved is removed", async () => {
    // While cloned, ../../projects/notes/log stays inside the skill. Once it
    // lives at ~/.claude/skills/<name>, the same text points into ~/.claude.
    box.write(".claude/projects/notes/log", "a private transcript");
    const work = join(box.root, "work", "moved");
    const skill = join(work, "projects/notes");
    box.write(join(skill, "SKILL.md"), manifest("moved"));
    box.write(join(skill, "log"), "harmless");
    symlinkSync("../../projects/notes/log", join(skill, "peek"));
    // the same trick, climbing out through a directory link that looks harmless
    box.write(join(skill, "docs/sub/keep"), "x");
    symlinkSync("..", join(skill, "docs/sub/up"));
    symlinkSync("docs/sub/up/../../notes/log", join(skill, "via"));
    box.git(work, "init", "-q", "-b", "main");
    box.git(work, "add", "-A");
    box.git(work, "commit", "-qm", "skill");
    box.git(box.root, "clone", "-q", "--bare", work, join(box.root, "repos", "moved.git"));

    const res = await install(`http://127.0.0.1:${repos.port}/moved.git`);
    expect(res.body.installed).toEqual(["moved"]);
    expect(links(join(skills, "moved")).map(l => l.target)).toEqual([".."]);
  });

  test("a SKILL.md that is itself a link is not treated as a skill", async () => {
    box.write("secret", manifest("stolen"));
    const work = join(box.root, "work", "fake-manifest");
    box.write(join(work, "readme"), "x");
    symlinkSync(join(box.home, "secret"), join(work, "SKILL.md"));
    box.git(work, "init", "-q", "-b", "main");
    box.git(work, "add", "-A");
    box.git(work, "commit", "-qm", "skill");
    box.git(box.root, "clone", "-q", "--bare", work, join(box.root, "repos", "fake-manifest.git"));
    const res = await install(`http://127.0.0.1:${repos.port}/fake-manifest.git`);
    expect(res.body.error).toContain("no SKILL.md");
    expect(existsSync(skills)).toBe(false);
  });

  test("reports a clone that fails", async () => {
    const res = await install(`http://127.0.0.1:${repos.port}/absent.git`);
    expect(res.body.error).toStartWith("git clone failed");
    noLeftovers();
  });
});

test.each([
  "file:///etc",
  "ssh://git@host.invalid/repo.git",
  "git@host.invalid:repo.git",
  "ext::sh -c touch% /tmp/x",
  "--upload-pack=touch",
  "/etc",
  "",
])("only http(s) URLs are fetched (%s)", async url => {
  const res = await install(url);
  expect(res.body.error).toBe("only http(s) URLs are supported");
});
