/** The browser side of a chat: turning the server's event stream into the feed,
    across reconnects and restarts. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChatEvent, ChatSession } from "../../shared/chat";

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 1;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) { FakeSocket.last = this; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const globals = globalThis as Record<string, unknown>;
const before = { WebSocket: globals.WebSocket, location: globals.location, document: globals.document };
let getChatStore: typeof import("../../web/src/stores/chat.svelte").getChatStore;
let store: ReturnType<typeof getChatStore>;
let counter = 0;

beforeAll(async () => {
  Object.assign(globals, {
    WebSocket: FakeSocket,
    location: { protocol: "https:", host: "deck.invalid" },
    document: { hidden: false },
  });
  ({ getChatStore } = await import("../../web/src/stores/chat.svelte"));
});
afterAll(() => Object.assign(globals, before));

const session = (): ChatSession => ({
  id: `chat-${++counter}`, project: "p", name: "n", harness: "claude", model: "default", effort: "high",
  permissionMode: "default", canBypassPermissions: false, worktree: null, sdkSessionId: null,
  status: "idle", costUsd: 0, totalTokens: 0, created: 0, lastActivity: 0,
});

beforeEach(() => {
  store = getChatStore(session());
  store.setActive(true);
  FakeSocket.last.onopen?.();
});
// otherwise a reconnect or suspend timer outlives the fake globals
afterEach(() => store.dispose());

const init = (backlog: ChatEvent[] = [], seq = backlog.at(-1)?.seq ?? 0, epoch = "boot-1") =>
  FakeSocket.last.receive({ type: "init", epoch, seq, backlog, session: { ...store.session } });
const texts = () => store.feed.map(item => "text" in item ? item.text : item.type);
const block = (seq: number, content: string, role: "user" | "assistant" = "assistant"): ChatEvent =>
  ({ seq, type: "block", role, content });
const delta = (seq: number, text: string, kind: "text" | "thinking" = "text", parentToolUseId?: string): ChatEvent =>
  ({ seq, type: "delta", kind, text, parentToolUseId });
const feed = (...events: ChatEvent[]) => events.forEach(event => FakeSocket.last.receive(event));

test("uses a secure socket on a secure page", () => {
  expect(FakeSocket.last.url).toBe(`wss://deck.invalid/ws/chat/${store.sessionId}`);
});

test("streamed text grows one message, and the final block replaces it", () => {
  init();
  feed(delta(1, "Hel"), delta(2, "lo"));
  expect(texts()).toEqual(["Hello"]);
  feed(block(3, "Hello there."));
  expect(texts()).toEqual(["Hello there."]);
  expect(store.feed[0]).toMatchObject({ streaming: false });
});

test("a subagent's stream does not interleave with the main one", () => {
  init();
  feed(delta(1, "main "), delta(2, "sub ", "text", "tool-1"), delta(3, "again"), delta(4, "agent", "text", "tool-1"));
  expect(texts()).toEqual(["main again", "sub agent"]);
});

test("events replayed after a reconnect are not doubled", () => {
  init([block(1, "one"), block(2, "two")]);
  init([block(1, "one"), block(2, "two"), block(3, "three")]);
  feed(block(3, "three"));
  expect(texts()).toEqual(["one", "two", "three"]);
});

test("after a server restart the rebuilt history replaces the feed", () => {
  init([block(1, "before"), block(2, "restart")]);
  init([block(1, "from transcript")], 1, "boot-2");
  expect(texts()).toEqual(["from transcript"]);
});

test("a tool call starts running and finishes in place", () => {
  init();
  feed({ seq: 1, type: "tool", phase: "start", id: "t", name: "Bash", input: { command: "ls" } });
  expect(store.feed[0]).toMatchObject({ running: true });
  feed({ seq: 2, type: "tool", phase: "end", id: "t", name: "Bash", result: "out", isError: true });
  expect(store.feed).toHaveLength(1);
  expect(store.feed[0]).toMatchObject({ running: false, result: "out", isError: true });
});

test("an approval is only marked answered when the server says so", () => {
  init();
  feed({ seq: 1, type: "permission_request", id: "r", toolName: "Bash", input: {} }, { seq: 2, type: "status", status: "waiting" });
  store.respondPermission("r", "allow");
  expect(FakeSocket.last.sent.at(-1)).toMatchObject({ type: "permission_response", id: "r", behavior: "allow" });
  expect(store.feed[0]).toMatchObject({ sending: true });
  expect((store.feed[0] as { resolved?: string }).resolved).toBeUndefined();

  // the socket drops before the answer is confirmed: the buttons come back
  FakeSocket.last.onclose?.();
  expect(store.feed[0]).toMatchObject({ sending: false });
});

test("an approval the agent stops waiting for is dismissed", () => {
  init();
  feed(
    { seq: 1, type: "permission_request", id: "r", toolName: "Bash", input: {} },
    { seq: 2, type: "status", status: "waiting" },
    { seq: 3, type: "status", status: "idle" },
  );
  expect(store.feed[0]).toMatchObject({ resolved: "dismissed" });
});

test("a rejected option snaps back to what the server kept", () => {
  init();
  store.setOptions({ model: "opus" });
  expect(store.session.model).toBe("opus");
  feed({ seq: 1, type: "options", model: "default", effort: "high", permissionMode: "default" });
  expect(store.session.model).toBe("default");
});

test("bypass mode cannot be switched on from a chat created without it", () => {
  init();
  store.setOptions({ permissionMode: "bypassPermissions" });
  expect(FakeSocket.last.sent).toEqual([]);
  expect(store.session.permissionMode).toBe("default");
});

test("nothing is sent while disconnected, so the draft is kept", () => {
  init();
  FakeSocket.last.readyState = 3;
  expect(store.send("hello")).toBe(false);
  expect(store.send("   ")).toBe(false);
  expect(FakeSocket.last.sent).toEqual([]);
});
