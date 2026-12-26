/** "Renews on …" is the monthly anniversary of the subscription start. Imported
    directly so the clock can be set. */
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getProfile } from "../../server/usage/claude";

const blocked = globalThis.fetch;
let createdAt = "";

beforeAll(() => {
  // the runner's throwaway HOME
  mkdirSync(join(homedir(), ".claude"), { recursive: true });
  writeFileSync(join(homedir(), ".claude/.credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: 9e15 } }));
  globalThis.fetch = (async () => Response.json({
    account: { has_claude_pro: true },
    organization: { subscription_created_at: createdAt },
  })) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = blocked;
  setSystemTime();
});

// the profile is cached for an hour, so each case runs later than the last
test.each([
  ["mid-month, later this month", "2026-01-20T09:00:00Z", "2030-03-05T00:00:00Z", "2030-03-20T09:00:00.000Z"],
  ["already passed this month", "2026-01-20T09:00:00Z", "2030-03-25T00:00:00Z", "2030-04-20T09:00:00.000Z"],
  ["the 31st in a 30-day month", "2026-01-31T09:00:00Z", "2030-04-15T00:00:00Z", "2030-04-30T09:00:00.000Z"],
  ["rolling from the 31st into February", "2026-01-31T09:00:00Z", "2031-01-31T12:00:00Z", "2031-02-28T09:00:00.000Z"],
  ["the 29th in a leap February", "2026-01-29T09:00:00Z", "2032-02-01T00:00:00Z", "2032-02-29T09:00:00.000Z"],
  ["over the year end", "2026-01-15T09:00:00Z", "2033-12-20T00:00:00Z", "2034-01-15T09:00:00.000Z"],
])("%s", async (_, created, now, renews) => {
  createdAt = created;
  setSystemTime(new Date(now));
  const profile = await getProfile();
  expect(profile.planLabel).toBe("Claude Pro");
  expect(profile.renewsAt).toBe(renews);
});
