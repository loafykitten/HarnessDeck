/** `bun run test [filter…]`: run the suite inside a sandbox, so code imported
    straight into the test process sees a throwaway HOME too. (Bun reads HOME
    once at startup, so it has to be set before `bun test` starts.) */
import { homedir } from "node:os";
import { join } from "node:path";
import { lockCheckout } from "../test/support/lock";
import { runSandboxed } from "../test/support/run";
import { REPO } from "../test/support/sandbox";

// held until exit: the tests read the web/dist built here
await lockCheckout();
const build = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: REPO, stdout: "ignore", stderr: "inherit" });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

// only read by the browser tests, to find Playwright's downloaded Chromium
const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(
  homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");

process.exit(await runSandboxed(
  [process.execPath, "--no-env-file", "test", "--timeout", "30000", ...process.argv.slice(2)],
  { PLAYWRIGHT_BROWSERS_PATH: browsers },
));
