/** The main screens, clicked through in a real browser against a real server.
    The frontend is the built bundle (`bun run test` builds it first). */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { launchBrowser, openPage, type WatchedPage } from "../support/browser";
import { reply } from "../support/internet";
import { thisMonth } from "../support/usage";

let box: Sandbox;
let server: ServerProcess;
let browser: Browser;
let view: WatchedPage;

beforeAll(async () => {
  box = await createSandbox();
  box.project("lantern", { "README.md": "# lantern\n", "src/index.ts": "export {};\n" }, { git: true });
  box.write(".claude/.credentials.json",
    JSON.stringify({ claudeAiOauth: { accessToken: "fake", expiresAt: Date.now() + 3600_000 } }));
  box.route("https://api.anthropic.com/api/oauth/usage", reply({
    five_hour: { utilization: 37, resets_at: new Date(Date.now() + 3600_000).toISOString() },
    seven_day: { utilization: 58 },
  }));
  box.route("https://api.anthropic.com/api/oauth/profile",
    reply({ account: { has_claude_pro: true, display_name: "Robin" } }));
  box.write(".fake/ccusage-claude-daily.json", JSON.stringify({ daily: [{ period: thisMonth(1), modelBreakdowns: [
    { modelName: "claude-test", inputTokens: 1_200_000, outputTokens: 300_000, cost: 12.34 },
  ] }] }));
  box.write(".codex/config.toml", '# mine\nmodel_provider = "acme"\n');
  box.write(".claude/settings.json", '{ "customSetting": "from-the-file" }\n');
  box.write(".claude/skills/tidy/SKILL.md", "---\nname: tidy\ndescription: Tidies the imports\n---\nSteps.\n");
  server = await box.start();
  browser = await launchBrowser();
});
afterAll(async () => {
  await browser?.close();
  await box.destroy();
});
// every screen must be quiet: no exceptions, console errors or outside requests
afterEach(async () => {
  await view.page.context().close();
  expect(view.problems).toEqual([]);
});

const open = async (hash = "") => (view = await openPage(browser, `${server.base}/${hash}`)).page;

test("the dashboard shows projects and usage", async () => {
  const page = await open();
  await page.getByRole("heading", { name: /, Robin/ }).waitFor();
  await page.getByText("37%").first().waitFor();
  await page.getByText("58%").first().waitFor();
  await page.getByText("1.5M", { exact: true }).first().waitFor();
  await page.getByText("$12.34").waitFor();
  await page.getByText("Claude Pro").waitFor();
  await page.getByText("No sessions running").waitFor();
  await page.getByRole("button", { name: /lantern/ }).waitFor();
});

test("a session can be started, typed into and closed from the project page", async () => {
  const page = await open();
  await page.getByRole("button", { name: /lantern/ }).click();
  await page.getByText("+ new session").click();
  await page.getByPlaceholder("session name…").fill("from the browser");
  await page.keyboard.press("Enter");

  const tab = page.getByRole("tab", { name: /from the browser/ });
  await tab.waitFor();
  const terminal = page.locator(".xterm-rows");
  await until(async () => (await terminal.textContent())?.includes("fake claude ready"), "the terminal");
  await page.locator(".xterm").click();
  await page.keyboard.type("hello-agent");
  await until(async () => (await terminal.textContent())?.includes("hello-agent"), "typed text");

  // a reload reattaches to the same session
  await page.reload();
  await until(async () => (await terminal.textContent())?.includes("hello-agent"), "reattach");

  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Kill session" }).click();
  await page.getByText("No sessions in lantern yet").waitFor();
  expect(box.tmux("list-sessions").out).toBe("");
});

test("a chat asks before running a command, and Deny reaches the agent", async () => {
  const page = await open("#/project/lantern");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByRole("button", { name: "Codex" }).click();
  await page.getByRole("button", { name: "Start chat" }).click();
  await page.locator("textarea").fill("approve rm -rf build");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("rm -rf build").first().waitFor();
  await page.getByRole("button", { name: "Deny" }).click();
  await page.getByRole("button", { name: "Deny" }).last().click();
  await page.getByText("decision: decline").waitFor();
});

test("switching Codex to ChatGPT login rewrites config.toml", async () => {
  const page = await open();
  await page.getByRole("button", { name: "ChatGPT OAuth" }).click();
  await page.getByText("signed in with ChatGPT").waitFor();
  expect(box.read(".codex/config.toml")).toBe('# mine\n# model_provider = "acme"\n');
});

test("the Codex card admits when it cannot tell, and says why it will not switch", async () => {
  box.write(".codex/config.toml", "[broken\n");
  const page = await open();
  await page.getByText("the billing mode is unknown").waitFor();
  expect(await page.locator(".harness-card .je-mode.on").count()).toBe(0);

  box.write(".codex/config.toml", '# model_provider = "a"\n# model_provider = "b"\n');
  await page.reload();
  await page.getByText("signed in with ChatGPT").waitFor();
  await page.getByRole("button", { name: "API key" }).click();
  await page.getByText("several providers are commented out").waitFor();
  expect(box.read(".codex/config.toml")).toBe('# model_provider = "a"\n# model_provider = "b"\n');
  // the refusal is a 409, which the browser logs; anything else is a problem
  await until(() => view.problems.length > 0, "the console to report the 409");
  expect(view.problems).toEqual([expect.stringContaining("409")]);
  view.problems.length = 0;
});

test("skills and config show what is on disk", async () => {
  const page = await open("#/skills");
  await page.getByText("Tidies the imports").first().waitFor();
  await page.locator(".rail-item[data-tip^='Config']").click();
  await page.getByText("from-the-file").first().waitFor();
});

test("the theme is remembered", async () => {
  const page = await open();
  const theme = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  await page.locator(".rail-item[data-tip='Theme']").click();
  await page.locator(".rail-item[data-tip='Theme']").click();
  expect(await theme()).toBe("aero");
  await page.reload();
  await page.getByRole("heading").first().waitFor();
  expect(await theme()).toBe("aero");
});

test("a redirect to somewhere else does not go unnoticed", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no") });
  const first = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(`http://127.0.0.1:${other.port}/`) });
  try {
    const { page, problems } = await openPage(browser, `http://127.0.0.1:${first.port}`);
    expect(problems.join("\n")).toContain(`redirected to: http://127.0.0.1:${other.port}/`);
    problems.length = 0;
    await page.goto("about:blank");
    const popup = page.context().waitForEvent("page");
    await page.evaluate(url => { window.open(url); }, `http://127.0.0.1:${first.port}/`);
    await (await popup).waitForLoadState();
    expect(problems.join("\n")).toContain(`redirected to: http://127.0.0.1:${other.port}/`);
    await page.context().close();
  } finally {
    first.stop(true);
    other.stop(true);
  }
});

test("a page cannot reach anything but the server under test", async () => {
  let hits = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) { hits++; return server.upgrade(req) ? undefined : new Response("no"); },
    websocket: { message() {} },
  });
  try {
    const page = await open();
    await page.evaluate(async port => {
      await fetch(`http://127.0.0.1:${port}/`, { mode: "no-cors" }).catch(() => {});
      await fetch("http://192.0.2.1/").catch(() => {});
      await new Promise(done => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
        socket.onclose = socket.onerror = done;
        socket.onopen = done;
      });
    }, other.port!);
    expect(hits).toBe(0);
    for (const url of [`request: http://127.0.0.1:${other.port}/`, "request: http://192.0.2.1/", `WebSocket: ws://127.0.0.1:${other.port}/`]) {
      expect(view.problems.join("\n")).toContain(url);
    }
    view.problems.length = 0; // expected here, and checked
  } finally {
    other.stop(true);
  }
});
