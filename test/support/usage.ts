/** Usage is cached for a minute, so each scenario gets its own server. */
import { createSandbox, type Sandbox, type ServerProcess } from "./sandbox";
import type { Limits, MonthUsage } from "../../server/usage/claude";
import type { CodexConfig, CodexPlan } from "../../server/usage/codex-auth";
import type { CodexLimits, CodexSpend } from "../../server/usage/codex-usage";

export interface Usage {
  limits: Limits | null;
  month: MonthUsage | null;
  codex: CodexConfig & {
    limits: CodexLimits | null;
    month: MonthUsage | null;
    spend: CodexSpend | null;
    plan: CodexPlan | null;
  };
  errors: string[];
}

export async function withBox(
  setup: (box: Sandbox) => void,
  check: (server: ServerProcess, box: Sandbox) => Promise<void>,
): Promise<void> {
  const box = await createSandbox();
  try {
    setup(box);
    await check(await box.start(), box);
  } finally {
    await box.destroy();
  }
}

export const usage = (server: ServerProcess) => server.json<Usage>("/api/usage");

/** YYYY-MM-DD for a day of the current month (the sandbox runs in UTC). */
export function thisMonth(day: number): string {
  return `${new Date().toISOString().slice(0, 7)}-${String(day).padStart(2, "0")}`;
}
