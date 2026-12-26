/** Turns ccusage's daily entries into the month shown on a card. Pure: the
    window is passed in. Entries that share a date are added together. */
import { localYmd } from "./dates";

export interface MonthUsage {
  month: string;
  since: string | null; // billing-cycle start when renewalDay is configured
  totalTokens: number;
  costUSD: number; // API-equivalent, Claude models only
  models: { model: string; tokens: number; costUSD: number }[];
  days: { date: string; tokens: number; costUSD: number }[]; // zero-filled, window start → today
}

/** The entries dated from `start` to `now`: totals, models and days all count
    these and nothing else. */
const inWindow = (entries: any[], date: (entry: any) => string, start: Date, now: Date) =>
  entries.filter(e => date(e) >= localYmd(start) && date(e) <= localYmd(now));

/** Every date from `start` to `now`, with what `total` says was used on it,
    zero-filled so the chart shows quiet days too. */
function daySeries(
  entries: any[],
  date: (entry: any) => string,
  total: (sameDay: any[]) => { tokens: number; costUSD: number },
  start: Date,
  now: Date,
): MonthUsage["days"] {
  const byDay = Map.groupBy(entries, date);
  const days: MonthUsage["days"] = [];
  for (let d = new Date(start); d.getTime() <= now.getTime(); d.setDate(d.getDate() + 1)) {
    days.push({ date: localYmd(d), ...total(byDay.get(localYmd(d)) ?? []) });
  }
  return days;
}

const sum = <T>(items: T[], of: (item: T) => number) => items.reduce((a, item) => a + of(item), 0);

/** Claude-model tokens and cost, per model. */
function claudeModels(entries: any[]): MonthUsage["models"] {
  const byModel = new Map<string, { tokens: number; costUSD: number }>();
  for (const entry of entries) {
    for (const m of entry.modelBreakdowns ?? []) {
      if (!String(m.modelName).startsWith("claude")) continue;
      const cur = byModel.get(m.modelName) ?? { tokens: 0, costUSD: 0 };
      cur.tokens += (m.inputTokens ?? 0) + (m.outputTokens ?? 0) +
                    (m.cacheCreationTokens ?? 0) + (m.cacheReadTokens ?? 0);
      cur.costUSD += m.cost ?? 0;
      byModel.set(m.modelName, cur);
    }
  }
  return [...byModel.entries()].map(([model, v]) => ({ model, ...v }));
}

/** `ccusage claude daily`; `billingCycle` when `start` is a renewal date. */
export function claudeMonth(all: any[], start: Date, now: Date, billingCycle: boolean): MonthUsage {
  const date = (entry: any) => String(entry.period);
  const entries = inWindow(all, date, start, now);
  const models = claudeModels(entries);
  return {
    month: now.toISOString().slice(0, 7),
    since: billingCycle ? start.toISOString() : null,
    totalTokens: sum(models, m => m.tokens),
    costUSD: sum(models, m => m.costUSD),
    models,
    days: daySeries(entries, date, sameDay => {
      const used = claudeModels(sameDay);
      return { tokens: sum(used, m => m.tokens), costUSD: sum(used, m => m.costUSD) };
    }, start, now),
  };
}

/** `ccusage codex daily`. */
export function codexMonth(all: any[], start: Date, now: Date): MonthUsage {
  const date = (entry: any) => String(entry.date);
  const entries = inWindow(all, date, start, now);
  const byModel = new Map<string, { tokens: number; costUSD: number }>();
  // ccusage codex emits a `models` object today; tolerate the claude-style
  // `modelBreakdowns` array too, since ccusage is fetched unpinned via bunx
  for (const e of entries) {
    const perModel: { model: string; tokens: number }[] = e.models
      ? Object.entries<any>(e.models).map(([model, m]) => ({ model, tokens: m.totalTokens ?? 0 }))
      : (e.modelBreakdowns ?? []).map((m: any) => ({
          model: String(m.modelName ?? "unknown"),
          tokens: (m.inputTokens ?? 0) + (m.outputTokens ?? 0) +
                  (m.cacheCreationTokens ?? 0) + (m.cacheReadTokens ?? 0),
        }));
    for (const { model, tokens } of perModel) {
      const cur = byModel.get(model) ?? { tokens: 0, costUSD: 0 };
      cur.tokens += tokens;
      byModel.set(model, cur);
    }
  }
  const days = daySeries(entries, date, sameDay => ({
    tokens: sum(sameDay, e => e.totalTokens ?? 0),
    costUSD: sum(sameDay, e => e.costUSD ?? e.totalCost ?? 0),
  }), start, now);
  return {
    month: now.toISOString().slice(0, 7),
    since: null,
    totalTokens: sum(days, x => x.tokens),
    costUSD: sum(days, x => x.costUSD),
    models: [...byModel.entries()].map(([model, v]) => ({ model, ...v })),
    days,
  };
}
