import { createHash } from "node:crypto";

/**
 * One OAuth token refresh per refresh token, for the whole process.
 *
 * Two copies of pi-mcp-adapter talk to one MCP server from this process: the
 * agent's session (loaded by pi) and the workspace's own connection for
 * interactive views (lib/mcp-apps/connection.ts). They share the token store
 * but not memory, so when the access token expired both refreshed at once with
 * the same refresh token, 23 ms apart. A server that rotates refresh tokens
 * treats the second use as theft and revokes the whole grant (seen live:
 * the server answered "Re-authentication required").
 *
 * Both copies send the refresh through `globalThis.fetch` (the MCP SDK's token
 * request, through the adapter's OAuth fetch, which reads it at call time). So
 * the one place they meet is here: a `grant_type=refresh_token` POST is sent
 * once, a second one with the same token while the first is in flight waits for
 * it, and one within two minutes after it gets the same answer instead of going
 * out again. Both copies then save the same new tokens. Failures are not kept:
 * the next try goes out.
 */

const KEEP_MS = 2 * 60_000;
const MARK = Symbol.for("eggent.mcpRefreshGuard");

type Kept = { status: number; statusText: string; headers: [string, string][]; body: string; at: number };

type Guarded = typeof fetch & { [MARK]?: true };

function refreshTokenOf(body: unknown): string | null {
  let params: URLSearchParams | null = null;
  if (body instanceof URLSearchParams) params = body;
  else if (typeof body === "string" && body.includes("grant_type=")) params = new URLSearchParams(body);
  if (!params || params.get("grant_type") !== "refresh_token") return null;
  return params.get("refresh_token");
}

function answer(kept: Kept): Response {
  return new Response(kept.body, { status: kept.status, statusText: kept.statusText, headers: kept.headers });
}

export function installMcpRefreshGuard(): void {
  // Only test:mcp-refresh turns it off, to show the race it prevents.
  if (process.env.EGGENT_TEST_NO_REFRESH_GUARD === "1") return;
  const current = globalThis.fetch as Guarded | undefined;
  if (!current || current[MARK]) return;
  const original = current.bind(globalThis);
  const inflight = new Map<string, Promise<Kept>>();
  const recent = new Map<string, Kept>();

  const guarded = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "POST") return original(input, init);
    let body: unknown = init?.body;
    if (body === undefined && input instanceof Request) body = await input.clone().text().catch(() => undefined);
    const token = refreshTokenOf(body);
    if (!token) return original(input, init);

    const url = input instanceof Request ? input.url : String(input);
    const key = createHash("sha256").update(`${url}\u0000${token}`).digest("hex");
    const now = Date.now();
    for (const [name, kept] of recent) if (now - kept.at > KEEP_MS) recent.delete(name);
    const done = recent.get(key);
    if (done) return answer(done);
    const running = inflight.get(key);
    if (running) return answer(await running);

    const sending = (async () => {
      const response = await original(input, init);
      const kept: Kept = {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers.entries()],
        body: await response.text(),
        at: Date.now(),
      };
      if (response.ok) recent.set(key, kept);
      return kept;
    })();
    inflight.set(key, sending);
    try {
      return answer(await sending);
    } finally {
      inflight.delete(key);
    }
  }) as Guarded;
  guarded[MARK] = true;
  globalThis.fetch = guarded;
}
