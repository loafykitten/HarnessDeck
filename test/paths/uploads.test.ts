/** Pasted images: where they land, what is accepted, what can be read back. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, symlinkSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { keepAlive } from "../support/http";

let box: Sandbox;
let server: ServerProcess;
let session: string;
let chat: string;
let pastes: string;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3]);
const MB = 1024 * 1024;

beforeAll(async () => {
  box = await createSandbox();
  pastes = join(box.home, "Library/Caches/HarnessDeck/pastes");
  box.project("demo");
  server = await box.start();
  session = (await server.send("POST", "/api/sessions", { project: "demo", name: "main" })).body.id;
  chat = (await server.send("POST", "/api/chat/sessions", { project: "demo", name: "chat" })).body.id;
});
afterAll(() => box.destroy());

async function upload(path: string, body: Uint8Array | string, type: string, headers: Record<string, string> = {}) {
  const res = await server.fetch(path, {
    method: "POST", headers: { "content-type": type, ...headers }, body: body as BodyInit,
  });
  return { status: res.status, body: await res.json() as { path?: string; error?: string } };
}
const toTerminal = (body: Uint8Array | string, type = "image/png", id = session) =>
  upload(`/api/sessions/${id}/image`, body, type);
const toChat = (body: Uint8Array | string, type = "image/png", id = chat) =>
  upload(`/api/chat/sessions/${id}/image`, body, type);
const pane = () => box.tmux("capture-pane", "-p", "-J", "-t", `${session}:`).out;

describe("into a terminal", () => {
  test("saves the bytes under a name the server chose and types the path", async () => {
    const { status, body } = await toTerminal(PNG, "image/jpeg", session);
    expect(status).toBe(200);
    expect(dirname(body.path!)).toBe(pastes);
    expect(body.path).toMatch(/\/paste-\d+\.jpg$/);
    expect(new Uint8Array(await Bun.file(body.path!).arrayBuffer())).toEqual(PNG);
    await until(() => pane().includes(`'${body.path}'`), "the path to be typed");
  });

  test("the content type never picks the extension outside the image types", async () => {
    const { body } = await toTerminal("#!/bin/sh", "application/x-sh");
    expect(body.path).toEndWith(".png");
  });

  test("refuses empty and oversized uploads", async () => {
    const before = readdirSync(pastes).length;
    expect((await toTerminal("")).status).toBe(400);
    expect((await toTerminal(new Uint8Array(32 * MB + 1))).status).toBe(413);
    expect(readdirSync(pastes)).toHaveLength(before);
  });

  test("refuses a session that does not exist", async () => {
    expect((await toTerminal(PNG, "image/png", "cc-nope--x")).status).toBe(404);
  });

  test("clears out yesterday's pastes", async () => {
    const old = box.write(join(pastes, "paste-1.png"), "old");
    const keep = box.write(join(pastes, "not-a-paste.png"), "keep");
    const yesterday = new Date(Date.now() - 25 * 3600_000);
    utimesSync(old, yesterday, yesterday);
    utimesSync(keep, yesterday, yesterday);
    await toTerminal(PNG);
    await until(() => !existsSync(old), "pruning");
    expect(existsSync(keep)).toBe(true);
  });
});

describe("into a chat", () => {
  const read = (name: string) => server.fetch(`/api/chat/pastes/${name}`);

  test("saves under an unguessable name and serves it back", async () => {
    const { status, body } = await toChat(PNG, "image/webp");
    expect(status).toBe(200);
    expect(body.path).toMatch(/\/pastes\/chat\/paste-\d+-[0-9a-f-]{36}\.webp$/);
    const served = await read(body.path!.split("/").pop()!);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG);
    expect(served.headers.get("cache-control")).toContain("private");
  });

  test.each(["image/svg+xml", "text/html", "application/octet-stream", ""])("refuses %p", async type => {
    expect((await toChat(PNG, type)).status).toBe(415);
  });

  test("refuses more than 5 MB", async () => {
    expect((await toChat(new Uint8Array(5 * MB + 1))).status).toBe(413);
  });

  test("a refused upload is read to the end before it is answered", async () => {
    // the browser reuses its connection, and Bun wedges one whose request body
    // was left unread. Answering early is what leaves it unread, and unlike the
    // hang itself, which only shows some of the time, it can be seen every time
    const tooBig = new Uint8Array(6 * MB);
    const connection = keepAlive(server.port);
    try {
      for (const [path, type, status] of [
        [`/api/chat/sessions/${chat}/image`, "image/png", 413],
        [`/api/chat/sessions/${chat}/image`, "text/plain", 415],
        ["/api/sessions/cc-nope--x/image", "image/png", 404],
      ] as const) {
        expect({ path, type, ...await connection.upload(path, type, tooBig) })
          .toEqual({ path, type, answeredEarly: false, status });
        expect(await connection.get("/api/harnesses")).toBe(200);
      }
    } finally {
      connection.close();
    }
  });

  test("serves nothing that is not a chat paste", async () => {
    // terminal paste names are just a timestamp, so they must stay unreachable
    const terminal = (await toTerminal(PNG)).body.path!;
    const secret = box.write("secret.png", "SECRET");
    const chatDir = join(pastes, "chat");
    await toChat(PNG);
    symlinkSync(secret, join(chatDir, "paste-link.png"));
    symlinkSync(terminal, join(chatDir, "paste-terminal.png"));
    box.write(join(chatDir, "other.png"), "not-a-paste");
    box.write(join(chatDir, "paste-doc.html"), "<script>");

    const names = [
      terminal.split("/").pop()!,
      `..%2F${terminal.split("/").pop()}`,
      "..%2F..%2F..%2F..%2Fsecret.png",
      encodeURIComponent(secret),
      "paste-link.png",
      "paste-terminal.png",
      "other.png",
      "paste-doc.html",
      "paste-missing.png",
    ];
    for (const name of names) {
      expect({ name, status: (await read(name)).status }).toEqual({ name, status: 404 });
    }
  });
});
