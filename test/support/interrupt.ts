/** Cleanup that still happens when a run is stopped with Ctrl-C or a signal.
    (Nothing can run after SIGKILL.) */
const tasks = new Set<() => void>();
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
let listening = false;

/** Run `task` if this process is interrupted; the returned function cancels.
    Tasks must be synchronous: the process exits as soon as they return. */
export function onInterrupt(task: () => void): () => void {
  if (!listening) {
    listening = true;
    for (const [signal, code] of Object.entries(SIGNALS)) {
      process.on(signal, () => {
        for (const run of tasks) {
          try { run(); } catch (error) { console.error(error); }
        }
        process.exit(code);
      });
    }
  }
  tasks.add(task);
  return () => tasks.delete(task);
}
