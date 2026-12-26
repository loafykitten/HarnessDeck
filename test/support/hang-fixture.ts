/** For interrupt.test.ts: makes a sandbox with a server and a tmux session,
    reports them, then waits to be interrupted. */
import { writeFileSync } from "node:fs";
import { createSandbox } from "./sandbox";

const box = await createSandbox();
const server = await box.start();
box.tmux("new-session", "-d", "-s", "left-behind", "cat");
const tmux = Number(box.tmux("display-message", "-p", "#{pid}").out);
// atomically, so the reader never sees half of it
writeFileSync(`${process.argv[2]}.partial`, JSON.stringify({ root: box.root, self: process.pid, server: server.pid, tmux }));
(await import("node:fs")).renameSync(`${process.argv[2]}.partial`, process.argv[2]);
await server.exited;
