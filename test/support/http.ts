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
