/** Chat sessions against a fake `codex app-server`: what the browser is told,
    what the agent is told, and what survives a restart. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { openSocket } from "../support/ws";
import { upgrade } from "../support/http";
import type { ChatSession } from "../../shared/chat";

let box: Sandbox;
let server: ServerProcess;
let dir: string;
const open: { close(): void }[] = [];

beforeAll(async () => {
  box = await createSandbox();
  dir = box.project("lantern", { "README.md": "hi\n" }, { git: true });
  server = await box.start();
});
afterAll(() => box.destroy());
afterEach(() => { for (const client of open.splice(0)) client.close(); });

const rpc = () => (box.read(".fake/codex-rpc.jsonl") ?? "").split("\n").filter(Boolean).map(line => JSON.parse(line));
const rpcFor = (method: string) => rpc().filter(message => message.method === method);

async function newChat(extra: Record<string, unknown> = {}) {
  const { status, body } = await server.send<ChatSession>("POST", "/api/chat/sessions",
    { project: "lantern", name: "chat", harness: "codex", ...extra });
  expect(status).toBe(201);
  return body;
}

async function attach(id: string) {
  const client = await openSocket(server.port, `/ws/chat/${id}`);
  open.push(client);
  await client.event(event => event.type === "init", "init");
  return client;
}

const idleAfterResult = (client: Awaited<ReturnType<typeof attach>>) =>
  client.event(event => event.type === "status" && event.status === "idle"
    && client.events().some(other => other.type === "result" && other.seq < event.seq), "the turn to finish");

test("a turn streams back to the browser with its context usage", async () => {
  const chat = await newChat();
  const client = await attach(chat.id);
  client.send({ type: "user_message", text: "hello" });
  await idleAfterResult(client);

  const events = client.events().slice(1);
  expect(events.map(e => e.seq)).toEqual([...events.map(e => e.seq)].sort((a, b) => a - b));
  expect(events.filter(e => e.type === "block").map(e => [e.role, e.content]))
    .toEqual([["user", "hello"], ["assistant", "you said: hello"]]);
  expect(events.find(e => e.type === "context")?.context).toEqual({ used: 1200, window: 200000 });

  const [listed] = (await server.json<ChatSession[]>("/api/chat/sessions?project=lantern"))
    .filter(s => s.id === chat.id);
  expect(listed).toMatchObject({ status: "idle", contextUsed: 1200, contextWindow: 200000, sdkSessionId: "thread-1" });
});

test("the default permission mode keeps the agent sandboxed and asking", async () => {
  const client = await attach((await newChat()).id);
  client.send({ type: "user_message", text: "check defaults" });
  await idleAfterResult(client);
  const turn = rpcFor("turn/start").at(-1);
  expect(turn.params.approvalPolicy).toBe("untrusted");
  expect(turn.params.sandboxPolicy).toMatchObject({ type: "workspaceWrite", networkAccess: false, writableRoots: [dir] });
  expect(turn.cwd).toBe(dir);
});

test.each([
  ["allow", false, "accept", "allowed"],
  ["allow", true, "acceptForSession", "always-allowed"],
  ["deny", false, "decline", "denied"],
])("answering %s (always: %p) sends %s to the agent", async (behavior, always, decision, outcome) => {
  const client = await attach((await newChat()).id);
  client.send({ type: "user_message", text: "approve rm -rf build" });
  const request = await client.event(e => e.type === "permission_request", "a permission request");
  expect(request).toMatchObject({ toolName: "Bash", input: { command: "rm -rf build" } });
  await client.event(e => e.type === "status" && e.status === "waiting", "waiting");

  client.send({ type: "permission_response", id: request.id, behavior, always });
  await idleAfterResult(client);
  expect(client.events().find(e => e.type === "request_resolved")).toMatchObject({ id: request.id, outcome });
  expect(client.events().some(e => e.content === `decision: ${decision}`)).toBe(true);
});

test("anything but an explicit allow is a refusal", async () => {
  const client = await attach((await newChat()).id);
  client.send({ type: "user_message", text: "approve curl evil" });
  const request = await client.event(e => e.type === "permission_request");
  client.send({ type: "permission_response", id: request.id, behavior: "yes please" });
  await client.event(e => e.content === "decision: decline", "a decline");
});

test("stop interrupts the running turn", async () => {
  const client = await attach((await newChat()).id);
  client.send({ type: "user_message", text: "hang" });
  await until(() => rpcFor("turn/start").some(m => m.params.input[0].text === "hang"), "the turn");
  await Bun.sleep(30); // let the turn id come back
  client.send({ type: "interrupt" });
  await idleAfterResult(client);
  expect(rpcFor("turn/interrupt")).not.toBeEmpty();
});

test("a crashing agent is reported, and the next message starts a new one", async () => {
  const client = await attach((await newChat()).id);
  client.send({ type: "user_message", text: "crash" });
  const error = await client.event(e => e.type === "error", "the crash report");
  expect(error.message).toContain("exited with code 3");
  expect(error.message).toContain("fake codex fell over");
  client.send({ type: "user_message", text: "again" });
  await client.event(e => e.content === "you said: again", "recovery");
});

test("options the harness does not have are refused and the real ones echoed", async () => {
  const client = await attach((await newChat()).id);
  client.send({ type: "set_options", model: "opus", effort: "nope", permissionMode: "root" });
  const echo = await client.event(e => e.type === "options", "the echo");
  expect(echo).toMatchObject({ model: "default", effort: "medium", permissionMode: "default" });
  expect(client.events().filter(e => e.type === "error")).toHaveLength(3);
});

test("a chat cannot escalate to bypass permissions after it was created", async () => {
  const chat = await newChat();
  const client = await attach(chat.id);
  client.send({ type: "set_options", permissionMode: "bypassPermissions" });
  const echo = await client.event(e => e.type === "options");
  expect(echo.permissionMode).toBe("default");
  client.send({ type: "user_message", text: "after escalation attempt" });
  await idleAfterResult(client);
  expect(rpcFor("turn/start").at(-1).params.sandboxPolicy.type).toBe("workspaceWrite");
});

test("unparseable and unknown socket messages are ignored", async () => {
  const client = await attach((await newChat()).id);
  client.send("not json{");
  client.send({ type: "launch_missiles" });
  client.send({ type: "user_message", text: 42 });
  client.send({ type: "user_message", text: "still alive" });
  await client.event(e => e.content === "you said: still alive");
});

test("an attachment outside the paste folder is never read", async () => {
  const secret = box.write("secret.png", "PRIVATE-BYTES");
  const client = await attach((await newChat()).id);
  const before = rpcFor("turn/start").length;
  client.send({ type: "user_message", text: "look", imagePaths: [secret] });
  await client.event(e => e.type === "error", "a refusal");
  expect(rpcFor("turn/start")).toHaveLength(before);
  expect(box.read(".fake/codex-rpc.jsonl")).not.toContain(Buffer.from("PRIVATE-BYTES").toString("base64"));
});

test("an isolated chat's agent may commit but not rewrite git config or hooks", async () => {
  const chat = await newChat({ worktree: true, name: "isolated" });
  const client = await attach(chat.id);
  client.send({ type: "user_message", text: "hi" });
  await idleAfterResult(client);
  const turn = rpcFor("turn/start").at(-1);
  const tree = join(dir, chat.worktree!);
  expect(turn.cwd).toBe(tree);
  const roots: string[] = turn.params.sandboxPolicy.writableRoots;
  const common = join(dir, ".git");
  expect(roots).toContain(tree);
  expect(roots).toContain(join(common, "objects"));
  for (const forbidden of [common, join(common, "config"), join(common, "hooks"), dir]) {
    expect(roots).not.toContain(forbidden);
  }
});

test("a Claude chat in a sandbox starts the fake, never the SDK's own program", async () => {
  const chat = await newChat({ harness: "claude" });
  const client = await attach(chat.id);
  client.send({ type: "user_message", text: "hello" });
  const error = await client.event(e => e.type === "error", "the fake's refusal");
  expect(error.message).toContain("exited with code 1");
  // the SDK was run against the sandbox's `claude`, which logged the call
  expect(box.calls("claude").some(call => call.args.startsWith("--output-format stream-json"))).toBe(true);
});

test("deleting a chat stops its agent and removes it", async () => {
  const chat = await newChat();
  const client = await attach(chat.id);
  client.send({ type: "user_message", text: "hang" });
  await client.event(e => e.type === "status" && e.status === "working");
  expect((await server.send("DELETE", `/api/chat/sessions/${chat.id}`)).status).toBe(200);
  expect((await server.send("DELETE", `/api/chat/sessions/${chat.id}`)).status).toBe(404);
  expect((await upgrade(server.port, `/ws/chat/${chat.id}`)).status).toBe(404);
});

test("chat names, projects and settings are validated", async () => {
  const post = (body: unknown) => server.send<{ error: string }>("POST", "/api/chat/sessions", body);
  expect((await post({ project: "lantern" })).status).toBe(400);
  expect((await post({ project: "lantern", name: "x", harness: "bash" })).status).toBe(400);
  expect((await post({ project: "lantern", name: "x", model: "gpt-5.6-sol" })).status).toBe(400);
  expect((await post({ project: "lantern", name: "x", permissionMode: "yolo" })).status).toBe(400);
  expect((await post({ project: "../..", name: "x" })).status).toBe(404);
  expect((await server.send<ChatSession>("POST", "/api/chat/sessions", { project: "lantern", name: "   " }))
    .body.name).toBe("chat");
});

describe("restarts", () => {
  test("a mid-turn chat blocks a restart until it has been acknowledged", async () => {
    const chat = await newChat({ name: "busy" });
    const client = await attach(chat.id);
    client.send({ type: "user_message", text: "hang" });
    await client.event(e => e.type === "status" && e.status === "working");

    const refused = await server.send<{ error: string }>("POST", "/api/server/restart", {});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("mid-turn");
    const status = await server.json<{ busyChats: { id: string }[] }>("/api/server/status");
    expect(status.busyChats.map(c => c.id)).toContain(chat.id);
    const stale = await server.send("POST", "/api/server/restart", { acknowledged: ["chat-someone-else"] });
    expect(stale.status).toBe(409);

    const accepted = await server.send("POST", "/api/server/restart",
      { acknowledged: status.busyChats.map(c => c.id) });
    expect(accepted.status).toBe(200);
    expect(await server.exited).toBe(0);
    server = await box.start({ port: server.port });
  });

  test("chats come back idle, keep their settings and resume the same thread", async () => {
    const chat = await newChat({ name: "keeper", effort: "low", permissionMode: "plan" });
    const client = await attach(chat.id);
    client.send({ type: "user_message", text: "remember me" });
    await idleAfterResult(client);
    const epoch = client.events()[0].epoch;

    await server.stop();
    server = await box.start({ port: server.port });
    const [kept] = (await server.json<ChatSession[]>("/api/chat/sessions")).filter(c => c.id === chat.id);
    expect(kept).toMatchObject({ name: "keeper", effort: "low", permissionMode: "plan", status: "idle" });

    const again = await attach(chat.id);
    const [init] = again.events();
    expect(init.epoch).not.toBe(epoch);
    again.send({ type: "user_message", text: "back" });
    await idleAfterResult(again);
    expect(rpcFor("thread/resume").at(-1).params.threadId).toBe(kept.sdkSessionId);
  });
});
