/** The dashboard's outside-world extras: update checks, the news ticker and the
    greeting. All third parties are faked; feed text is untrusted input. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { describe, expect, test } from "bun:test";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { reply } from "../support/internet";
import { isNewer, type UpdateStatus } from "../../server/harness/updates";
import type { NewsPayload } from "../../server/news/types";
import type { Greeting } from "../../server/greeting";

async function withServer(
  setup: (box: Sandbox) => void,
  check: (server: ServerProcess, box: Sandbox) => Promise<void>,
  env?: Record<string, string>,
) {
  const box = await createSandbox();
  try {
    setup(box);
    await check(await box.start({ env }), box);
  } finally {
    await box.destroy();
  }
}

describe("harness updates", () => {
  test.each([
    ["2.1.0", "2.0.9", true], ["2.0.10", "2.0.9", true], ["3.0.0", "2.9.9", true],
    ["2.0.9", "2.0.9", false], ["2.0.8", "2.0.9", false], ["2.0", "2.0.0", false],
    ["2.1.0", "2.1.0-beta.1", true], ["2.1.0-beta.1", "2.1.0", false], ["2.1.0-beta.2", "2.1.0-beta.1", true],
  ])("is %s newer than %s? %p", (latest, installed, newer) => {
    expect(isNewer(latest, installed)).toBe(newer);
  });

  const DIST = "https://storage.googleapis.com/claude-code-dist";
  const updates = (server: ServerProcess, force = false) =>
    server.json<{ claude: UpdateStatus; codex: UpdateStatus }>(`/api/updates${force ? "?refresh=1" : ""}`);

  test("compares the installed CLI with the latest release, and runs the update", () =>
    withServer(box => box.route(DIST, reply("2.1.0\n")), async (server, box) => {
      const { claude, codex } = await updates(server);
      expect(claude).toMatchObject({ installed: "2.0.0", latest: "2.1.0", updateAvailable: true, error: null });
      expect(codex).toMatchObject({ installed: "0.100.0", latest: "0.100.0", updateAvailable: false });

      expect((await server.send("POST", "/api/updates/apply?harness=claude")).status).toBe(202);
      await until(async () => (await updates(server)).claude.job?.status === "done", "the update");
      expect(box.calls("claude").map(c => c.args)).toContain("update");
    }));

  test("falls back to npm, and keeps the last known release through an outage", () =>
    withServer(box => {
      box.route(DIST, reply("", 500));
      box.route("https://registry.npmjs.org/@anthropic-ai/", reply({ version: "2.2.0" }));
    }, async (server, box) => {
      expect((await updates(server)).claude.latest).toBe("2.2.0");
      box.route("https://registry.npmjs.org/@anthropic-ai/", reply("", 503));
      const { claude } = await updates(server, true);
      expect(claude).toMatchObject({ latest: "2.2.0", updateAvailable: true });
      expect(claude.error).toContain("version check failed");
    }));
});

describe("news ticker", () => {
  const now = () => new Date().toUTCString();
  const feed = (items: [string, string][]) => reply(`<rss>${items.map(([title, link]) =>
    `<item><title>${title}</title><link>${link}</link><pubDate>${now()}</pubDate></item>`).join("")}</rss>`);
  const RSS = "https://openai.com/news/rss.xml";
  const NEURALWATT = "https://api.neuralwatt.com/";
  const headlines = async (server: ServerProcess, count: number) =>
    (await until(async () => {
      const news = await server.json<NewsPayload>("/api/news");
      return news.items.length >= count ? news : null;
    }, `${count} headlines`)).items;

  test("shows incidents first, and never a link that is not http", () =>
    withServer(box => {
      box.route("https://status.anthropic.com/", reply({ incidents: [
        { id: "i1", name: "Elevated errors", created_at: "2026-01-01T00:00:00Z", shortlink: "https://stat.invalid/i1" },
      ] }));
      box.route(RSS, feed([
        ["Model &amp; friends <![CDATA[launch]]>", "https://openai.invalid/a"],
        ["click me", "javascript:alert(1)"],
        ["also me", "data:text/html,x"],
      ]));
    }, async (server, box) => {
      const items = await headlines(server, 2);
      expect(items.map(i => i.headline)).toEqual(["Anthropic status: Elevated errors", "Model & friends launch"]);
      expect(items.every(i => i.url.startsWith("https://"))).toBe(true);
      // without an API key there is no paid summarising
      expect(box.requests().filter(r => r.url.startsWith(NEURALWATT))).toEqual([]);
    }));

  test("a model told to drop most stories is not believed", () =>
    withServer(box => {
      box.route(RSS, feed([1, 2, 3, 4, 5].map(n => [`story ${n}`, `https://openai.invalid/${n}`])));
      box.route("https://api.neuralwatt.com/v1/models", reply({ data: [] }));
      box.route("https://api.neuralwatt.com/v1/chat/completions", reply({ choices: [{ message: {
        content: JSON.stringify([0, 1, 2, 3, 4].map(n => ({ n, drop: n < 4, headline: `short ${n}` }))),
      } }] }));
    }, async (server, box) => {
      expect(await headlines(server, 5)).toHaveLength(5);
      const [call] = box.requests().filter(r => r.url.endsWith("/chat/completions"));
      expect(call.headers.authorization).toBe("Bearer fake-key");
    }, { NEURALWATT_API_KEY: "fake-key" }));
});

describe("greeting", () => {
  const greeting = (server: ServerProcess) => server.json<Greeting>("/api/greeting");

  test("names you, reports the weather and gets one line from claude per hour", () =>
    withServer(box => {
      box.write(".config/harnessdeck/config.json", JSON.stringify({ displayName: "Robin", zip: "00000" }));
      box.route("https://api.zippopotam.us/us/00000",
        reply({ places: [{ latitude: "1", longitude: "2", "place name": "Exampleville" }] }));
      box.route("https://api.open-meteo.com/", reply({ current: { temperature_2m: 71.6, weather_code: 2 } }));
    }, async (server, box) => {
      const first = await greeting(server);
      expect(first.salutation).toEndWith(", Robin");
      expect(first.weather).toBe("72° · partly cloudy in Exampleville");
      await until(async () => (await greeting(server)).whimsy === "the fake kettle is on ✦", "the line");
      expect(box.calls("claude").filter(c => c.args.startsWith("-p"))).toHaveLength(1);
    }));

  test("with the greeting off, claude is never asked", () =>
    withServer(box => box.write(".config/harnessdeck/config.json",
      JSON.stringify({ displayName: "Robin", greetingEnabled: false })), async (server, box) => {
      expect(await greeting(server)).toMatchObject({ whimsy: "", weather: null });
      await Bun.sleep(100);
      expect(box.calls("claude")).toEqual([]);
    }));
});
