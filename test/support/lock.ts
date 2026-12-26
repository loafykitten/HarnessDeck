/** One test or demo run at a time may rebuild this checkout's web/dist. The
    lock is a loopback port, which the system frees however its holder dies, so
    there is never a stale lock to clear. */
import { REPO } from "./sandbox";

/** Waits for the lock; the returned function releases it. */
export async function lockCheckout(key = REPO): Promise<() => void> {
  // below the range the system hands out for port 0
  const port = 20_000 + Number(BigInt(Bun.hash(key)) % 20_000n);
  for (let waited = false; ; waited = true) {
    try {
      const held = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {}, open: c => void c.end() } });
      held.unref();
      return () => held.stop(true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (!waited) console.log(`waiting for another test or demo run of this checkout (port ${port})…`);
      await Bun.sleep(200);
    }
  }
}
