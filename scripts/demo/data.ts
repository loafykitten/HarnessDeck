/** Everything demo mode shows. All of it is invented: the person, the place, the
    projects, the conversations and the numbers. */
import { utimesSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox, ServerProcess } from "../../test/support/sandbox";
import { reply } from "../../test/support/internet";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
/** Demo mode lives in a made-up timezone where it is always mid-afternoon,
    which also keeps the real one out of the screenshots. */
const OFFSET_HOURS = 14 - new Date().getUTCHours();
// POSIX "Etc" zones are named with the sign reversed
export const DEMO_TZ = `Etc/GMT${OFFSET_HOURS > 0 ? "-" : "+"}${Math.abs(OFFSET_HOURS)}`;
const ymd = (date: Date) => new Date(date.getTime() + OFFSET_HOURS * HOUR).toISOString().slice(0, 10);
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const PROJECTS: { name: string; idle: number; files: Record<string, string>; branch?: string; dirty?: string[] }[] = [
  {
    name: "lantern",
    idle: 2 * 60_000,
    branch: "feature/night-mode",
    dirty: ["src/theme.ts", "src/toggle.svelte"],
    files: {
      "package.json": json({ name: "lantern", dependencies: { svelte: "^5" }, devDependencies: { vite: "^6", typescript: "^5" } }),
      "bun.lock": "",
      "tsconfig.json": "{}\n",
      "README.md": "# lantern\n\nA small reading-list app.\n",
      "src/main.ts": "import App from './App.svelte';\n",
      "src/App.svelte": "<h1>lantern</h1>\n",
      "src/theme.ts": "export const themes = ['day'];\n",
      "src/toggle.svelte": "<button>theme</button>\n",
      "src/lib/store.ts": "export const books = [];\n",
      "tests/store.test.ts": "",
    },
  },
  { name: "orchard", idle: 25 * 60_000, files: { "go.mod": "module orchard\n", "main.go": "package main\n" } },
  { name: "tidepool", idle: 5 * HOUR, files: { "Package.swift": "// swift\n", "Sources/Tide.swift": "" } },
  { name: "paper-kite", idle: 2 * DAY, files: { "pyproject.toml": "[project]\nname = 'paper-kite'\n", "kite.py": "" } },
  { name: "moth-signal", idle: 6 * DAY, files: { "Cargo.toml": "[package]\nname = 'moth-signal'\n", "src/main.rs": "" } },
  { name: "birdbath", idle: 19 * DAY, files: { Dockerfile: "FROM scratch\n", "main.tf": "" } },
];

const SESSIONS = [
  { project: "lantern", name: "night mode", harness: "claude" },
  { project: "lantern", name: "flaky test", harness: "codex" },
  { project: "orchard", name: "csv importer", harness: "claude" },
];

const c = (code: number, text: string) => `\x1b[38;5;${code}m${text}\x1b[0m`;
const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;

const SCREENS: Record<string, string> = {
  "claude-lantern": [
    c(213, "✻ Claude Code") + dim("  demo session"),
    dim("  ~/Developer/lantern"),
    "",
    c(111, "> add a night theme and remember the choice"),
    "",
    "⏺ I'll look at how themes are wired up first.",
    "",
    c(114, "⏺ Read") + "(src/theme.ts)",
    dim("  ⎿  Read 24 lines"),
    c(114, "⏺ Read") + "(src/toggle.svelte)",
    dim("  ⎿  Read 41 lines"),
    "",
    "⏺ There's one theme list and the toggle never saves it. I'll add",
    "  the night palette, then persist the choice in localStorage.",
    "",
    c(114, "⏺ Update") + "(src/theme.ts)",
    dim("  ⎿  Updated with 9 additions and 1 removal"),
    "       1   " + c(203, "- export const themes = ['day'];"),
    "       1   " + c(114, "+ export const themes = ['day', 'night'] as const;"),
    "       2   " + c(114, "+ export type Theme = (typeof themes)[number];"),
    "       3   " + c(114, "+"),
    "       4   " + c(114, "+ export function saveTheme(theme: Theme) {"),
    "       5   " + c(114, "+   localStorage.setItem('lantern-theme', theme);"),
    "       6   " + c(114, "+ }"),
    "",
    c(114, "⏺ Bash") + "(bun test)",
    dim("  ⎿  18 pass, 0 fail"),
    "",
    c(215, "✻ Wiring up the toggle… (42s · ↓ 3.1k tokens · esc to interrupt)"),
    "",
    dim("─".repeat(72)),
    "❯ ",
  ].join("\n"),
  "codex-lantern": "• Working (12s • Esc to interrupt)\n› ",
  "claude-orchard": "Do you want to make this edit to import.go?\n❯ 1. Yes\n  2. No\n",
};

function renewalDay(): number {
  return Math.min(28, Number(ymd(ago(18 * DAY)).slice(8)));
}

function claudeDays() {
  const shape = [31, 44, 12, 5, 52, 61, 48, 39, 8, 14, 57, 72, 66, 41, 23, 9, 63, 80, 55, 47, 34, 18, 69, 74, 58, 36, 11, 49, 67, 53, 38];
  return Array.from({ length: 35 }, (_, i) => {
    const output = shape[i % shape.length] * 9_000;
    return { period: ymd(ago((34 - i) * DAY)), modelBreakdowns: [
      { modelName: "claude-demo-large", inputTokens: output * 2, outputTokens: output,
        cacheCreationTokens: output, cacheReadTokens: output * 6, cost: output / 9_000 * 0.071 },
    ] };
  });
}

export function seed(box: Sandbox): void {
  for (const project of PROJECTS) {
    const dir = box.project(project.name, project.files, { git: true });
    if (project.branch) box.git(dir, "checkout", "-q", "-b", project.branch);
    for (const file of project.dirty ?? []) box.write(join(dir, file), "// in progress\n");
    const transcript = box.write(join(box.home, ".claude/projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), "demo.jsonl"), "{}\n");
    utimesSync(transcript, ago(project.idle), ago(project.idle));
  }
  for (const [name, screen] of Object.entries(SCREENS)) box.write(`.fake/screens/${name}`, screen);

  box.write(".config/harnessdeck/config.json",
    json({ displayName: "Robin", zip: "00000", greetingEnabled: true, renewalDay: renewalDay(), pet: "biblical" }));

  // Claude: sign-in, usage windows, plan and totals
  box.write(".claude/.credentials.json",
    json({ claudeAiOauth: { accessToken: "demo-token", expiresAt: Date.now() + 30 * DAY } }));
  box.route("https://api.anthropic.com/api/oauth/usage", reply({
    five_hour: { utilization: 34, resets_at: new Date(Date.now() + 2.4 * HOUR).toISOString() },
    seven_day: { utilization: 52, resets_at: new Date(Date.now() + 3 * DAY).toISOString() },
    limits: [{ kind: "weekly_scoped", percent: 41, scope: { model: { display_name: "Demo model" } } }],
  }));
  box.route("https://api.anthropic.com/api/oauth/profile",
    reply({ account: { has_claude_pro: true, display_name: "Robin" } }));
  box.write(".fake/ccusage-claude-daily.json", json({ daily: claudeDays() }));

  // Codex: ChatGPT sign-in, rate limit snapshot and totals
  box.write(".codex/config.toml",
    '# model_provider = "demo-gateway"\n\n[model_providers.demo-gateway]\nname = "Demo Gateway"\n');
  const claims = { "https://api.openai.com/auth": {
    chatgpt_plan_type: "plus", chatgpt_subscription_active_until: new Date(Date.now() + 9 * DAY).toISOString(),
  } };
  box.write(".codex/auth.json",
    json({ tokens: { id_token: `demo.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.demo` } }));
  const day = ymd(new Date()).replaceAll("-", "/");
  const rollout = `${day}/rollout-demo`;
  const window = (used_percent: number, window_minutes: number, inMs: number) =>
    ({ used_percent, window_minutes, resets_at: Math.round((Date.now() + inMs) / 1000) });
  box.write(`.codex/sessions/${rollout}.jsonl`, JSON.stringify({ timestamp: ago(6 * 60_000).toISOString(),
    type: "event_msg", payload: { type: "token_count",
      rate_limits: { primary: window(22, 300, 3 * HOUR), secondary: window(47, 10080, 4 * DAY) } } }) + "\n");
  const month = Number(ymd(new Date()).slice(8));
  box.write(".fake/ccusage-codex-session.json", json({ sessions: [
    { sessionId: rollout, totalTokens: 6_400_000, costUSD: 9.6, lastActivity: new Date().toISOString() },
  ] }));
  box.write(".fake/ccusage-codex-daily.json", json({ daily: Array.from({ length: month }, (_, i) => ({
    date: ymd(ago((month - 1 - i) * DAY)),
    totalTokens: [4, 9, 2, 7, 12, 5, 1][i % 7] * 40_000,
    costUSD: [4, 9, 2, 7, 12, 5, 1][i % 7] * 0.06,
  })) }));

  // weather and the greeting line
  box.route("https://api.zippopotam.us/us/00000",
    reply({ places: [{ latitude: "0", longitude: "0", "place name": "Exampleville" }] }));
  box.route("https://api.open-meteo.com/", reply({ current: { temperature_2m: 68, weather_code: 1 } }));
  box.write(".fake/whimsy", "your lanterns are lit and the tests are humming ✦\n");

  // the skills and config screens
  for (const [name, description] of [
    ["release-notes", "Drafts release notes from the commits since the last tag"],
    ["tidy-imports", "Sorts and prunes imports across a project"],
  ]) {
    box.write(`.claude/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps go here.\n`);
  }
  box.write(".codex/skills/tidy-imports/SKILL.md", box.read(".claude/skills/tidy-imports/SKILL.md")!);
  box.write(".claude/settings.json", json({ model: "default", includeCoAuthoredBy: false }));
  box.write(".claude/CLAUDE.md", "# Preferences\n\n- Keep changes small.\n- Run the tests before saying done.\n");
}

/** Start the sessions and warm the cached data, so the first page load is full. */
export async function populate(server: ServerProcess): Promise<void> {
  for (const session of SESSIONS) {
    const { status, body } = await server.send("POST", "/api/sessions", session);
    if (status !== 201) throw new Error(`demo session: ${JSON.stringify(body)}`);
  }
  await server.json("/api/usage");
  await server.json("/api/updates");
  // the greeting line is written in the background on the first request
  for (let i = 0; i < 100; i++) {
    const { whimsy } = await server.json<{ whimsy: string }>("/api/greeting");
    if (whimsy.startsWith("your lanterns")) return;
    await Bun.sleep(50);
  }
}
