/** Calendar arithmetic for the usage cards. No I/O, and "now" is an argument,
    so it can be checked on any date. Everything is in local time. */

export const localYmd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** `day` of the given month (which may overflow into the next year), clamped
    to the month's last day: the 31st renews on Feb 28, not Mar 3. */
function inMonth(year: number, month: number, day: number, hours = 0, minutes = 0): Date {
  return new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()), hours, minutes);
}

/** Next monthly anniversary of the subscription start date. Assumes monthly
    billing (annual plans will show the monthly anniversary instead). */
export function nextRenewal(createdIso: string, now = new Date()): string {
  const created = new Date(createdIso);
  const anniversary = (month: number) =>
    inMonth(now.getFullYear(), month, created.getDate(), created.getHours(), created.getMinutes());
  let next = anniversary(now.getMonth());
  if (next.getTime() <= now.getTime()) next = anniversary(now.getMonth() + 1);
  return next.toISOString();
}

/** Next/previous occurrence of a configured renewal day-of-month. */
export function renewalFromDay(day: number, direction: "next" | "prev", now = new Date()): Date {
  let d = inMonth(now.getFullYear(), now.getMonth(), day);
  if (direction === "next" && d.getTime() <= now.getTime()) {
    d = inMonth(now.getFullYear(), now.getMonth() + 1, day);
  } else if (direction === "prev" && d.getTime() > now.getTime()) {
    d = inMonth(now.getFullYear(), now.getMonth() - 1, day);
  }
  return d;
}
