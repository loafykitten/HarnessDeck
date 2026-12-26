/** After a restart, chat history is rebuilt from Claude Code's transcripts and
    Codex's rollout files. Each test writes one and reads back what a browser
    would be sent. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createSandbox, freePort, type Sandbox, type ServerProcess } from "../support/sandbox";
import { openSocket } from "../support/ws";
import { upgrade } from "../support/http";
import type { ChatInit } from "../../shared/chat";

let box: Sandbox;
let server: ServerProcess;

const jsonl = (entries: unknown[]) => entries.map(e => typeof e === "string" ? e : JSON.stringify(e)).join("\n") + "\n";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64");

beforeAll(async () => {
  box = await createSandbox();
  const dir = box.project("lantern");

  box.write(join(box.home, ".claude/projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), "claude-thread.jsonl"), jsonl([
    { type: "user", message: { content: "<system-reminder>injected</system-reminder>" } },
    { type: "user", isMeta: true, message: { content: "meta noise" } },
    { type: "user", message: { content: "fix the parser" } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "assistant", message: {
      content: [
        { type: "thinking", thinking: "look first" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    } },
    { type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "file body" }], is_error: false },
    ] } },
    { type: "assistant", message: {
      content: [{ type: "text", text: "done" }],
      usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 3, cache_read_input_tokens: 4000 },
    } },
    { type: "user", message: { content: [
      { type: "text", text: "see this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
    ] } },
    '{"type":"assistant","message":{"content":[{"type":"text","text":"torn',
  ]));

  box.write(".codex/sessions/2026/05/01/rollout-2026-05-01T00-00-00-codex-thread.jsonl", jsonl([
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "injected context" }] } },
    { type: "event_msg", payload: { type: "user_message", message: "run the tests" } },
    { type: "event_msg", payload: { type: "agent_reasoning", text: "thinking about it" } },
    { type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"bun test"}' } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Process exited with code 1\nboom" } },
    { type: "response_item", payload: { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** patch" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c2", output: "Success" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "one failed" }] } },
  ]));

  const port = await freePort();
  const stored = (id: string, harness: string, sdkSessionId: string) => ({
    id, project: "lantern", name: id, harness, sdkSessionId, model: "default", effort: "medium",
    permissionMode: "default", worktree: null, created: 1, lastActivity: 1, seq: 0,
  });
  box.write(`.config/harnessdeck/chat-sessions-${port}.json`, JSON.stringify([
    stored("chat-claude", "claude", "claude-thread"),
    stored("chat-codex", "codex", "codex-thread"),
    stored("chat-lost", "codex", "no-such-thread"),
    stored("not-a-chat-id", "claude", "claude-thread"),
  ]));
  server = await box.start({ port });
});
afterAll(() => box.destroy());

async function init(id: string): Promise<ChatInit> {
  const client = await openSocket(server.port, `/ws/chat/${id}`);
  const message = await client.event(e => e.type === "init");
  client.close();
  return message;
}
const summary = ({ backlog }: ChatInit) => backlog.map((event: any) => {
  if (event.type === "block") return `${event.role}: ${event.content}`;
  if (event.type === "delta") return `${event.kind}: ${event.text}`;
  return `${event.phase} ${event.name}${event.isError ? " (error)" : ""}`;
});

test("rebuilds a Claude conversation, leaving out injected and subagent records", async () => {
  const message = await init("chat-claude");
  expect(summary(message)).toEqual([
    "user: fix the parser",
    "thinking: look first",
    "start Read",
    "end Read",
    "assistant: done",
    "user: see this",
  ]);
  expect(message.backlog.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(message.backlog[3]).toMatchObject({ result: "file body" });
  // the latest request's usage, cache included, not a running total
  expect(message.session.totalTokens).toBe(4123);
});

test("restores attached images so the feed can show them again", async () => {
  const last = (await init("chat-claude")).backlog.at(-1) as { images?: string[] };
  const served = await server.fetch(`/api/chat/pastes/${last.images![0]}`);
  expect(Buffer.from(await served.arrayBuffer()).toString("base64")).toBe(PNG);
});

test("rebuilds a Codex conversation from its rollout", async () => {
  const message = await init("chat-codex");
  expect(summary(message)).toEqual([
    "user: run the tests",
    "thinking: thinking about it",
    "start Bash",
    "end Bash (error)",
    "start ApplyPatch",
    "end ApplyPatch",
    "assistant: one failed",
  ]);
  expect(message.backlog[2]).toMatchObject({ input: { command: "bun test" } });
});

test("a missing transcript gives an empty feed, and foreign ids are not loaded", async () => {
  expect((await init("chat-lost")).backlog).toEqual([]);
  expect((await upgrade(server.port, "/ws/chat/not-a-chat-id")).status).toBe(404);
});
