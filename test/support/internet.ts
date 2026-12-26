/** The fake internet: URL prefix → canned answer. Anything not listed here
    (or added by a test) is a violation, not an empty response. */
export interface FakeRoute {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Let the request through: for loopback ports a test opened itself. */
  pass?: boolean;
}

export const reply = (data: unknown, status = 200, headers: Record<string, string> = {}): FakeRoute =>
  ({ status, headers, body: typeof data === "string" ? data : JSON.stringify(data) });

/** Quiet, empty answers for every service the dashboard polls on its own. */
export function defaultRoutes(): Record<string, FakeRoute> {
  const nothing = reply("<rss></rss>");
  return {
    "https://api.anthropic.com/": reply({ error: "not signed in" }, 401),
    "https://status.anthropic.com/": reply({ incidents: [] }),
    "https://status.openai.com/": reply({ incidents: [] }),
    "https://status.moonshot.cn/": reply({ incidents: [] }),
    "https://openai.com/news/rss.xml": nothing,
    "https://simonwillison.net/": nothing,
    "https://hn.algolia.com/": reply({ hits: [] }),
    "https://huggingface.co/api/models": reply([]),
    "https://www.anthropic.com/sitemap.xml": nothing,
    "https://docs.z.ai/sitemap.xml": nothing,
    "https://api-docs.deepseek.com/sitemap.xml": nothing,
    "https://platform.moonshot.ai/docs/changelog": reply("<html></html>"),
    "https://storage.googleapis.com/claude-code-dist": reply("2.0.0"),
    "https://registry.npmjs.org/": reply({ version: "0.100.0" }),
  };
}
