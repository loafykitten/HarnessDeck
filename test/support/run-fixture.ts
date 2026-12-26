/** For interrupt.test.ts: the hang fixture, run the way `bun run test` runs
    the suite. */
import { join } from "node:path";
import { runSandboxed } from "./run";

process.exit(await runSandboxed([process.execPath, "--no-env-file", join(import.meta.dir, "hang-fixture.ts"), process.argv[2]]));
