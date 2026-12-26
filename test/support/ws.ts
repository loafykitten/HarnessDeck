import { until } from "./sandbox";

/** A real WebSocket client that keeps everything it was sent. */
export async function openSocket(port: number, path: string, origin = `http://127.0.0.1:${port}`) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { origin } } as never);
  const messages: string[] = [];
  let closed: { code: number; reason: string } | null = null;
  socket.binaryType = "arraybuffer";
  socket.onmessage = event => messages.push(
    typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer));
  socket.onclose = event => { closed = { code: event.code, reason: event.reason }; };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error(`could not open ${path}`));
  });
  const events = () => messages.map(message => JSON.parse(message));
  return {
    socket,
    messages,
    text: () => messages.join(""),
    closed: () => closed,
    send: (message: unknown) => socket.send(typeof message === "string" ? message : JSON.stringify(message)),
    events,
    /** Wait for a JSON event (chat sockets). */
    event: (match: (event: any) => boolean, what = "event") => until(() => events().find(match), what),
    close: () => socket.close(),
  };
}
