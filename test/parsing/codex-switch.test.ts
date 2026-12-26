/** The Codex auth switch decides who pays for the next run, so whatever shape
    config.toml takes it either moves exactly that setting or changes nothing.
    The expected values come from the TOML parser, never from the editor. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { describe, expect, test } from "bun:test";
import { parse } from "smol-toml";
import { inspectCodexConfig, switchCodexMode, type CodexMode } from "../../server/usage/codex-toml";

const MARK = "# harnessdeck: was active";
const read = (text: string) => parse(text, { integersAsBigInt: "asNeeded" }) as Record<string, unknown>;
const provider = (text: string) => read(text).model_provider;
const without = (text: string) => {
  const { model_provider: _, ...rest } = read(text);
  return rest;
};

function switched(text: string, mode: CodexMode): string {
  const result = switchCodexMode(text, mode);
  if ("error" in result) throw new Error(result.error);
  return result.text;
}
const refusal = (text: string, mode: CodexMode): string => {
  const result = switchCodexMode(text, mode);
  if (!("error" in result)) throw new Error(`switched instead of refusing:\n${result.text}`);
  return result.error;
};

/** Off and on again: only the provider moves, and the bytes come back. */
function roundTrip(config: string, id: string, name = id): void {
  expect(inspectCodexConfig(config)).toEqual({ mode: "api", providerName: name });
  const off = switched(config, "oauth");
  expect(provider(off)).toBeUndefined();
  expect(without(off)).toEqual(without(config));
  expect(inspectCodexConfig(off)).toEqual({ mode: "oauth", providerName: name });
  const on = switched(off, "api");
  expect(provider(on)).toBe(id);
  expect(on).toBe(config);
}

describe("switches and restores", () => {
  test.each([
    ["a plain line", 'model_provider = "acme"\n'],
    ["a double-quoted key", '"model_provider" = "acme"\n'],
    ["a single-quoted key and value", "'model_provider'='acme'\n"],
    ["an escaped key", '"model\\u005fprovider" = "acme"\n'],
    ["spaces at the end, beside another provider", '# model_provider = "other"\nmodel_provider = "acme"  \n'],
    ["indentation and a comment", '  model_provider = "acme"   # billed to the team\n'],
    ["a one-line multi-line string", 'model_provider = """acme"""\n'],
    ["Windows line endings", 'model = "m"\r\nmodel_provider = "acme"\r\n'],
    ["a byte-order mark", '\uFEFFmodel_provider = "acme"\nmodel = "m"\n'],
    ["no final newline", 'model_provider = "acme"'],
    ["dates, which some parsers reject", 'since = 2024-01-02T03:04:05Z\non = 2024-01-02\nmodel_provider = "acme"\n'],
    ["huge and special numbers", 'a = 9223372036854775807\nb = nan\nc = -inf\nmodel_provider = "acme"\n'],
    ["a string ending in a quote", 'x = """say "hi""""\nmodel_provider = "acme"\n'],
    ["a literal string ending in a quote", "x = '''it''''\nmodel_provider = 'acme'\n"],
    ["a string whose last line opens with a quote", 'x = """\n"quoted" tail"""\nmodel_provider = "acme"\n'],
    ["a string whose last line is a quote then the close", 'x = """\nbe brief\n""""\nmodel_provider = "acme"\n'],
    ["a decoy inside a string", 'x = """\nmodel_provider = "decoy"\n# model_provider = "decoy"\n"""\nmodel_provider = "acme"\n'],
    ["a decoy inside an array", 'x = [\n  "[", # model_provider = "decoy"\n]\nmodel_provider = "acme"\n'],
    ["the same key in a table", 'model_provider = "acme"\n[profiles.p]\nmodel_provider = "decoy"\n# model_provider = "decoy"\n'],
  ])("%s", (_, config) => roundTrip(config, "acme"));

  test.each([
    ["a header with a comment", 'model_provider = "acme"\n[model_providers.acme] # the gateway\nname = "Acme"\n'],
    ["an inline table", 'model_provider = "acme"\nmodel_providers = { acme = { name = "Acme" } }\n'],
    ["an inline table under its header", 'model_provider = "acme"\n[model_providers]\nacme = { name = "Acme" }\n'],
    ["dotted keys", 'model_provider = "acme"\nmodel_providers.acme.name = "Acme"\n'],
    ["a literal string name", "model_provider = \"acme\"\n[model_providers.'acme']\nname = 'Acme'\n"],
  ])("names the provider defined with %s", (_, config) => roundTrip(config, "acme", "Acme"));

  test("an id that needs quoting", () =>
    roundTrip('model_provider = "my.co"\n[model_providers."my.co"]\nname = "My Co"\n', "my.co", "My Co"));

  test("every combination of awkward neighbours", () => {
    const preludes = [
      "", 'model = "m"\n', 'a = """\nmodel_provider = "decoy"\n"""\n', "b = '''\n# model_provider = \"decoy\"\n'''\n",
      'c = """\n"x" tail"""\n', 'd = """ends with a quote""""\n', 'e = [\n  "#", # model_provider = "decoy"\n]\n',
      'f = { g = "#" }\n', "when = 2024-01-02T03:04:05Z\n", '# an unmatched " in a comment\n',
    ];
    const lines = [
      'model_provider = "acme"', "\"model_provider\" = 'acme'", "'model_provider'=\"acme\"", '  model_provider = "acme" # note',
    ];
    const spares = [["", ""], ['# model_provider = "spare"\n', ""], ["", '# model_provider = "spare"\n']];
    const tails = [
      "", '[model_providers.acme] # gateway\nbase_url = "x"\n', '[profiles.p]\nmodel_provider = "decoy"\n',
      '[t]\n# model_provider = "decoy"\n',
    ];
    let checked = 0;
    for (const prelude of preludes) for (const line of lines) for (const [before, after] of spares) {
      for (const tail of tails) for (const eol of ["\n", "\r\n"]) for (const bom of ["", "\uFEFF"]) {
        const config = bom + `${prelude}${before}${line}\n${after}${tail}`.replaceAll("\n", eol);
        roundTrip(config, "acme");
        checked++;
      }
    }
    expect(checked).toBe(1920);
  });
});

describe("who gets billed", () => {
  test("a quoted key beside a commented one is not duplicated", () => {
    const config = '"model_provider" = "acme"\n# model_provider = "spare"\n';
    // already on the key: nothing to do
    expect(switched(config, "api")).toBe(config);
    roundTrip(config, "acme");
  });

  test("a marker left on an earlier provider does not win", () => {
    const config = `# model_provider = "old" ${MARK}\nmodel_provider = "acme"\n`;
    const off = switched(config, "oauth");
    expect(off.split(MARK)).toHaveLength(2);
    expect(provider(switched(off, "api"))).toBe("acme");
  });

  test("markers piled up by hand editing do not choose between providers", () => {
    const config = `# model_provider = "old" ${MARK}\n# model_provider = "new" ${MARK}\n`;
    expect(refusal(config, "api")).toContain("lines 1, 2");
    expect(inspectCodexConfig(config)).toEqual({ mode: "oauth", providerName: null });
  });

  test("with several commented providers and no marker, it asks instead of picking the first", () => {
    const config = '# model_provider = "old"\n# model_provider = "new"\n';
    expect(refusal(config, "api")).toContain("uncomment the one you want");
    expect(inspectCodexConfig(config)).toEqual({ mode: "oauth", providerName: null });
  });

  test("the same provider commented twice is no ambiguity", () => {
    const config = '# model_provider = "acme" # a\n# model_provider = "acme" # b\n';
    expect(provider(switched(config, "api"))).toBe("acme");
  });

  test("an active profile's provider is what counts, and is left to its owner", () => {
    const config = 'profile = "work"\nmodel_provider = "acme"\n[profiles.work]\nmodel_provider = "corp"\n';
    expect(inspectCodexConfig(config)).toEqual({ mode: "api", providerName: "corp" });
    expect(refusal(config, "oauth")).toContain('profile "work"');
    expect(switched(config, "api")).toBe(config);
    // a profile that sets none, or one not in use, changes nothing
    roundTrip('profile = "work"\nmodel_provider = "acme"\n[profiles.work]\nmodel = "m"\n', "acme");
    roundTrip('model_provider = "acme"\n[profiles.work]\nmodel_provider = "corp"\n', "acme");
  });

  test.each([
    ["a multi-line string", 'model_provider = """\nacme"""\n'],
    ["a multi-line literal string", "model_provider = '''\nacme'''\n"],
  ])("refuses to comment out %s, and still reports it", (_, config) => {
    expect(inspectCodexConfig(config).mode).toBe("api");
    expect(refusal(config, "oauth")).toContain("edit config.toml by hand");
  });

  test.each([
    ["nothing is commented out", 'model = "m"\n'],
    ["the line is in a table", '[profiles.p]\n# model_provider = "p"\n'],
    ["the line is in a string", 'x = """\n# model_provider = "p"\n"""\n'],
  ])("has nothing to restore when %s", (_, config) => {
    expect(refusal(config, "api")).toContain("no commented model_provider line");
  });

  test("an escaped key is as good a candidate as a plain one", () => {
    const escaped = '# "model\\u005fprovider" = "work"';
    const other = '# model_provider = "personal"\n';
    expect(provider(switched(`${escaped} ${MARK}\n${other}`, "api"))).toBe("work");
    expect(refusal(`${escaped}\n${other}`, "api")).toContain("several providers");
  });

  test("Codex's own provider is not an API key's", () => {
    const config = 'model_provider = "openai"\n';
    expect(inspectCodexConfig(config)).toEqual({ mode: "oauth", providerName: null });
    expect(switched(config, "oauth")).toBe(config);
    expect(refusal(config, "api")).toContain("by hand");
    const profile = 'profile = "p"\n# model_provider = "acme"\n[profiles.p]\nmodel_provider = "openai"\n';
    expect(inspectCodexConfig(profile)).toEqual({ mode: "oauth", providerName: null });
    expect(refusal(profile, "api")).toContain("by hand");
    expect(refusal('# model_provider = "openai"\n', "api")).toContain("by hand");
  });

  test("a marked built-in provider is not passed over for somebody's key", () => {
    // what earlier versions left after switching "openai" off
    const left = `# model_provider = "openai" ${MARK}\n# model_provider = "personal"\n`;
    expect(refusal(left, "api")).toContain("by hand");
    expect(inspectCodexConfig(left)).toEqual({ mode: "oauth", providerName: null });
    expect(refusal(left.replace(` ${MARK}`, ""), "api")).toContain("several providers");
  });

  test("a provider that uses Codex's login is neither labelled nor switched", () => {
    const table = '[model_providers.proxy]\nname = "Proxy"\nrequires_openai_auth = true\n';
    const on = `model_provider = "proxy"\n${table}`;
    expect(() => inspectCodexConfig(on)).toThrow("doesn't say who pays");
    for (const mode of ["api", "oauth"] as const) expect(refusal(on, mode)).toContain("doesn't say who pays");
    expect(refusal(`# ${on}`, "api")).toContain("doesn't say who pays");
    expect(inspectCodexConfig(`# ${on}`)).toEqual({ mode: "oauth", providerName: null });
  });

  test("does not promise the ChatGPT login when the config rules it out", () => {
    const config = 'forced_login_method = "api"\n';
    expect(() => inspectCodexConfig(config)).toThrow("keeps Codex on an API key");
    expect(refusal(`${config}model_provider = "acme"\n`, "oauth")).toContain("keeps Codex on an API key");
  });

  test("a commented line that would swallow other settings is not restored", () => {
    // uncommented, this opens a string that eats the next line
    const trap = '# model_provider = """\nmodel = "m"\n# """\n';
    expect(refusal(trap, "api")).toContain("can't read the provider");
    expect(inspectCodexConfig(trap)).toEqual({ mode: "oauth", providerName: null });
    expect(refusal(`# model_provider = "acme"\n${trap}`, "api")).toContain("several providers");
    const on = switched(`# model_provider = "acme" ${MARK}\n${trap}`, "api");
    expect(read(on)).toEqual({ model_provider: "acme", model: "m" });
  });

  test.each(["# model_provider = 3", '# model_provider = """', "# model_provider = <yours>"])(
    "a commented value it cannot read is not guessed at: %s", line => {
      expect(refusal(`${line}\n`, "api")).toContain("can't read the provider");
      expect(refusal(`${line}\n# model_provider = "acme"\n`, "api")).toContain("several providers");
      roundTrip(`${line}\nmodel_provider = "acme"\n`, "acme"); // the one that was on is still known
    });

  test("never picks one of several providers, however they are commented out", () => {
    // checked by brute force: uncomment every run of comment lines and see what the parser makes of it
    const pieces = [
      '# model_provider = "a"', "# 'model_provider' = 'b'", '# "model\\u005fprovider" = "c"', '# "model_provider" = """',
      '# d"""', "# model_provider = '''", "# e'''", '#model_provider="a"', "# a note", '# """', 'model = "m"', "",
      `# model_provider = "b" ${MARK}`, "[profiles.p]", 'x = """', '"""', '# model_provider = "openai"',
    ];
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const parsed = (lines: string[]) => { try { return read(lines.join("\n")); } catch { return null; } };
    let switches = 0;
    let refusals = 0;
    for (let round = 0; round < 6_000; round++) {
      const lines = Array.from({ length: 1 + pick(6) }, () => pieces[pick(pieces.length)]);
      const config = parsed(lines);
      if (!config || lines.some(line => line.includes(MARK))) continue;
      const possible = new Set<unknown>();
      for (let from = 0; from < lines.length; from++) {
        for (let to = from; to < lines.length && lines[to].startsWith("#"); to++) {
          const tried = parsed(lines.map((line, i) => i >= from && i <= to ? line.replace(/^# ?/, "") : line));
          if (tried?.model_provider === undefined) continue;
          const { model_provider, ...rest } = tried;
          if (Bun.deepEquals(rest, config, true)) possible.add(model_provider);
        }
      }
      const result = switchCodexMode(lines.join("\n"), "api");
      if ("error" in result) { refusals++; continue; }
      switches++;
      expect([...possible]).toEqual([provider(result.text)]);
      expect(without(result.text)).toEqual(config);
    }
    expect(switches).toBeGreaterThan(300);
    expect(refusals).toBeGreaterThan(300);
  });

  test("a value that goes on past its line is refused, even if the rest looks like comments", () => {
    // commenting out the first line alone would leave a file that parses, and
    // switching back would not give the same provider
    const config = 'model_provider = """\n# model_provider = "e" # harnessdeck: was active\n# """\n';
    expect(refusal(config, "oauth")).toContain("edit config.toml by hand");
  });

  test.each([
    ["duplicate keys", '"model_provider" = "a"\nmodel_provider = "b"\n'],
    ["a duplicate table", "[a]\n[a]\n"],
    ["two settings on a line", 'a = 1 model_provider = "acme"\n'],
    ["an unfinished string", 'model_provider = "acme\n'],
    ["a number for a provider", "model_provider = 3\n"],
  ])("will not read or touch a file with %s", (_, config) => {
    expect(() => inspectCodexConfig(config)).toThrow(/config\.toml/);
    for (const mode of ["api", "oauth"] as const) expect(() => switchCodexMode(config, mode)).toThrow(/config\.toml/);
  });
});
