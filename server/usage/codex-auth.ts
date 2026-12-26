import { join } from "node:path";
import { CODEX_HOME } from "../paths";
import { inspectCodexConfig, switchCodexMode, type CodexMode } from "./codex-toml";

// env override exists so tests can exercise the mode toggle on a copy
const CONFIG_TOML = process.env.HD_CODEX_CONFIG ?? join(CODEX_HOME, "config.toml");

export type { CodexMode } from "./codex-toml";
export interface CodexConfig {
  mode: CodexMode;
  providerName: string | null;
}

/** Null when there is no file. Strict UTF-8 and a kept byte-order mark, so
    writing the text back cannot alter bytes this app didn't mean to. */
async function readConfig(): Promise<string | null> {
  let bytes: ArrayBuffer;
  try {
    bytes = await Bun.file(CONFIG_TOML).arrayBuffer();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("config.toml is not valid UTF-8");
  }
}

/** Throws when the file is there but cannot be understood: a guess could name
    the wrong account as the one being billed. */
export async function getCodexConfig(): Promise<CodexConfig> {
  const text = await readConfig();
  return text === null ? { mode: "oauth", providerName: null } : inspectCodexConfig(text);
}

export async function setCodexMode(mode: CodexMode):
  Promise<{ mode: CodexMode; configText: string } | { error: string }> {
  try {
    const text = await readConfig();
    if (text === null) return { error: `cannot read ${CONFIG_TOML}` };
    const result = switchCodexMode(text, mode);
    if ("error" in result) return result;
    if (result.text !== text) {
      // Codex and the settings editor write this file too
      if (await readConfig() !== text) return { error: "config.toml just changed; try again" };
      await Bun.write(CONFIG_TOML, result.text);
    }
    return { mode, configText: result.text };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface CodexPlan {
  label: string;          // "ChatGPT Plus"
  renewsAt: string | null; // subscription_active_until
}

/** The ChatGPT plan rides in the id_token JWT that `codex login` stores in
    ~/.codex/auth.json — there is no profile endpoint to ask. The claim names
    the plan tier and the current subscription window's end (≈ renewal date).
    Null when codex has never logged in with ChatGPT (API-key-only setups). */
export async function getCodexPlan(): Promise<CodexPlan | null> {
  try {
    const auth = await Bun.file(join(CODEX_HOME, "auth.json")).json();
    const idToken: string = auth?.tokens?.id_token;
    if (!idToken) return null;
    const payload = JSON.parse(
      Buffer.from(idToken.split(".")[1], "base64url").toString(),
    )["https://api.openai.com/auth"];
    const plan: string = payload?.chatgpt_plan_type;
    if (!plan) return null;
    return {
      label: `ChatGPT ${plan.charAt(0).toUpperCase()}${plan.slice(1)}`,
      renewsAt: payload.chatgpt_subscription_active_until ?? null,
    };
  } catch {
    return null;
  }
}
