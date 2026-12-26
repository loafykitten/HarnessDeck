/** Claude's usage windows and token totals, from the OAuth endpoints and
    ccusage (both faked at the process/network boundary). */
import "../support/guard"; // first: refuses to run outside a sandbox
import { describe, expect, test } from "bun:test";
import type { Sandbox } from "../support/sandbox";
import { reply } from "../support/internet";
import { thisMonth, usage, withBox } from "../support/usage";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const later = () => Date.now() + 3600_000;

const creds = (token: string, expiresAt = later()) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } });

function signedIn(box: Sandbox) {
  box.write(".claude/.credentials.json", creds("file-token"));
  box.route(USAGE_URL, reply({
    five_hour: { utilization: 42.5, resets_at: "2030-01-01T05:00:00Z" },
    seven_day: { utilization: 17, resets_at: "2030-01-07T00:00:00Z" },
    limits: [
      { kind: "something_else", percent: 99 },
      { kind: "weekly_scoped", percent: 63, scope: { model: { display_name: "Opus" } } },
    ],
  }));
  box.route(PROFILE_URL, reply({
    account: { has_claude_max: true },
    organization: { rate_limit_tier: "default_claude_max_20x" },
  }));
}

const sent = (box: Sandbox, url = USAGE_URL) => box.requests().filter(r => r.url === url);

test("maps the 5-hour, weekly and per-model windows and the plan", () =>
  withBox(signedIn, async (server, box) => {
    const { limits, errors } = await usage(server);
    expect(limits).toMatchObject({
      fiveHour: { pct: 42.5, resetsAt: "2030-01-01T05:00:00Z" },
      weekly: { pct: 17, resetsAt: "2030-01-07T00:00:00Z" },
      weeklyModel: { pct: 63, model: "Opus" },
      plan: { label: "Claude Max 20×" },
    });
    expect(errors).toEqual([]);
    expect(sent(box)[0].headers.authorization).toBe("Bearer file-token");
    // polled by every open tab: the answer is cached
    await usage(server);
    expect(sent(box)).toHaveLength(1);
  }));

test("a window the API does not report is unknown, not zero", () =>
  withBox(box => {
    signedIn(box);
    box.route(USAGE_URL, reply({ five_hour: {} }));
  }, async server => {
    const { limits } = await usage(server);
    expect(limits).toMatchObject({
      fiveHour: { pct: null, resetsAt: null }, weekly: { pct: null }, weeklyModel: null,
    });
  }));

test("the configured renewal day wins over the API's subscription date", () =>
  withBox(box => {
    signedIn(box);
    box.route(PROFILE_URL, reply({
      account: { has_claude_max: true },
      organization: { subscription_created_at: "2026-01-03T12:00:00Z" },
    }));
    box.write(".config/harnessdeck/config.json", JSON.stringify({ renewalDay: 15 }));
  }, async server => {
    const renews = new Date((await usage(server)).limits!.plan.renewsAt!);
    expect(renews.getUTCDate()).toBe(15);
    expect(renews.getTime()).toBeGreaterThan(Date.now());
    expect(renews.getTime() - Date.now()).toBeLessThanOrEqual(31 * 86400_000);
  }));

test("without a configured day, renews on the subscription's day of the month", () =>
  withBox(box => {
    signedIn(box);
    box.route(PROFILE_URL, reply({
      account: { has_claude_pro: true },
      organization: { subscription_created_at: "2026-01-03T12:00:00Z" },
    }));
  }, async server => {
    const renews = new Date((await usage(server)).limits!.plan.renewsAt!);
    expect([renews.getUTCDate(), renews.getUTCHours()]).toEqual([3, 12]);
    expect(renews.getTime()).toBeGreaterThan(Date.now());
  }));

test.if(process.platform === "darwin")("uses whichever token store has the later expiry", () =>
  withBox(box => {
    signedIn(box);
    box.write(".claude/.credentials.json", creds("older-file-token", later()));
    box.write(".fake/keychain.json", creds("newer-keychain-token", later() + 3600_000));
  }, async (server, box) => {
    await usage(server);
    expect(sent(box)[0].headers.authorization).toBe("Bearer newer-keychain-token");
  }));

test("an expired sign-in is reported without sending the dead token", () =>
  withBox(box => box.write(".claude/.credentials.json", creds("dead", Date.now() - 1000)), async (server, box) => {
    const { limits, errors } = await usage(server);
    expect(limits).toMatchObject({ authExpired: true, stale: true, fiveHour: { pct: null } });
    expect(errors).toContain("limits: Claude sign-in expired — run `claude` to reauthenticate");
    expect(box.requests().filter(r => r.url.startsWith("https://api.anthropic.com/"))).toEqual([]);
  }));

test("a rejected token is retried once, then reported as signed out", () =>
  withBox(box => {
    signedIn(box);
    box.route(USAGE_URL, reply({}, 401));
  }, async (server, box) => {
    expect((await usage(server)).limits?.authExpired).toBe(true);
    expect(sent(box)).toHaveLength(2);
  }));

test("when rate limited, serves the last good numbers and stops asking", () =>
  withBox(box => {
    signedIn(box);
    box.route(USAGE_URL, reply({}, 429, { "retry-after": "120" }));
    box.write(".config/harnessdeck/usage-cache.json", JSON.stringify({ limits: {
      fiveHour: { pct: 8, resetsAt: null }, weekly: { pct: 9, resetsAt: null }, weeklyModel: null,
      plan: { label: "Claude Pro", renewsAt: null }, fetchedAt: "2026-01-01T00:00:00Z",
    } }));
  }, async (server, box) => {
    const first = await usage(server);
    expect(first.limits).toMatchObject({ stale: true, staleReason: "HTTP 429", fiveHour: { pct: 8 } });
    const second = await usage(server);
    expect(second.limits?.staleReason).toStartWith("rate-limited until");
    expect(second.errors[0]).toContain("serving cached data from 2026-01-01");
    expect(sent(box)).toHaveLength(1);
  }));

describe("monthly totals", () => {
  const model = (modelName: string, inputTokens: number, outputTokens: number, cache: number, cost: number) =>
    ({ modelName, inputTokens, outputTokens, cacheCreationTokens: cache, cacheReadTokens: cache * 10, cost });

  // the arithmetic is checked on fixed dates in month-totals.test.ts; this is
  // the wiring, with entries only on today so it holds on any day of the month
  test("asks ccusage for this month and serves the sums", () =>
    withBox(box => box.write(".fake/ccusage-claude-daily.json", JSON.stringify({ daily: [
      { period: thisMonth(new Date().getUTCDate()), modelBreakdowns: [
        model("claude-opus", 100, 20, 3, 1.25), model("gpt-something", 1_000_000, 1, 1, 500),
      ] },
    ] })), async (server, box) => {
      const { month } = await usage(server);
      const today = new Date().getUTCDate();
      expect(month).toMatchObject({ totalTokens: 153, costUSD: 1.25, since: null });
      expect(month!.days.map(d => d.date)).toEqual(Array.from({ length: today }, (_, i) => thisMonth(i + 1)));
      expect(month!.days.at(-1)).toMatchObject({ tokens: 153, costUSD: 1.25 });
      expect(box.calls("bunx").map(c => c.args))
        .toContain(`ccusage claude daily --since ${thisMonth(1).replaceAll("-", "")} --json`);
    }));

  test("a billing cycle starts at the last renewal day", () =>
    withBox(box => box.write(".config/harnessdeck/config.json", JSON.stringify({ renewalDay: 31 })),
      async server => {
        const { month } = await usage(server);
        const since = new Date(month!.since!);
        const lastOfMonth = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + 1, 0)).getUTCDate();
        expect(since.getUTCDate()).toBe(lastOfMonth);
        expect(since.getTime()).toBeLessThanOrEqual(Date.now());
        expect(month!.days[0].date).toBe(month!.since!.slice(0, 10));
      }));

  test("a broken ccusage hides only the totals", () =>
    withBox(box => {
      signedIn(box);
      box.write(".fake/ccusage-claude-daily.json", "Error: registry unreachable");
    }, async server => {
      const { month, limits, errors } = await usage(server);
      expect(month).toBeNull();
      expect(limits?.fiveHour.pct).toBe(42.5);
      expect(errors.join()).toContain("month:");
    }));
});
