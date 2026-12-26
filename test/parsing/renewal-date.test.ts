/** "Renews on …" is the monthly anniversary of the subscription start, or of
    the day set in the preferences. Pure functions, so "now" is just passed in. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { expect, test } from "bun:test";
import { nextRenewal, renewalFromDay } from "../../server/usage/dates";

// local times throughout: the month is zero-based
const at = (year: number, month: number, day: number, hour = 9) => new Date(year, month - 1, day, hour);

test.each([
  ["mid-month, later this month", at(2026, 1, 20), at(2030, 3, 5), at(2030, 3, 20)],
  ["already passed this month", at(2026, 1, 20), at(2030, 3, 25), at(2030, 4, 20)],
  ["on the day, an hour before", at(2026, 1, 20), at(2030, 3, 20, 8), at(2030, 3, 20)],
  ["on the day, to the minute", at(2026, 1, 20), at(2030, 3, 20), at(2030, 4, 20)],
  ["the 31st in a 30-day month", at(2026, 1, 31), at(2030, 4, 15), at(2030, 4, 30)],
  ["rolling from the 31st into February", at(2026, 1, 31), at(2031, 1, 31, 12), at(2031, 2, 28)],
  ["the 29th in a leap February", at(2026, 1, 29), at(2032, 2, 1), at(2032, 2, 29)],
  ["over the year end", at(2026, 1, 15), at(2033, 12, 20), at(2034, 1, 15)],
])("subscription started: %s", (_, created, now, renews) => {
  expect(nextRenewal(created.toISOString(), now)).toBe(renews.toISOString());
});

test.each([
  ["later this month", 15, at(2030, 3, 5), at(2030, 3, 15, 0), at(2030, 2, 15, 0)],
  ["earlier this month", 15, at(2030, 3, 25), at(2030, 4, 15, 0), at(2030, 3, 15, 0)],
  ["the 31st, seen from April", 31, at(2030, 4, 15), at(2030, 4, 30, 0), at(2030, 3, 31, 0)],
  ["the 31st, seen from early March", 31, at(2030, 3, 1), at(2030, 3, 31, 0), at(2030, 2, 28, 0)],
  ["on 1 January", 15, at(2031, 1, 1), at(2031, 1, 15, 0), at(2030, 12, 15, 0)],
  ["on the day itself", 15, at(2030, 3, 15), at(2030, 4, 15, 0), at(2030, 3, 15, 0)],
])("configured day: %s", (_, day, now, next, previous) => {
  expect(renewalFromDay(day, "next", now)).toEqual(next);
  expect(renewalFromDay(day, "prev", now)).toEqual(previous);
});
