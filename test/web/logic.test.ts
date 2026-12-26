/** Pure functions behind the screens. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { allAdded, lineDiff, parseUnified } from "../../web/src/lib/diff";
import { toolLook } from "../../web/src/lib/tools";
import { cycle } from "../../web/src/utils/cycle";
import { fmtAgo, fmtTokens, fmtUSD, initials } from "../../web/src/utils/format";
import { getRenamedItem } from "../../web/src/utils/storage";
import { clampPct, remaining } from "../../web/src/features/dashboard/format";
import { usageTokens, worktreeSlug } from "../../shared/chat";

const signed = (lines: ReturnType<typeof lineDiff>) =>
  lines.map(l => ({ add: "+", del: "-", ctx: " ", meta: "@" })[l.kind] + l.text);

describe("diffs shown when approving an edit", () => {
  test("show only what changed, in context", () => {
    expect(signed(lineDiff("a\nb\nc\nd", "a\nB\nc\nd\ne"))).toEqual([" a", "-b", "+B", " c", " d", "+e"]);
  });

  test("never lose a line, even for huge rewrites", () => {
    const before = Array.from({ length: 900 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 900 }, (_, i) => `new ${i}`).join("\n");
    const diff = lineDiff(before, after);
    expect(diff.filter(l => l.kind !== "add").map(l => l.text).join("\n")).toBe(before);
    expect(diff.filter(l => l.kind !== "del").map(l => l.text).join("\n")).toBe(after);
  });

  test("read a unified diff, where +++ is a header only before the first hunk", () => {
    expect(signed(parseUnified("--- a\n+++ b\n@@ -1 +1 @@\n---i;\n+++i;\n same")))
      .toEqual(["@--- a", "@+++ b", "@@@ -1 +1 @@", "---i;", "+++i;", " same"]);
  });

  test("show a new file as all added", () => {
    expect(signed(allAdded("x\ny"))).toEqual(["+x", "+y"]);
  });
});

describe("formatting", () => {
  beforeAll(() => setSystemTime(new Date("2026-06-15T12:00:00Z")));
  afterAll(() => setSystemTime());

  test.each([[0, "0"], [999, "999"], [1000, "1.0K"], [2_500_000, "2.5M"], [3_100_000_000, "3.1B"]])(
    "%p tokens", (n, shown) => expect(fmtTokens(n)).toBe(shown));

  test("money", () => expect(fmtUSD(1234.5)).toBe("$1,234.50"));

  test.each([
    [30, "just now"], [90, "1m ago"], [7200, "2h ago"], [3 * 86400, "3d ago"],
    [28 * 86400, "4w ago"], [90 * 86400, "3mo ago"],
  ])("%p seconds ago", (seconds, shown) => expect(fmtAgo(Date.now() - seconds * 1000)).toBe(shown));

  test("time left in a window", () => {
    expect(remaining("2026-06-15T14:30:00Z")).toBe("~2h 30m remaining");
    expect(remaining("2026-06-15T11:00:00Z")).toBe("~0m remaining");
    expect(remaining(null)).toBe("");
  });

  test("percentages stay on the ring, and unknown stays unknown", () => {
    expect([clampPct(-3), clampPct(140), clampPct(55), clampPct(null), clampPct(undefined)])
      .toEqual([0, 100, 55, null, null]);
  });

  test("avatar initials", () => {
    expect(["harness-deck", "lantern", "a", "_x y"].map(initials)).toEqual(["HD", "LA", "A", "XY"]);
  });

  test("tools are recognised by name", () => {
    expect(["Bash", "Edit", "AskUserQuestion", "mcp__x"].map(n => toolLook(n).kind))
      .toEqual(["run", "write", "question", "other"]);
  });
});

test("tab cycling wraps both ways", () => {
  expect([cycle(["a", "b", "c"], "c", 1), cycle(["a", "b", "c"], "a", -1)]).toEqual(["a", "c"]);
});

test("settings saved under the old app name move over once", () => {
  const data = new Map([["cc-theme", "aero"], ["cc-x", "stale"], ["hd-x", "current"]]);
  const before = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  } as unknown as Storage;
  try {
    expect(getRenamedItem("hd-theme", "cc-theme")).toBe("aero");
    expect(getRenamedItem("hd-x", "cc-x")).toBe("current");
    expect([...data.keys()].sort()).toEqual(["hd-theme", "hd-x"]);
  } finally {
    globalThis.localStorage = before;
  }
});

test("a turn's tokens include cache traffic and ignore junk", () => {
  expect(usageTokens({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 })).toBe(10);
  expect(usageTokens({ input_tokens: "7", output_tokens: -5, cache_read_input_tokens: NaN })).toBe(0);
  expect(usageTokens(null)).toBe(0);
});

test.each([
  "Fix the auth bug", "../../etc/passwd", "--upload-pack=x", ".lock", "name.lock.", "a..b..c",
  "HEAD", "@{-1}", "~^:?*[\\", "ünïcode ✦", "", "   ", "x".repeat(200), "a.lock.lock-",
])("chat name %p makes a branch name git accepts", name => {
  const slug = worktreeSlug(name);
  expect(slug.length).toBeLessThanOrEqual(48);
  expect(slug).not.toMatch(/[/\\ ]|^[-.]/);
  const check = Bun.spawnSync(["git", "check-ref-format", "--branch", `worktree-${slug}`]);
  expect({ slug, ok: check.exitCode === 0 }).toEqual({ slug, ok: true });
});
