/** Runs a command inside a sandbox: a throwaway HOME, one folder holding every
    sandbox the command makes, and a process group of its own, all of which is
    cleared away however the run ends (short of SIGKILL on this process). */
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onInterrupt } from "./interrupt";
import { createSandbox, REPO } from "./sandbox";

export async function runSandboxed(cmd: string[], env: Record<string, string> = {}): Promise<number> {
  const runDir = realpathSync(mkdtempSync(join(tmpdir(), "hdr-")));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let tmux = "";
  const sweep = () => {
    if (child) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* all gone */ }
    }
    // tmux daemonizes out of the process group, so ask each private server
    for (const name of existsSync(runDir) ? readdirSync(runDir) : []) {
      const socket = join(runDir, name, "t.sock");
      if (existsSync(socket)) Bun.spawnSync([tmux, "-S", socket, "kill-server"]);
    }
    rmSync(runDir, { recursive: true, force: true });
  };
  const done = onInterrupt(sweep);

  const sandbox = await createSandbox({ base: runDir });
  tmux = sandbox.env.HD_TMUX_REAL;
  child = Bun.spawn(cmd, {
    cwd: REPO,
    env: { ...sandbox.env, HD_TMP_BASE: runDir, ...env },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
  });
  const code = await child.exited;
  try {
    await sandbox.destroy();
  } finally {
    sweep();
    done();
  }
  return code;
}
