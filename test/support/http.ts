/** Raw requests, so a test controls every byte of Host and Origin — the things
    the guard trusts, and that fetch() may rewrite. */
import { connect } from "node:net";

export interface RawRequest {
  method?: string;
  path?: string;
  /** null omits the header; default is the loopback host. */
  host?: string | null;
  origin?: string;
  headers?: Record<string, string>;
  body?: string;
  version?: "1.0" | "1.1";
}

export function raw(port: number, request: RawRequest = {}): Promise<{ status: number; text: string }> {
  const { method = "GET", path = "/api/harnesses", version = "1.1", body = "" } = request;
  const headers: string[] = [];
  if (request.host !== null) headers.push(`Host: ${request.host ?? `localhost:${port}`}`);
  if (request.origin !== undefined) headers.push(`Origin: ${request.origin}`);
  for (const [name, value] of Object.entries(request.headers ?? {})) headers.push(`${name}: ${value}`);
  if (body) headers.push(`Content-Length: ${Buffer.byteLength(body)}`);
  if (!request.headers?.Upgrade) headers.push("Connection: close");

  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`${method} ${path} HTTP/${version}\r\n${headers.join("\r\n")}\r\n\r\n${body}`);
    });
    let data = "";
    const done = () => {
      const status = Number(data.match(/^HTTP\/\d\.\d (\d{3})/)?.[1] ?? 0);
      socket.destroy();
      resolve({ status, text: data.slice(data.indexOf("\r\n\r\n") + 4) });
    };
    socket.setTimeout(5_000, () => reject(new Error("raw request timed out")));
    socket.on("data", chunk => {
      data += chunk;
      const end = data.indexOf("\r\n\r\n");
      if (end === -1) return;
      // Upgrade requests keep the connection open whatever the answer, so
      // don't wait for the server to close it.
      const length = data.slice(0, end).match(/content-length: (\d+)/i)?.[1];
      if (data.startsWith("HTTP/1.1 101")
        || (length !== undefined && Buffer.byteLength(data.slice(end + 4)) >= Number(length))) done();
    });
    socket.on("end", done);
    socket.on("error", reject);
  });
}

/** A WebSocket handshake as a browser (or an attacker) would send it. */
export function upgrade(port: number, path: string, request: RawRequest = {}) {
  return raw(port, {
    ...request,
    path,
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...request.headers,
    },
  });
}

/** Requests sent one after another over a single connection, the way a browser
    reuses it. Resolves with each response's status. */
export function keepAlive(port: number) {
  const socket = connect(port, "127.0.0.1");
  let data = Buffer.alloc(0);
  let wake = () => {};
  socket.on("data", (chunk: Buffer) => { data = Buffer.concat([data, chunk]); wake(); });
  socket.on("error", () => wake());
  socket.on("close", () => wake());
  const response = async (): Promise<number> => {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const end = data.indexOf("\r\n\r\n");
      if (end !== -1) {
        const head = data.subarray(0, end).toString();
        const total = end + 4 + Number(head.match(/content-length: (\d+)/i)?.[1] ?? 0);
        if (data.length >= total) {
          data = data.subarray(total);
          return Number(head.split(" ")[1]);
        }
      }
      if (socket.destroyed) throw new Error("the server closed the connection");
      if (Date.now() > deadline) throw new Error("no response on this connection");
      await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 100); });
    }
  };
  const write = (method: string, path: string, type?: string, length?: number) => {
    const headers = [`Host: localhost:${port}`];
    if (type) headers.push(`Content-Type: ${type}`);
    if (length !== undefined) headers.push(`Content-Length: ${length}`);
    socket.write(`${method} ${path} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
  };
  return {
    async get(path: string): Promise<number> {
      write("GET", path);
      return response();
    },
    /** POSTs half the body, gives the server a moment to answer too soon, then
        sends the rest. */
    async upload(path: string, type: string, body: Uint8Array) {
      write("POST", path, type, body.length);
      socket.write(body.subarray(0, body.length / 2));
      await Bun.sleep(250);
      const answeredEarly = data.length > 0;
      socket.write(body.subarray(body.length / 2));
      return { answeredEarly, status: await response() };
    },
    close: () => socket.destroy(),
  };
}
