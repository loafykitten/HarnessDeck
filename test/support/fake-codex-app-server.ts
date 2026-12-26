/** Speaks just enough of `codex app-server`'s JSON-RPC over stdio. What a turn
    does is chosen by the message text; everything received is logged. */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const log = join(process.env.HOME!, ".fake", "codex-rpc.jsonl");
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (method: string, params: unknown) => send({ method, params });

let turn = 0;
let finish: ((decision: unknown) => void) | null = null;

function complete(id: string, text: string): void {
  notify("item/agentMessage/delta", { delta: text.slice(0, 4) });
  notify("item/completed", { item: { type: "agentMessage", id: `msg-${id}`, text } });
  notify("thread/tokenUsage/updated", {
    tokenUsage: { last: { totalTokens: 1200 }, total: { totalTokens: 5000 }, modelContextWindow: 200000 },
  });
  notify("turn/completed", { turn: { id, status: "completed", durationMs: 5 } });
}

async function handle(message: any): Promise<void> {
  appendFileSync(log, JSON.stringify({ cwd: process.cwd(), ...message }) + "\n");
  const { id, method, params } = message;
  if (method === undefined) return finish?.(message.result); // answer to our approval request
  if (method === "initialize") return void send({ id, result: {} });
  if (method === "model/list") {
    return void send({ id, result: { data: [{
      model: "gpt-fake", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
    }] } });
  }
  if (method === "thread/start" || method === "thread/resume") {
    return void send({ id, result: { thread: { id: params.threadId ?? "thread-1" }, model: "gpt-fake" } });
  }
  if (method === "turn/interrupt") {
    send({ id, result: {} });
    return void notify("turn/completed", { turn: { id: params.turnId, status: "interrupted", durationMs: 1 } });
  }
  if (method !== "turn/start") return;
  const turnId = `turn-${++turn}`;
  const text: string = params.input.find((part: any) => part.type === "text")?.text ?? "";
  send({ id, result: { turn: { id: turnId } } });
  notify("turn/started", { turn: { id: turnId } });
  if (text === "crash") {
    process.stderr.write("fake codex fell over\n");
    process.exit(3);
  }
  if (text === "hang") return;
  if (text.startsWith("approve ")) {
    finish = result => complete(turnId, `decision: ${(result as { decision: string }).decision}`);
    return void send({ id: "approval-1", method: "item/commandExecution/requestApproval",
      params: { command: text.slice(8), cwd: process.cwd(), reason: null, commandActions: [] } });
  }
  complete(turnId, `you said: ${text}`);
}

let buffer = "";
for await (const chunk of process.stdin) {
  buffer += chunk;
  let newline: number;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) await handle(JSON.parse(line));
  }
}
