/** Demo mode: the real app over invented data, for screenshots and showing it
    around. It runs in the same sandbox as the tests (throwaway HOME, private
    tmux socket, fake CLIs, fake internet), so it is given none of your files,
    sessions or accounts.

    bun run demo                     serve on http://127.0.0.1:4599 until Ctrl-C
    bun run demo --port 5000         …on another port
    bun run demo:screenshots         write docs/screenshots/demo/*.png and exit */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, REPO, until } from "../test/support/sandbox";
import { launchBrowser, openPage } from "../test/support/browser";
import { lockCheckout } from "../test/support/lock";
import { DEMO_TZ, populate, seed } from "./demo/data";

const args = process.argv.slice(2);
const screenshots = args.includes("--screenshots");
const portFlag = args.indexOf("--port");
const port = portFlag === -1 ? (screenshots ? undefined : 4599) : Number(args[portFlag + 1]);

const unlock = await lockCheckout();
const build = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: REPO, stdout: "ignore", stderr: "inherit" });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const box = await createSandbox();

async function capture(base: string): Promise<void> {
  const out = join(REPO, "docs", "screenshots", "demo");
  mkdirSync(out, { recursive: true });
  const browser = await launchBrowser();
  try {
    for (const [theme, suffix] of [["", ""], ["aero", "-light"]]) {
      for (const name of ["dashboard", "project"]) {
        const { page, problems } = await openPage(browser, `${base}/`, { width: 1600, height: 1000 }, DEMO_TZ);
        await page.evaluate(value => localStorage.setItem("hd-theme", value), theme);
        if (name === "project") {
          // session ids carry a hash of the typed name, so go by the tab
          await page.goto(`${base}/#/project/lantern`);
          await page.reload();
          await page.getByRole("tab", { name: /night mode/ }).click();
          await until(async () => (await page.locator(".xterm-rows:visible").textContent())?.includes("Wiring up"), "terminal");
        } else {
          await page.reload();
          await page.getByText("your lanterns are lit").waitFor();
          await page.getByText("Active sessions").waitFor();
        }
        await page.bringToFront();
        await page.waitForTimeout(1_500); // count-up and ring animations
        // the page fades in; don't shoot until every one-off animation has ended
        await until(() => page.evaluate(() => document.getAnimations().every(animation =>
          animation.effect?.getTiming().iterations === Infinity || animation.playState === "finished")), "animations");
        const file = join(out, `${name}${suffix}.png`);
        await page.screenshot({ path: file });
        console.log(file);
        if (problems.length) throw new Error(problems.join("\n"));
        await page.context().close();
      }
    }
  } finally {
    await browser.close();
  }
}

try {
  seed(box);
  const server = await box.start({ port, env: { TZ: DEMO_TZ } });
  await populate(server);
  if (screenshots) {
    await capture(server.base);
  } else {
    unlock(); // the build is done; a test run may go ahead while this serves
    console.log(`Demo mode, all data invented → ${server.base}  (Ctrl-C to stop)`);
    // until interrupted, which clears the sandbox away
    await server.exited;
  }
} finally {
  await box.destroy();
}
process.exit(0);
