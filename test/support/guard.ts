/** Imported first by every test file. `bunfig.toml`'s preload is only read
    from the repository root, so `bun test` started anywhere else would run a
    file against the real home folder. This refuses, however it was started,
    unless HOME is the throwaway home of a sandbox `createSandbox` made. */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SANDBOX_MARKER } from "./guard-marker";

function inSandbox(): boolean {
  const { HD_SANDBOX: root, HD_SANDBOX_TOKEN: token } = process.env;
  if (!root || !token) return false;
  try {
    // the marker holds a token only the sandbox's own environment carries
    return readFileSync(join(root, SANDBOX_MARKER), "utf8") === token
      && realpathSync(homedir()) === join(realpathSync(root), "home");
  } catch {
    return false;
  }
}

if (!inSandbox()) {
  // exit, not throw: Bun only throws for the first file to import a module that
  // failed, and would run the rest
  console.error("\nRun the tests with `bun run test`, which sets up a throwaway HOME.\n");
  process.exit(1);
}
