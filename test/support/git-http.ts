/** A local git host (smart HTTP via `git http-backend`), so installing a skill
    from a git URL runs a real clone without the internet. */
export function gitHost(root: string, env: Record<string, string>) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const cgi = Bun.spawn(["git", "http-backend"], {
        env: {
          ...env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
          HTTP_GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
        },
        stdin: body,
        stdout: "pipe",
        stderr: "ignore",
      });
      const output = Buffer.from(await new Response(cgi.stdout).arrayBuffer());
      const split = output.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const [name, value] = line.split(": ", 2);
        if (name.toLowerCase() === "status") status = parseInt(value, 10);
        else headers.set(name, value);
      }
      return new Response(output.subarray(split + 4), { status, headers });
    },
  });
}
