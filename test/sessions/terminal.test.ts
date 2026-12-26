import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { openSocket } from "../support/ws";
import { upgrade } from "../support/http";
import type { Session } from "../../server/terminal/sessions";

const sessionsOn = (server: ServerProcess) => server.json<Session[]>("/api/sessions");
const create = (server: ServerProcess, project: string, name: string, harness?: string) =>
  server.send<{ id: string; error?: string }>("POST", "/api/sessions", { project, name, harness });
const close = (server: ServerProcess, id: string) =>
  server.send("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
const liveTmux = (box: Sandbox) =>
  box.tmux("list-sessions", "-F", "#{session_name}").out.split("\n").filter(Boolean).sort();
const pane = (box: Sandbox, id: string) => box.tmux("capture-pane", "-p", "-J", "-t", `${id}:`).out;
const launches = (box: Sandbox, cli: string) => box.calls(cli).filter(call => call.args !== "--version");

describe("a session's life", () => {
  let box: Sandbox;
  let server: ServerProcess;

  beforeAll(async () => {
    box = await createSandbox();
    for (const name of ["lantern", "orchard", "foo.bar", "foo-bar"]) box.project(name);
    server = await box.start();
  });
  afterAll(() => box.destroy());

  test("starting one runs the agent in that project, on the sandbox's tmux socket", async () => {
    const res = await create(server, "lantern", "main");
    expect(res).toEqual({ status: 201, body: { id: "cc-lantern--main" } });
    await until(() => launches(box, "claude").length > 0, "claude to launch");
    expect(launches(box, "claude")[0]).toEqual({ cli: "claude", cwd: join(box.dev, "lantern"), args: "" });
    expect(liveTmux(box)).toEqual(["cc-lantern--main"]);
    expect(box.env.HD_TMUX_SOCKET).toStartWith(box.root);

    const [session] = await sessionsOn(server);
    expect(session).toMatchObject({ project: "lantern", name: "main", harness: "claude", attached: 0 });
    const created = box.tmux("display-message", "-p", "-t", "cc-lantern--main:", "#{session_created}").out;
    expect(session.created).toBe(Number(created) * 1000);
  });

  test("a codex session is kept apart from a claude one with the same name", async () => {
    const res = await create(server, "lantern", "main", "codex");
    expect(res.body.id).toBe("cc-lantern--main--codex");
    await until(() => launches(box, "codex").length > 0, "codex to launch");
    const harnesses = (await sessionsOn(server)).map(s => s.harness).sort();
    expect(harnesses).toEqual(["claude", "codex"]);
  });

  test("names tmux cannot hold stay distinct and are listed as typed", async () => {
    const a = (await create(server, "foo.bar", "fix: the parser")).body.id;
    const b = (await create(server, "foo-bar", "fix: the parser")).body.id;
    const c = (await create(server, "foo-bar", "fix--the-parser")).body.id;
    expect(new Set([a, b, c]).size).toBe(3);
    const listed = await sessionsOn(server);
    expect(listed.find(s => s.id === a)).toMatchObject({ project: "foo.bar", name: "fix: the parser" });
    expect(listed.find(s => s.id === b)).toMatchObject({ project: "foo-bar", name: "fix: the parser" });
    expect(listed.find(s => s.id === c)).toMatchObject({ project: "foo-bar", name: "fix--the-parser" });
  });

  test("a second session with the same name is refused", async () => {
    const res = await create(server, "lantern", "main");
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("already exists");
  });

  test.each(["nowhere", "..", ".", "../lantern", "lantern/..", "/etc"])(
    "no session starts outside ~/Developer (%s)",
    async project => {
      const before = liveTmux(box);
      expect((await create(server, project, "x")).status).toBe(409);
      expect(liveTmux(box)).toEqual(before);
    },
  );

  test("bad input is rejected before anything runs", async () => {
    const before = liveTmux(box);
    expect((await create(server, "lantern", "")).status).toBe(400);
    expect((await create(server, "lantern", "x", "bash")).status).toBe(400);
    expect(liveTmux(box)).toEqual(before);
  });

  test("closing ends the tmux session and forgets it", async () => {
    const { id } = (await create(server, "orchard", "temp")).body;
    expect(liveTmux(box)).toContain(id);
    expect((await close(server, id)).status).toBe(200);
    expect(liveTmux(box)).not.toContain(id);
    expect((await sessionsOn(server)).map(s => s.id)).not.toContain(id);
    expect(box.read(".config/harnessdeck/sessions.json")).not.toContain(id);
    expect((await close(server, id)).status).toBe(404);
  });

  test("closing matches the whole name, never a prefix of another session", async () => {
    const { id } = (await create(server, "orchard", "release")).body;
    for (const prefix of ["cc-orchard--rel", "cc-orchard", "cc-"]) {
      expect((await close(server, prefix)).status).toBe(404);
      expect(await server.json<object>(`/api/sessions/${prefix}/alive`)).toEqual({ alive: false });
    }
    expect(liveTmux(box)).toContain(id);
  });

  test("other tmux sessions on the machine are invisible and untouchable", async () => {
    box.tmux("new-session", "-d", "-s", "my-own-work", "cat");
    expect((await sessionsOn(server)).map(s => s.id)).not.toContain("my-own-work");
    expect((await close(server, "my-own-work")).status).toBe(404);
    expect(await server.json<object>("/api/sessions/my-own-work/alive")).toEqual({ alive: false });
    expect((await upgrade(server.port, "/ws/session/my-own-work")).status).toBe(404);
    const paste = await server.fetch("/api/sessions/my-own-work/image", {
      method: "POST", headers: { "content-type": "image/png" }, body: "png",
    });
    expect(paste.status).toBe(404);
    expect(liveTmux(box)).toContain("my-own-work");
    expect(pane(box, "my-own-work").trim()).toBe("");
  });
});

describe("status shown for a session", () => {
  let box: Sandbox;
  let server: ServerProcess;

  beforeAll(async () => {
    box = await createSandbox();
    server = await box.start();
  });
  afterAll(() => box.destroy());

  test.each([
    ["claude", "idle", "Done.\n\n❯ "],
    ["claude", "working", "✻ Pondering… (12s · esc to interrupt)\n❯ "],
    ["claude", "waiting", "Do you want to run this command?\n❯ 1. Yes\n  2. No"],
    ["claude", "working", "Do you want to proceed? (answered)\n✻ Running… esc to interrupt\n❯ "],
    ["codex", "working", "• Working (3s • Esc to interrupt)\n› "],
    ["codex", "waiting", "Allow this command?\n› 1. Yes"],
    ["codex", "idle", "Finished the refactor.\n› "],
  ])("%s is %s", async (harness, status, screen) => {
    const project = `p-${Bun.hash(harness + screen).toString(16)}`;
    box.project(project, { ".screen": screen + "\n" });
    const { id } = (await create(server, project, "main", harness)).body;
    await until(() => pane(box, id).includes(screen.split("\n")[0]), "the screen to paint");
    // status is cached briefly, so poll until the listing has read this pane
    await until(
      async () => (await sessionsOn(server)).find(s => s.id === id)?.status === status,
      `status ${status}`,
    );
  });
});

describe("the attached terminal", () => {
  let box: Sandbox;
  let server: ServerProcess;
  let id: string;

  beforeAll(async () => {
    box = await createSandbox();
    box.project("lantern");
    server = await box.start();
    id = (await create(server, "lantern", "main")).body.id;
    await until(() => pane(box, id).includes("fake claude ready"), "the agent");
  });
  afterAll(() => box.destroy());

  const windowSize = () => box.tmux("display-message", "-p", "-t", `${id}:`, "#{window_width}x#{window_height}").out.trim();

  test("follows the browser's size, within limits", async () => {
    const client = await openSocket(server.port, `/ws/session/${id}`);
    client.send({ type: "resize", cols: 101, rows: 31 });
    await until(() => windowSize() === "101x31", "resize");
    client.send({ type: "resize", cols: 99_999, rows: 99_999 });
    await until(() => windowSize() === "500x200", "clamped resize");
    client.send({ type: "resize", cols: -1, rows: 0 });
    client.send({ type: "resize", cols: 120, rows: 40 });
    await until(() => windowSize() === "120x40", "recovery");
    client.close();
  });

  test("types what the user sends and nothing else", async () => {
    const client = await openSocket(server.port, `/ws/session/${id}`);
    await until(() => client.text().includes("fake claude ready"), "attach");
    client.send({ type: "ping" });
    client.send({ type: "something-new", data: "must-not-appear" });
    client.send("42");
    client.send("plain-keys\r");
    await until(() => pane(box, id).includes("plain-keys"), "raw input");
    const screen = pane(box, id);
    expect(screen).not.toContain("ping");
    expect(screen).not.toContain("must-not-appear");
    expect(screen).toContain("42");
    client.close();
  });

  test("Shift+Enter arrives as a pasted newline, not a submit", async () => {
    const client = await openSocket(server.port, `/ws/session/${id}`);
    await until(() => client.text().length > 0, "attach");
    client.send({ type: "newline" });
    await until(() => pane(box, id).includes("^[[200~"), "bracketed paste");
    client.close();
  });

  test("closing the tab detaches without ending the session", async () => {
    const client = await openSocket(server.port, `/ws/session/${id}`);
    await until(() => box.tmux("list-clients").out.trim() !== "", "a tmux client");
    client.close();
    await until(() => box.tmux("list-clients").out.trim() === "", "detach");
    expect(liveTmux(box)).toContain(id);
  });

  test("the socket closes when the session ends", async () => {
    box.project("orchard");
    const other = (await create(server, "orchard", "bye")).body.id;
    const client = await openSocket(server.port, `/ws/session/${other}`);
    await until(() => client.text().length > 0, "attach");
    await close(server, other);
    await until(() => client.closed()?.reason === "session ended", "the socket to close");
  });
});

describe("after a server restart or a reboot", () => {
  let box: Sandbox;
  let server: ServerProcess;

  beforeAll(async () => {
    box = await createSandbox();
    for (const name of ["lantern", "orchard", "foo.bar", "doomed"]) box.project(name);
    server = await box.start();
    await create(server, "lantern", "one");
    await create(server, "lantern", "two");
    await create(server, "orchard", "solo");
    await create(server, "orchard", "helper", "codex");
    await create(server, "doomed", "x");
    await until(() => launches(box, "claude").length + launches(box, "codex").length === 5, "launches");
  });
  afterAll(() => box.destroy());

  const restart = async () => {
    await server.stop();
    server = await box.start({ port: server.port });
  };
  const listed = async () => (await sessionsOn(server)).map(s => `${s.project}/${s.name}/${s.harness}`).sort();
  const everything = ["doomed/x/claude", "lantern/one/claude", "lantern/two/claude", "orchard/helper/codex", "orchard/solo/claude"];

  test("a crashed server comes back to the same, still-running sessions", async () => {
    await restart();
    expect(await listed()).toEqual(everything);
    expect(launches(box, "claude")).toHaveLength(4);
    const client = await openSocket(server.port, "/ws/session/cc-lantern--one");
    await until(() => client.text().includes("fake claude ready"), "reattach");
    client.close();
  });

  test("the restart button does the same, leaving agents running", async () => {
    const res = await server.send("POST", "/api/server/restart", {});
    expect(res.status).toBe(200);
    expect(await server.exited).toBe(0);
    server = await box.start({ port: server.port });
    expect(await listed()).toEqual(everything);
  });

  test("after tmux itself is gone, sessions are rebuilt and resume their conversations", async () => {
    rmSync(join(box.dev, "doomed"), { recursive: true });
    const before = box.calls().length;
    await server.stop();
    box.tmux("kill-server");
    server = await box.start({ port: server.port });

    // the project that no longer exists is dropped, not recreated elsewhere
    expect(await listed()).toEqual(everything.filter(s => !s.startsWith("doomed")));
    await until(() => box.calls().length - before === 4, "resumed agents");
    const resumed = box.calls().slice(before).map(c => `${c.cli} ${c.args} @${c.cwd.split("/").pop()}`).sort();
    expect(resumed).toEqual([
      // two claude conversations in one project: let the user pick which
      "claude --continue @orchard",
      "claude --resume @lantern",
      "claude --resume @lantern",
      "codex resume --last @orchard",
    ]);
  });

  test("a closed session stays closed", async () => {
    await close(server, "cc-lantern--two");
    await server.stop();
    box.tmux("kill-server");
    server = await box.start({ port: server.port });
    expect(await listed()).not.toContain("lantern/two/claude");
  });

  test("a registry entry that does not match its own id is not run", async () => {
    await server.stop();
    box.tmux("kill-server");
    const entry = (id: string, project: string) => ({ id, project, name: "n", harness: "claude", created: 1 });
    box.write(".config/harnessdeck/sessions.json", JSON.stringify([
      entry("my-own-work", "lantern"),
      entry("cc-orchard--n", "lantern"),
      entry("cc-..--n", ".."),
      // ids minted before lossy names were hashed are still honoured
      entry("cc-foo-bar--n", "foo.bar"),
      { id: "cc-lantern--n" },
      "junk",
    ]));
    server = await box.start({ port: server.port });
    expect(liveTmux(box)).toEqual(["cc-foo-bar--n"]);
    expect((await sessionsOn(server))[0]).toMatchObject({ project: "foo.bar", name: "n" });
  });

  test("a corrupt registry is not fatal", async () => {
    await server.stop();
    box.tmux("kill-server");
    box.write(".config/harnessdeck/sessions.json", '[{"id": "cc-');
    server = await box.start({ port: server.port });
    expect(await listed()).toEqual([]);
    expect(existsSync(join(box.home, ".config/harnessdeck/sessions.json"))).toBe(true);
  });
});
