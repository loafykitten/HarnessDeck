/** There is no login, so this guard is what stands between other websites (or
    other machines) and a server that opens terminals. Everything here goes over
    real sockets to a running server. */
import "../support/guard"; // first: refuses to run outside a sandbox
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { createSandbox, until, type Sandbox, type ServerProcess } from "../support/sandbox";
import { raw, upgrade, type RawRequest } from "../support/http";
import { openSocket } from "../support/ws";

let box: Sandbox;
let server: ServerProcess;
let port: number;
let sessionId: string;
let chatId: string;

beforeAll(async () => {
  box = await createSandbox();
  box.project("demo");
  server = await box.start({ env: { HARNESSDECK_ALLOWED_HOSTS: "Deck.Example.test. , proxy.internal" } });
  port = server.port;
  sessionId = (await server.send("POST", "/api/sessions", { project: "demo", name: "main" })).body.id;
  chatId = (await server.send("POST", "/api/chat/sessions", { project: "demo", name: "chat" })).body.id;
});
afterAll(() => box.destroy());

const sessionCount = async () => (await server.json<unknown[]>("/api/sessions")).length;
const attachedClients = () => box.tmux("list-clients").out.trim();

test("listens on loopback only", async () => {
  const external = Object.values(networkInterfaces()).flat()
    .filter(nic => nic && nic.family === "IPv4" && !nic.internal)
    .map(nic => nic!.address);
  if (external.length === 0) console.warn("no external interface: loopback binding not checked");
  for (const address of external) {
    const reachable = await new Promise<boolean>(resolve => {
      const socket = connect(port, address);
      socket.setTimeout(1_000, () => { socket.destroy(); resolve(false); });
      socket.on("connect", () => { socket.destroy(); resolve(true); });
      socket.on("error", () => resolve(false));
    });
    expect({ address, reachable }).toEqual({ address, reachable: false });
  }
});

describe("Host", () => {
  test.each([
    "localhost:PORT", "127.0.0.1:PORT", "[::1]:PORT", "LocalHost:PORT", "localhost.:PORT", "localhost",
    "laptop.tail1234.ts.net", "LAPTOP.TAIL1234.TS.NET:443",
    // HARNESSDECK_ALLOWED_HOSTS, whatever case or trailing dot it was written with
    "deck.example.test", "proxy.internal:8443",
  ])("accepts %s", async host => {
    expect((await raw(port, { host: host.replace("PORT", String(port)) })).status).toBe(200);
  });

  test.each([
    // DNS rebinding: the attacker's name now resolves to 127.0.0.1, but the
    // browser still sends that name as Host
    "evil.example", "evil.example:PORT", "127.0.0.1.nip.io:PORT", "localhost.evil.example",
    // lookalikes of the allowed suffixes and names
    "ts.net", "evil-ts.net", "laptop.ts.net.evil.example", "deck.example.test.evil.example",
    "sub.proxy.internal",
    // other addresses that can reach a local socket
    "0.0.0.0:PORT", "192.168.1.10:PORT", "169.254.169.254",
  ])("refuses %s", async host => {
    const res = await raw(port, { host: host.replace("PORT", String(port)) });
    expect(res.status).toBe(403);
    expect(res.text).toContain("host not allowed");
  });

  test("refuses a request with no usable Host", async () => {
    expect((await raw(port, { host: null, version: "1.0" })).status).toBe(403);
    expect((await raw(port, { host: "localhost:not-a-port" })).status).toBe(403);
  });

  // DNS rebinding in full: the page's Origin agrees with the Host it sends
  test.each([
    ["GET", "/api/harnesses"], ["POST", "/api/sessions"], ["GET", "/"],
  ])("refuses an untrusted Host even with a matching Origin (%s %s)", async (method, path) => {
    const host = `evil.example:${port}`;
    const before = await sessionCount();
    const res = await raw(port, {
      method, path, host, origin: `http://${host}`,
      ...(method === "POST"
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: "demo", name: "rebound" }) }
        : {}),
    });
    expect(res.status).toBe(403);
    expect(res.text).toContain("host not allowed");
    expect(await sessionCount()).toBe(before);
  });

  test("applies to static files and unknown paths, not only the API", async () => {
    for (const path of ["/", "/index.html", "/api/nope", "/ws/nope"]) {
      expect((await raw(port, { host: "evil.example", path })).status).toBe(403);
    }
  });
});

describe("Origin", () => {
  test("accepts the origin the page was served from", async () => {
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, "laptop.tail1234.ts.net"]) {
      const scheme = host.endsWith(".ts.net") ? "https" : "http";
      expect((await raw(port, { host, origin: `${scheme}://${host}` })).status).toBe(200);
    }
    // a default port written on one side only is still the same origin
    expect((await raw(port, { host: "laptop.ts.net:443", origin: "https://laptop.ts.net" })).status).toBe(200);
  });

  test.each([
    ["another website", "https://evil.example"],
    ["another local dev server", "http://localhost:3000"],
    ["the same port on another name", "http://127.0.0.1:PORT"],
    ["a sandboxed iframe or redirect", "null"],
    ["a subdomain", "http://app.localhost:PORT"],
    ["garbage", "not a url"],
    ["another tailnet machine", "https://other.tail1234.ts.net"],
  ])("refuses %s", async (_, origin) => {
    const res = await raw(port, { origin: origin.replace("PORT", String(port)) });
    expect(res.status).toBe(403);
    expect(res.text).toContain("cross-origin");
  });

  // Each of these is a "simple" request: a browser sends it cross-site without
  // asking permission first, so only the server's refusal stops it.
  const crossSite = (request: RawRequest) => raw(port, {
    origin: "https://evil.example",
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    ...request,
  });

  test("a cross-site POST cannot start a session", async () => {
    const before = await sessionCount();
    const res = await crossSite({ path: "/api/sessions", body: JSON.stringify({ project: "demo", name: "intruder" }) });
    expect(res.status).toBe(403);
    expect(await sessionCount()).toBe(before);
  });

  test("a cross-site request cannot kill a session, write files or restart the server", async () => {
    for (const request of [
      { method: "DELETE", path: `/api/sessions/${sessionId}` },
      { method: "PUT", path: "/api/config/settings?harness=claude", body: "{}" },
      { method: "PUT", path: "/api/config/md?harness=claude", body: "owned" },
      { method: "POST", path: "/api/server/restart", body: "{}" },
      { method: "POST", path: "/api/server/rebuild-web", body: "{}" },
      { method: "POST", path: "/api/updates/apply?harness=claude" },
    ]) {
      expect({ path: request.path, status: (await crossSite(request)).status })
        .toEqual({ path: request.path, status: 403 });
    }
    expect(box.read(".claude/settings.json")).toBeNull();
    expect(box.read(".claude/CLAUDE.md")).toBeNull();
    expect(box.calls("claude").some(call => call.args === "update")).toBe(false);
    expect(await server.json<object>(`/api/sessions/${sessionId}/alive`)).toEqual({ alive: true });
  });

  test("restart and rebuild also insist on a JSON body", async () => {
    for (const path of ["/api/server/restart", "/api/server/rebuild-web"]) {
      const res = await raw(port, { method: "POST", path, headers: { "Content-Type": "text/plain" }, body: "{}" });
      expect(res.status).toBe(415);
    }
  });
});

describe("WebSocket upgrades", () => {
  const paths = () => [`/ws/session/${sessionId}`, `/ws/chat/${chatId}`];

  test("the app's own page can attach", async () => {
    for (const path of paths()) {
      expect((await upgrade(port, path, { origin: `http://localhost:${port}` })).status).toBe(101);
    }
  });

  test("a cross-site page cannot, and no terminal is attached", async () => {
    await until(() => attachedClients() === "", "earlier clients to detach");
    for (const path of paths()) {
      expect((await upgrade(port, path, { origin: "https://evil.example" })).status).toBe(403);
      expect((await upgrade(port, path, { origin: "null" })).status).toBe(403);
    }
    expect(attachedClients()).toBe("");
  });

  test("a rebound hostname cannot, even with a matching Origin", async () => {
    for (const path of paths()) {
      const host = `evil.example:${port}`;
      expect((await upgrade(port, path, { host, origin: `http://${host}` })).status).toBe(403);
    }
  });

  test("an attach carries a live terminal both ways", async () => {
    const client = await openSocket(port, `/ws/session/${sessionId}`);
    await until(() => client.text().includes("fake claude ready"), "the session's screen");
    client.send({ type: "input", data: "typed-through-the-socket\r" });
    await until(() => client.text().includes("typed-through-the-socket"), "echoed input");
    client.close();
  });

  test("an unknown session or chat is not upgraded", async () => {
    expect((await upgrade(port, "/ws/session/cc-nope--x")).status).toBe(404);
    expect((await upgrade(port, "/ws/chat/chat-nope")).status).toBe(404);
  });

  test("a malformed escape in the path is a clean error", async () => {
    for (const path of ["/ws/session/%E0%A4%A", "/ws/chat/%", "/api/projects/%/tree"]) {
      const res = await upgrade(port, path);
      // Bun's development error page would hand out the server's source
      expect({ path, status: res.status, body: res.text })
        .toEqual({ path, status: 400, body: JSON.stringify({ error: "malformed URL" }) });
    }
  });
});

describe("tailnet", () => {
  test("this machine's tailnet name and IPs are served once Tailscale is up", async () => {
    const tail = await createSandbox();
    try {
      tail.write(".fake/tailscale.json", JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "Studio.tail1234.ts.net.", TailscaleIPs: ["100.64.0.7", "fd7a:115c:a1e0::7"] },
      }));
      const running = await tail.start({ listenAsDefaultPort: true });
      await until(async () => (await raw(running.port, { host: "100.64.0.7" })).status === 200, "tailnet hosts");
      expect((await raw(running.port, { host: "[fd7a:115c:a1e0::7]:443" })).status).toBe(200);
      expect((await raw(running.port, { host: "100.64.0.7", origin: "https://100.64.0.7" })).status).toBe(200);
      // only this machine's addresses, not the whole tailnet range
      expect((await raw(running.port, { host: "100.64.0.8" })).status).toBe(403);
      expect(tail.calls("tailscale").map(call => call.args)).toContain("serve --bg --https=443 4553");
    } finally {
      await tail.destroy();
    }
  });

  test("tailnet IPs are not trusted when Tailscale is down", async () => {
    expect((await raw(port, { host: "100.64.0.7" })).status).toBe(403);
  });
});
