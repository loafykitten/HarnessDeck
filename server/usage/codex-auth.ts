import { join } from "node:path";
import { CODEX_HOME } from "../paths";

// env override exists so tests can exercise the mode toggle on a copy
const CONFIG_TOML = process.env.HD_CODEX_CONFIG ?? join(CODEX_HOME, "config.toml");

/** "api" = a top-level `model_provider = …` line is active in config.toml
    (requests go to that provider on an API key); "oauth" = the line is
    commented out, so codex falls back to its ChatGPT login. Toggling is
    exactly commenting/uncommenting that one line — everything else in the
    file is left byte-identical. */
export type CodexMode = "api" | "oauth";
export interface CodexConfig {
  mode: CodexMode;
  providerName: string | null;
}

/** The lines that can hold a top-level key, live or commented out: those
    before the first [table] that do not continue a multi-line string or array. */
function topLevelLines(text: string): { start: number; line: string }[] {
  const lines: { start: number; line: string }[] = [];
  let quote = ""; // the delimiter of an open multi-line string
  let depth = 0;  // open brackets of a multi-line array or inline table
  let start = 0;
  for (const line of text.split("\n")) {
    if (!quote && depth === 0) {
      if (/^\s*\[/.test(line)) break;
      lines.push({ start, line });
    }
    for (const [token] of line.matchAll(/\\.|"""|\'\'\'|"(?:\\.|[^"\\])*"|'[^']*'|[#[\]{}]|./g)) {
      if (quote) {
        if (token === quote) quote = "";
      } else if (token === '"""' || token === "'''") quote = token;
      else if (token === "#") break;
      else if (token === "[" || token === "{") depth++;
      else if (token === "]" || token === "}") depth--;
    }
    start += line.length + 1;
  }
  return lines;
}

const ACTIVE = /^[ \t]*model_provider[ \t]*=/;
const COMMENTED = /^[ \t]*#[ \t]*model_provider[ \t]*=/;
/** Added when other commented-out providers exist, so switching back restores
    the one that was in use rather than whichever comes first. */
const WAS_ACTIVE = " # harnessdeck: was active";

function providerLines(text: string) {
  const lines = topLevelLines(text);
  const commented = lines.filter(l => COMMENTED.test(l.line));
  return {
    active: lines.find(l => ACTIVE.test(l.line)),
    commented,
    restorable: commented.find(l => l.line.includes(WAS_ACTIVE)) ?? commented[0],
  };
}

export async function getCodexConfig(): Promise<CodexConfig> {
  const text = await Bun.file(CONFIG_TOML).text().catch(() => "");
  const { active, restorable } = providerLines(text);
  const mode = active ? "api" : "oauth";
  const id = (active ?? restorable)?.line.match(/=[ \t]*["']([^"']+)["']/)?.[1];
  if (!id) return { mode, providerName: null };
  let inSection = false;
  for (const line of text.split("\n")) {
    const header = line.match(/^\s*\[(.+?)\]\s*$/);
    if (header) {
      inSection = header[1] === `model_providers.${id}` || header[1] === `model_providers."${id}"`;
      continue;
    }
    if (!inSection) continue;
    const name = line.match(/^[ \t]*name[ \t]*=[ \t]*"([^"]+)"/);
    if (name) return { mode, providerName: name[1] };
  }
  return { mode, providerName: id };
}

export async function getCodexMode(): Promise<CodexMode> {
  return (await getCodexConfig()).mode;
}

export async function setCodexMode(mode: CodexMode):
  Promise<{ mode: CodexMode; configText: string } | { error: string }> {
  const text = await Bun.file(CONFIG_TOML).text().catch(() => null);
  if (text === null) return { error: `cannot read ${CONFIG_TOML}` };
  const { active, commented, restorable } = providerLines(text);
  if ((mode === "api") === !!active) return { mode, configText: text }; // already
  const target = mode === "oauth" ? active! : restorable;
  if (!target) return { error: "no commented model_provider line in config.toml to re-enable" };
  const line = mode === "oauth"
    ? target.line.replace(/^([ \t]*)/, "$1# ").replace(/\r?$/, end => (commented.length ? WAS_ACTIVE : "") + end)
    : target.line.replace(WAS_ACTIVE, "").replace(/^([ \t]*)#[ \t]*/, "$1");
  const configText = text.slice(0, target.start) + line + text.slice(target.start + target.line.length);
  await Bun.write(CONFIG_TOML, configText);
  return { mode, configText };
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
