/** Codex has no usage API: limits come from its session rollout files, spend
    from ccusage, the plan from the login token. */
import { describe, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "../support/sandbox";
import { thisMonth, usage, withBox } from "../support/usage";

const snapshot = (primary: object | null, secondary: object | null = null, timestamp = "2026-05-01T00:00:00Z") =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count",
    rate_limits: { primary, secondary } } });
const window = (used: number, minutes: number) =>
  ({ used_percent: used, window_minutes: minutes, resets_at: 1_900_000_000 });

function rollout(box: Sandbox, day: string, id: string, lines: string[], mtime?: string): void {
  const path = box.write(join(box.home, ".codex/sessions", day, `rollout-${day.replaceAll("/", "-")}-${id}.jsonl`),
    lines.join("\n") + "\n");
  if (mtime) utimesSync(path, new Date(mtime), new Date(mtime));
}

const limitsFor = async (setup: (box: Sandbox) => void) => {
  let limits: unknown;
  await withBox(setup, async server => { limits = (await usage(server)).codex.limits; });
  return limits;
};

describe("rate limits", () => {
  test("windows are told apart by their length, not their position", async () => {
    expect(await limitsFor(box => rollout(box, "2026/05/01", "a", [snapshot(window(70, 10080), window(12, 300))])))
      .toEqual({
        fiveHour: { pct: 12, resetsAt: "2030-03-17T17:46:40.000Z" },
        weekly: { pct: 70, resetsAt: "2030-03-17T17:46:40.000Z" },
        asOf: "2026-05-01T00:00:00Z",
      });
  });

  test("the most recently written session wins, even if it started earlier", async () => {
    expect(await limitsFor(box => {
      rollout(box, "2026/04/01", "long-running", [snapshot(window(55, 300))], "2026-05-03T00:00:00Z");
      rollout(box, "2026/05/01", "newer", [snapshot(window(5, 300))], "2026-05-01T00:00:00Z");
    })).toMatchObject({ fiveHour: { pct: 55 }, weekly: { pct: null } });
  });

  test("takes the last readable snapshot and skips torn or empty ones", async () => {
    expect(await limitsFor(box => rollout(box, "2026/05/01", "a", [
      snapshot(window(1, 300)),
      snapshot(window(33, 300)),
      snapshot(null),
      '{"payload":{"rate_limits":{"primary":{"used_percent":99',
    ]))).toMatchObject({ fiveHour: { pct: 33 } });
  });

  test("finds a snapshot far from the end of a large session file", async () => {
    const filler = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(1024) } });
    expect(await limitsFor(box => rollout(box, "2026/05/01", "big",
      [snapshot(window(21, 300)), ...Array<string>(400).fill(filler)])))
      .toMatchObject({ fiveHour: { pct: 21 } });
  });

  test("no sessions means unknown", async () => {
    expect(await limitsFor(() => {})).toEqual({
      fiveHour: { pct: null, resetsAt: null }, weekly: { pct: null, resetsAt: null }, asOf: null,
    });
  });
});

describe("this month", () => {
  const sessions = (entries: [string, number, number, string?][]) => JSON.stringify({
    sessions: entries.map(([sessionId, totalTokens, costUSD, lastActivity]) =>
      ({ sessionId, totalTokens, costUSD, lastActivity: lastActivity ?? new Date().toISOString() })),
  });

  test("splits API-key spend from subscription usage", () =>
    withBox(box => {
      rollout(box, "2026/05/01", "sub", [snapshot(window(1, 300))]);
      rollout(box, "2026/05/01", "key", ['{"type":"event_msg"}']);
      box.write(".fake/ccusage-codex-session.json", sessions([
        ["2026/05/01/rollout-2026-05-01-sub", 1000, 2],
        ["2026/05/01/rollout-2026-05-01-key", 300, 0.75],
        ["2026/05/01/rollout-2026-05-01-gone", 7, 0.25],
        ["2026/05/01/rollout-2026-05-01-key", 999, 9, "2020-01-01T00:00:00Z"],
      ]));
    }, async server => {
      expect((await usage(server)).codex.spend)
        .toEqual({ oauth: { tokens: 1000, costUSD: 2 }, api: { tokens: 307, costUSD: 1 } });
    }));

  test("totals days and models from either ccusage output shape", () =>
    withBox(box => box.write(".fake/ccusage-codex-daily.json", JSON.stringify({ daily: [
      { date: "2000-01-01", totalTokens: 5_000_000, costUSD: 100 },
      { date: thisMonth(1), totalTokens: 150, costUSD: 0.5, models: { "gpt-a": { totalTokens: 150 } } },
      { date: thisMonth(new Date().getUTCDate()), totalTokens: 10, totalCost: 0.1, modelBreakdowns: [
        { modelName: "gpt-a", inputTokens: 4, outputTokens: 3, cacheCreationTokens: 2, cacheReadTokens: 1 },
      ] },
    ] })), async server => {
      const { month } = (await usage(server)).codex;
      // when today is the 1st, the two entries share a day and the later wins
      const sameDay = new Date().getUTCDate() === 1;
      expect(month!.totalTokens).toBe(sameDay ? 10 : 160);
      expect(month!.costUSD).toBeCloseTo(sameDay ? 0.1 : 0.6);
      expect(month!.models).toEqual([{ model: "gpt-a", tokens: 160, costUSD: 0 }]);
    }));
});

describe("plan", () => {
  const jwt = (claims: object) =>
    `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": claims })).toString("base64url")}.s`;
  const planFor = async (auth: string) => {
    let plan: unknown;
    await withBox(box => box.write(".codex/auth.json", auth), async server => {
      const body = await usage(server);
      plan = body.codex.plan;
      // the token itself never reaches the browser
      expect(JSON.stringify(body)).not.toContain("eyJ");
    });
    return plan;
  };

  test("reads the tier and renewal date from the ChatGPT login", async () => {
    expect(await planFor(JSON.stringify({ tokens: { id_token: jwt({
      chatgpt_plan_type: "plus", chatgpt_subscription_active_until: "2030-06-01T00:00:00Z",
    }) } }))).toEqual({ label: "ChatGPT Plus", renewsAt: "2030-06-01T00:00:00Z" });
  });

  test.each([
    ["an API-key login", '{"OPENAI_API_KEY":"sk-fake"}'],
    ["a damaged token", '{"tokens":{"id_token":"nonsense"}}'],
    ["a damaged file", "{"],
  ])("is absent for %s", async (_, auth) => {
    expect(await planFor(auth)).toBeNull();
  });
});
