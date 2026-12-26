/** Stopping a run part-way must not leave sandboxes, servers or tmux servers
    behind, and two runs must not rebuild web/dist at once. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockCheckout } from "../support/lock";
import { createSandbox, REPO, until } from "../support/sandbox";

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test.each([
  ["a process holding a sandbox (demo mode)", "hang-fixture.ts", "SIGINT", 130],
  ["the test runner", "run-fixture.ts", "SIGINT", 130],
  ["the test runner", "run-fixture.ts", "SIGTERM", 143],
] as const)("interrupting %s with %3$s leaves nothing behind", async (_, fixture, signal, code) => {
  const box = await createSandbox();
  const report = join(box.root, "report.json");
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(REPO, "test", "support", fixture), report],
    // a short temp path: tmux sockets cannot be longer than about 100 bytes
    { cwd: REPO, env: { ...box.env, TMPDIR: process.env.HD_TMP_BASE!, HD_TMP_BASE: process.env.HD_TMP_BASE! },
      stdout: "inherit", stderr: "inherit" },
  );
  let made: { root: string; self: number; server: number; tmux: number } | undefined;
  try {
    made = JSON.parse(await until(() => existsSync(report) ? readFileSync(report, "utf8") : "",
      "the fixture", 20_000)) as NonNullable<typeof made>;
    expect([alive(made.server), alive(made.tmux), existsSync(made.root)]).toEqual([true, true, true]);

    child.kill(signal);
    expect(await child.exited).toBe(code);
    const { server, tmux } = made;
    await until(() => !alive(server) && !alive(tmux), "its processes to stop");
    expect(existsSync(made.root)).toBe(false);
    // the runner's folder of sandboxes goes too
    if (fixture === "run-fixture.ts") expect(existsSync(dirname(made.root))).toBe(false);
  } finally {
    child.kill("SIGKILL");
    // if the cleanup under test failed, don't leave its processes running
    for (const pid of made ? [made.self, made.server, made.tmux] : []) {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    await box.destroy();
  }
}, 40_000);

test("a second holder of the build lock waits for the first", async () => {
  const key = `lock-test-${process.pid}-${Date.now()}`;
  const release = await lockCheckout(key);
  let second = false;
  const next = lockCheckout(key).then(unlock => { second = true; return unlock; });
  await Bun.sleep(500);
  expect(second).toBe(false);
  release();
  (await next)();
  expect(second).toBe(true);
});
