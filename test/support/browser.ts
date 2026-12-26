/** A headless Chromium whose pages can ask only the server under test, and
    which remembers anything a page tried or logged that it shouldn't have. A
    redirect can't be stopped, only remembered; none of the app's routes send one. */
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
  const context = await browser.newContext({
    viewport, timezoneId, reducedMotion: "reduce",
    serviceWorkers: "block", // their requests would not pass through the routes below
  });
  const problems: string[] = [];
  const { host } = new URL(base);
  // other hosts and other local ports alike are stopped before they are reached
  const elsewhere = (url: URL) => url.host !== host && !["data:", "blob:"].includes(url.protocol);
  await context.route(elsewhere, route => {
    problems.push(`blocked request: ${route.request().url()}`);
    return route.abort();
  });
  await context.routeWebSocket(elsewhere, socket => {
    problems.push(`blocked WebSocket: ${socket.url()}`);
    void socket.close();
  });
  // on the context, so that pages opened by the page are watched as well
  context.on("request", request => {
    if (request.redirectedFrom() && elsewhere(new URL(request.url()))) problems.push(`redirected to: ${request.url()}`);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", error => problems.push(`page error: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  await page.goto(base);
  return { page, problems };
}
