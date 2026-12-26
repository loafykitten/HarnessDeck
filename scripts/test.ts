/** `bun run test [filter…]`: run the suite inside a sandbox, so code imported
    straight into the test process sees a throwaway HOME too. (Bun reads HOME
    once at startup, so it has to be set before `bun test` starts.) */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox, REPO } from "../test/support/sandbox";

const build = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: REPO, stdout: "ignore", stderr: "inherit" });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

// only read by the browser tests, to find Playwright's downloaded Chromium
const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(
  homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");

const sandbox = await createSandbox();
const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", ...process.argv.slice(2)], {
  cwd: REPO,
  env: { ...sandbox.env, HD_TMP_BASE: tmpdir(), PLAYWRIGHT_BROWSERS_PATH: browsers },
  stdio: ["inherit", "inherit", "inherit"],
});
const code = await child.exited;
await sandbox.destroy();
process.exit(code);
