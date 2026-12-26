/** Reads and switches the `model_provider` in Codex's config.toml, which
    decides whether Codex bills an API key or uses the ChatGPT login.

    A TOML parser is the judge of every edit: nothing is returned unless the new
    text parses to exactly the old config with that one key removed or added.
    When no single line passes that test, the switch is refused. */
import { parse } from "smol-toml";

export type CodexMode = "api" | "oauth";

type Table = Record<string, unknown>;

/** Codex's own provider. Naming it is the same as naming none: how Codex is
    logged in decides who pays. */
const BUILT_IN = "openai";
const COMMENT = /^[ \t]*#/;
/** Added when other commented-out providers exist, so switching back restores
    the one that was in use. Only ever on one line at a time. */
const MARKER = " # harnessdeck: was active";
const MARKERS = /(?: # harnessdeck: was active)+(?=[ \t]*\r?$)/;

const addMarker = (line: string) => line.replace(/\r?$/, end => MARKER + end);
const stripMarker = (line: string) => line.replace(MARKERS, "");
const commentOut = (line: string) => line.replace(/^[ \t]*/, indent => `${indent}# `);
const uncomment = (line: string) => line.replace(/^([ \t]*)#[ \t]*/, "$1");

const read = (text: string): Table => parse(text, { integersAsBigInt: "asNeeded" });

const tryRead = (lines: string[]): Table | null => {
  try {
    return read(lines.join("\n"));
  } catch {
    return null;
  }
};

const isTable = (value: unknown): value is Table => typeof value === "object" && value !== null;
const own = (table: unknown, key: string): unknown =>
  isTable(table) && Object.hasOwn(table, key) ? table[key] : undefined;

/** The provider a line sets, when it is a whole setting by itself. A line that
    merely opens a longer value is never one to comment or uncomment. */
const setting = (line: string): unknown => own(tryRead([line.replace(/\r$/, "")]), "model_provider");

/** `config` with the top-level provider set to `id`, or absent. */
function withProvider(config: Table, id: string | undefined): Table {
  const next = { ...config };
  if (id === undefined) delete next.model_provider;
  else next.model_provider = id;
  return next;
}

const same = (a: Table | null, b: Table) => a !== null && Bun.deepEquals(a, b, true);

/** What Codex will actually use: the active profile's provider wins over the
    top-level one. `id` is undefined for the built-in one, `builtIn` says the
    file names it outright. */
function effective(config: Table): { id: string | undefined; profile: string | null; builtIn: boolean } {
  const profile = own(config, "profile");
  const override = typeof profile === "string"
    ? own(own(own(config, "profiles"), profile), "model_provider")
    : undefined;
  const id = override ?? own(config, "model_provider");
  if (id !== undefined && typeof id !== "string") throw new Error("model_provider in config.toml is not a string");
  const builtIn = id === BUILT_IN;
  return { id: builtIn ? undefined : id, profile: override === undefined ? null : profile as string, builtIn };
}

/** With no provider of its own to use, Codex is on its login, which this
    setting keeps to an API key. */
const apiKeyOnly = (config: Table) => own(config, "forced_login_method") === "api";
const API_KEY_ONLY = 'forced_login_method = "api" in config.toml keeps Codex on an API key';

/** A provider that takes Codex's own login rather than a key: the file does not
    say who pays for it, so this app neither labels it nor switches it. */
const usesLogin = (config: Table, id: string) =>
  own(own(own(config, "model_providers"), id), "requires_openai_auth") === true;
const unclear = (id: string) => `provider "${id}" in config.toml uses Codex's login, so the file doesn't say who pays`;

function providerName(config: Table, id: string): string {
  const name = own(own(own(config, "model_providers"), id), "name");
  return typeof name === "string" && name ? name : id;
}

/** Whether a line starts to set the provider, whatever becomes of its value. */
const namesProvider = (line: string) =>
  own(tryRead([`${line.split("=", 1)[0]}= 0`]), "model_provider") !== undefined;

interface Commented {
  index: number;
  /** Null when the line is not a whole setting by itself: its value may go on
      in the comments below, so there is no telling what it names. */
  id: string | null;
  marked: boolean;
}

/** Commented-out lines that set the top-level provider, or start to. `config`
    must have no top-level provider. */
function commentedProviders(lines: string[], config: Table): Commented[] {
  return lines.flatMap((line, index) => {
    if (!COMMENT.test(line)) return [];
    const restored = uncomment(stripMarker(line));
    if (!restored.includes("=") || !namesProvider(restored)) return [];
    // not inside a table or a longer value: a setting put here is a top-level one
    if (!same(tryRead(lines.with(index, 'model_provider = "x"')), withProvider(config, "x"))) return [];
    const id = setting(restored);
    const whole = typeof id === "string" && same(tryRead(lines.with(index, restored)), withProvider(config, id));
    return [{ index, id: whole ? id : null, marked: MARKERS.test(line) }];
  });
}

/** The line that switching to the API key would restore. Picking between
    different providers would be picking who gets billed, so it doesn't. */
function restorable(found: Commented[], config: Table): { index: number; id: string } | { error: string } {
  const marked = found.filter(line => line.marked);
  const pool = marked.length ? marked : found;
  if (pool.length === 0) return { error: "no commented model_provider line in config.toml to re-enable" };
  if (new Set(pool.map(line => line.id)).size > 1) {
    const where = pool.map(line => line.index + 1).join(", ");
    return { error: `several providers are commented out in config.toml (lines ${where}); uncomment the one you want by hand` };
  }
  const [{ index, id }] = pool;
  if (id === null) {
    return { error: `can't read the provider commented out on line ${index + 1} of config.toml; uncomment it by hand` };
  }
  if (id === BUILT_IN) {
    return { error: `the provider commented out in config.toml is Codex's own "${BUILT_IN}"; change it by hand` };
  }
  if (usesLogin(config, id)) return { error: `${unclear(id)}; change it by hand` };
  return { index, id };
}

function load(text: string): { bom: string; lines: string[]; config: Table } {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = text.slice(bom.length);
  try {
    return { bom, lines: body.split("\n"), config: read(body) };
  } catch (error) {
    // the first line of the parser's message, without its excerpt of the file
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`config.toml is not valid TOML (${reason})`);
  }
}

/** The mode Codex is in, and the provider it names. In "oauth" mode that is the
    provider switching back would restore, when there is no doubt about it.
    Throws when the file cannot be understood. */
export function inspectCodexConfig(text: string): { mode: CodexMode; providerName: string | null } {
  const { lines, config } = load(text);
  const { id, builtIn } = effective(config);
  if (id !== undefined && usesLogin(config, id)) throw new Error(unclear(id));
  if (id !== undefined) return { mode: "api", providerName: providerName(config, id) };
  if (apiKeyOnly(config)) throw new Error(API_KEY_ONLY);
  if (builtIn) return { mode: "oauth", providerName: null };
  const target = restorable(commentedProviders(lines, config), config);
  return { mode: "oauth", providerName: "error" in target ? null : providerName(config, target.id) };
}

/** The text of config.toml switched to `mode`: one line commented or
    uncommented (plus this app's own marker comments), everything else as it was. */
export function switchCodexMode(text: string, mode: CodexMode): { text: string } | { error: string } {
  const { bom, lines, config } = load(text);
  const { id, profile, builtIn } = effective(config);
  if (mode === "oauth" && apiKeyOnly(config)) return { error: `${API_KEY_ONLY}; change it by hand` };
  if (id !== undefined && usesLogin(config, id)) return { error: `${unclear(id)}; change it by hand` };
  if ((mode === "api") === (id !== undefined)) return { text }; // already
  if (builtIn) return { error: `config.toml sets model_provider to Codex's own "${BUILT_IN}"; change it by hand` };

  const next = [...lines];
  let expected: Table;
  if (mode === "oauth") {
    if (profile !== null) {
      return { error: `profile "${profile}" in config.toml sets its own model_provider; switch it by hand` };
    }
    expected = withProvider(config, undefined);
    const targets = lines.flatMap((line, index) =>
      setting(line) === id && same(tryRead(lines.with(index, commentOut(line))), expected)
        ? [index]
        : []);
    if (targets.length !== 1) {
      return { error: "can't comment out model_provider safely (is its value spread over several lines?); edit config.toml by hand" };
    }
    const [target] = targets;
    next[target] = commentOut(stripMarker(lines[target]));
    const others = commentedProviders(next, expected).filter(line => line.index !== target);
    for (const { index } of others) next[index] = stripMarker(next[index]);
    if (others.length) next[target] = addMarker(next[target]);
  } else {
    const found = commentedProviders(lines, config);
    const target = restorable(found, config);
    if ("error" in target) return target;
    expected = withProvider(config, target.id);
    for (const { index } of found) next[index] = stripMarker(next[index]);
    next[target.index] = uncomment(next[target.index]);
  }

  // the whole edit, checked once more as Codex will read it
  if (!same(tryRead(next), expected)) {
    return { error: "editing config.toml would change more than model_provider; edit it by hand" };
  }
  return { text: bom + next.join("\n") };
}
