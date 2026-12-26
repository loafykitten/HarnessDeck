/** The app edits files the user owns and other tools read. Anything it does not
    understand has to come through byte for byte. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSandbox, type Sandbox, type ServerProcess } from "../support/sandbox";

let box: Sandbox;
let server: ServerProcess;
let toml: string;

beforeAll(async () => {
  box = await createSandbox();
  toml = join(box.home, ".codex/config.toml");
  server = await box.start();
});
afterAll(() => box.destroy());

describe("switching the Codex auth mode", () => {
  const CONFIG = [
    "# my codex setup   ",
    'model = "gpt-x"',
    'model_provider = "acme"   # billed to the team key',
    "",
    "[model_providers.acme]",
    'name = "Acme Gateway"',
    'base_url = "https://gateway.example.invalid/v1"',
    "",
    "[profiles.other]",
    'model_provider = "leave-me-alone"',
  ].join("\n");

  const set = (mode: string) => server.send<{ mode?: string; error?: string }>("PUT", "/api/codex/mode", { mode });
  const mode = () => server.json<{ mode: string }>("/api/codex/mode").then(r => r.mode);
  const file = () => box.read(toml)!;
  /** The top-level model_provider as Codex itself would read the file. */
  const provider = () => (Bun.TOML.parse(file()) as { model_provider?: string }).model_provider;

  test("comments out one line, and puts it back exactly", async () => {
    box.write(toml, CONFIG);
    expect(await mode()).toBe("api");
    expect((await set("oauth")).status).toBe(200);
    expect(file()).toBe(CONFIG.replace('model_provider = "acme"', '# model_provider = "acme"'));
    expect(provider()).toBeUndefined();
    expect(await mode()).toBe("oauth");
    expect((await set("api")).status).toBe(200);
    expect(file()).toBe(CONFIG);
  });

  test("asking for the current mode changes nothing", async () => {
    box.write(toml, CONFIG);
    await set("api");
    expect(file()).toBe(CONFIG);
  });

  test("keeps Windows line endings, a byte-order mark and a missing final newline", async () => {
    const config = "\uFEFF" + CONFIG.replaceAll("\n", "\r\n");
    box.write(toml, config);
    expect((await set("oauth")).status).toBe(200);
    // it really did switch: two ignored requests would also leave the file alone
    expect(await mode()).toBe("oauth");
    expect(readFileSync(toml).toString()).toBe(config.replace('model_provider = "acme"', '# model_provider = "acme"'));
    expect((await set("api")).status).toBe(200);
    expect(await mode()).toBe("api");
    expect(readFileSync(toml).toString()).toBe(config);
  });

  test("a provider you keep commented out is not mistaken for the active one", async () => {
    const config = '# model_provider = "old-one"\nmodel_provider = "acme"\n# model_provider = "spare"\n';
    box.write(toml, config);
    const shown = await server.json<{ codex: { providerName: string } }>("/api/usage");
    expect(shown.codex.providerName).toBe("acme");
    await set("oauth");
    expect(provider()).toBeUndefined();
    await set("api");
    // billing must go back to the provider that was in use, not another one
    expect(provider()).toBe("acme");
    expect(file()).toBe(config);
  });

  test("text inside a multi-line string is not a setting", async () => {
    const config = [
      'developer_instructions = """',
      "[style] be brief.",
      'model_provider = "just an example"',
      '"""',
      "notes = '''",
      "model_provider = another example",
      "'''",
      'model_provider = "acme"',
    ].join("\n");
    box.write(toml, config);
    expect(await mode()).toBe("api");
    await set("oauth");
    expect(file()).toBe(config.replace('model_provider = "acme"', '# model_provider = "acme"'));
    expect(await mode()).toBe("oauth");
    await set("api");
    expect(file()).toBe(config);
  });

  test("a multi-line array does not look like a section", async () => {
    const config = 'matrix = [\n  [1, 2],\n  ["#", "]"],\n]\nmodel_provider = "acme"\n';
    box.write(toml, config);
    expect(await mode()).toBe("api");
    await set("oauth");
    expect(provider()).toBeUndefined();
  });

  test("refuses to guess when there is no line to restore", async () => {
    box.write(toml, 'model = "x"\n[profiles.p]\n# model_provider = "p"\n');
    const res = await set("api");
    expect(res.status).toBe(409);
    expect(file()).toBe('model = "x"\n[profiles.p]\n# model_provider = "p"\n');
  });

  test.each([
    ["is not valid TOML", Buffer.from('model_provider = "acme"\n[broken\n'), "not valid TOML"],
    ["is not UTF-8", Buffer.from([0x23, 0xff, 0x0a]), "not valid UTF-8"],
  ])("when the file %s, reports no mode and leaves it alone", async (_, bytes, reason) => {
    box.write(toml, bytes);
    const current = await server.send<{ error: string }>("GET", "/api/codex/mode");
    expect(current.status).toBe(409);
    expect(current.body.error).toContain(reason);
    const shown = await server.json<{ codex: { mode: string | null }; errors: string[] }>("/api/usage");
    expect(shown.codex.mode).toBeNull();
    expect(shown.errors.join()).toContain(reason);
    for (const to of ["api", "oauth"]) expect((await set(to)).status).toBe(409);
    expect(readFileSync(toml)).toEqual(bytes);
  });

  test("a refusal says why, and writes nothing", async () => {
    const config = '# model_provider = "a"\n# model_provider = "b"\n';
    box.write(toml, config);
    const res = await set("api");
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("several providers");
    expect(file()).toBe(config);
  });

  test("never creates the file, and rejects unknown modes", async () => {
    rmSync(toml, { force: true });
    expect((await set("oauth")).status).toBe(409);
    expect(box.read(toml)).toBeNull();
    expect((await set("free")).status).toBe(400);
  });
});

describe("the settings editor", () => {
  const put = (path: string, body: string) => server.fetch(path, { method: "PUT", body });

  test.each([
    ["claude", ".claude/settings.json", '{"model":"a",}', '{\n  "model": "a",\n  "unknownKey": [1]\n}\n'],
    ["codex", ".codex/config.toml", 'model = "unterminated', '# keep me\nmodel="a"\n[x.y]\nz = 1\n'],
  ])("%s: refuses broken syntax and saves good text untouched", async (harness, path, broken, good) => {
    const url = `/api/config/settings?harness=${harness}`;
    box.write(path, "original");
    expect((await put(url, broken)).status).toBe(400);
    expect(box.read(path)).toBe("original");
    expect((await put(url, good)).status).toBe(200);
    expect(box.read(path)).toBe(good);
    expect(await (await server.fetch(url)).text()).toBe(good);
  });

  test("edits each harness's instructions file", async () => {
    for (const [harness, path] of [["claude", ".claude/CLAUDE.md"], ["codex", ".codex/AGENTS.md"]]) {
      await put(`/api/config/md?harness=${harness}`, `# ${harness}\n`);
      expect(box.read(path)).toBe(`# ${harness}\n`);
    }
  });

  test("only knows the two harnesses", async () => {
    for (const kind of ["settings", "md"]) {
      expect((await put(`/api/config/${kind}?harness=../../x`, "{}")).status).toBe(400);
    }
  });
});

describe("app preferences", () => {
  beforeEach(() => {
    rmSync(join(box.home, ".config"), { recursive: true, force: true });
  });

  test("saving one preference keeps the others, including ones it does not know", async () => {
    box.write(".config/harnessdeck/config.json", JSON.stringify({ zip: "00000", fromTheFuture: { a: 1 } }));
    await server.send("PUT", "/api/config/app", { displayName: "Robin" });
    expect(JSON.parse(box.read(".config/harnessdeck/config.json")!))
      .toMatchObject({ zip: "00000", fromTheFuture: { a: 1 }, displayName: "Robin", greetingEnabled: true });
  });

  test("still reads preferences saved under the app's old name", async () => {
    box.write(".config/claude-command/config.json", JSON.stringify({ displayName: "Old" }));
    expect(await server.json<{ displayName: string }>("/api/config/app")).toMatchObject({ displayName: "Old" });
  });
});
