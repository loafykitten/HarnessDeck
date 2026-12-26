/** ccusage's daily entries turned into the month on a card, on fixed dates. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { describe, expect, test } from "bun:test";
import { claudeMonth, codexMonth } from "../../server/usage/month";

const day = (year: number, month: number, date: number) => new Date(year, month - 1, date);
const model = (modelName: string, inputTokens: number, outputTokens: number, cache: number, cost: number) =>
  ({ modelName, inputTokens, outputTokens, cacheCreationTokens: cache, cacheReadTokens: cache * 10, cost });

describe("Claude", () => {
  const entries = [
    { period: "2030-03-01", modelBreakdowns: [
      model("claude-opus", 100, 20, 3, 1.25),
      model("gpt-something", 1_000_000, 1, 1, 500),
    ] },
    { period: "2030-03-03", modelBreakdowns: [model("claude-opus", 1, 1, 0, 0.5)] },
    { period: "2030-03-03", modelBreakdowns: [model("claude-sonnet", 10, 0, 0, 0.25)] },
  ];

  test("counts every kind of token, for Claude models only", () => {
    const month = claudeMonth(entries, day(2030, 3, 1), day(2030, 3, 4), false);
    const first = 100 + 20 + 3 + 30;
    expect(month).toMatchObject({ month: "2030-03", since: null, totalTokens: first + 12, costUSD: 2 });
    expect(month.models).toEqual([
      { model: "claude-opus", tokens: first + 2, costUSD: 1.75 },
      { model: "claude-sonnet", tokens: 10, costUSD: 0.25 },
    ]);
    // quiet days are zeros, and two entries for one date add up
    expect(month.days).toEqual([
      { date: "2030-03-01", tokens: first, costUSD: 1.25 },
      { date: "2030-03-02", tokens: 0, costUSD: 0 },
      { date: "2030-03-03", tokens: 12, costUSD: 0.75 },
      { date: "2030-03-04", tokens: 0, costUSD: 0 },
    ]);
  });

  test("on the first of the month there is one day", () => {
    const month = claudeMonth(entries.slice(0, 1), day(2031, 1, 1), new Date(2031, 0, 1, 23), false);
    expect(month.days.map(d => d.date)).toEqual(["2031-01-01"]);
    // last year's entry is on no day shown, so it is in no total either
    expect(month).toMatchObject({ totalTokens: 0, costUSD: 0, models: [] });
  });

  test("a billing cycle runs across the year end", () => {
    const month = claudeMonth([], day(2030, 12, 30), day(2031, 1, 2), true);
    expect(month.since).toBe(day(2030, 12, 30).toISOString());
    expect(month.days.map(d => d.date)).toEqual(["2030-12-30", "2030-12-31", "2031-01-01", "2031-01-02"]);
  });
});

describe("Codex", () => {
  test("totals days and models from either ccusage output shape", () => {
    const month = codexMonth([
      { date: "2030-02-28", totalTokens: 5_000_000, costUSD: 100 }, // before the window
      { date: "2030-03-01", totalTokens: 150, costUSD: 0.5, models: { "gpt-a": { totalTokens: 150 } } },
      { date: "2030-03-03", totalTokens: 10, totalCost: 0.1, modelBreakdowns: [
        { modelName: "gpt-a", inputTokens: 4, outputTokens: 3, cacheCreationTokens: 2, cacheReadTokens: 1 },
      ] },
      { date: "2030-03-04", totalTokens: 9, costUSD: 9, models: { "gpt-b": { totalTokens: 9 } } }, // after it
      { date: "2030-03-03", totalTokens: 5, costUSD: 0.2, models: { "gpt-b": { totalTokens: 5 } } },
    ], day(2030, 3, 1), day(2030, 3, 3));
    expect(month.days.map(d => [d.date, d.tokens])).toEqual([["2030-03-01", 150], ["2030-03-02", 0], ["2030-03-03", 15]]);
    expect(month.days[2].costUSD).toBeCloseTo(0.3);
    expect(month.totalTokens).toBe(165);
    expect(month.costUSD).toBeCloseTo(0.8);
    expect(month.models).toEqual([
      { model: "gpt-a", tokens: 160, costUSD: 0 },
      { model: "gpt-b", tokens: 5, costUSD: 0 },
    ]);
  });
});
