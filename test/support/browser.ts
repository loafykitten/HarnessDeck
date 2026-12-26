/** A headless Chromium that cannot leave the machine, and remembers anything a
    page tried or logged that it shouldn't have. */
import { chromium, type Browser, type Page } from "playwright-core";

export async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({
      // the full build's headless mode: the separate "headless shell" never
      // draws a frame on recent macOS, so clicks wait forever
      channel: "chromium",
      args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
  } catch (error) {
    throw new Error(`no browser: run \`bunx playwright-core install chromium\`\n${error}`);
  }
}

export interface WatchedPage {
  page: Page;
  /** Page errors, console errors and requests for other hosts. */
  problems: string[];
}

export async function openPage(
  browser: Browser,
  base: string,
  viewport = { width: 1440, height: 900 },
  timezoneId?: string,
): Promise<WatchedPage> {
  const context = await browser.newContext({ viewport, timezoneId, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const problems: string[] = [];
  page.on("pageerror", error => problems.push(`page error: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("request", request => {
    const url = new URL(request.url());
    if (!["data:", "blob:"].includes(url.protocol) && url.hostname !== "127.0.0.1") {
      problems.push(`left the machine: ${url}`);
    }
  });
  await page.goto(base);
  return { page, problems };
}
