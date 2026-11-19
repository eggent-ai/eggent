import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Where a view's sandbox proxy is served, and the key in its address.
 *
 * The proxy page is the outer of the two frames the spec asks a web host for:
 * it receives the view's HTML from the chat and writes it into an inner frame,
 * so the view runs under the proxy's Content-Security-Policy. The page is
 * served with no cookie (a sandboxed frame, or another origin, sends none), so
 * its address carries a key: the view's id and an expiry, signed with the
 * workspace's secret for this purpose only. The policy is looked up from the
 * stored view by that id - never taken from the address - so a view that
 * navigates its own proxy cannot loosen it.
 *
 * Two ways to isolate a view:
 * - No `EGGENT_MCP_APPS_ORIGIN` (self-hosting, the desktop app): the proxy
 *   comes from the workspace's own origin into a frame sandboxed *without*
 *   `allow-same-origin`, so it runs with an opaque origin - no cookies, no
 *   storage, no reach into the workspace.
 * - `EGGENT_MCP_APPS_ORIGIN=https://{id}.apps.example.test`: the proxy comes
 *   from that origin (`{id}` becomes a hash of the server's name, so two
 *   servers never share one) and keeps `allow-same-origin`, as the spec
 *   expects; apps that use storage need it. That origin must be a registrable
 *   domain of its own, not a sibling of the workspace's: under one registrable
 *   domain a frame is the same *site*, and `SameSite=Lax` cookies go along.
 */

/** `EGGENT_MCP_APPS=off` leaves views out: tools answer in text, as before. */
export function mcpAppsEnabled(): boolean {
  return process.env.EGGENT_MCP_APPS?.trim().toLowerCase() !== "off";
}

const TOKEN_TTL_MS = 12 * 60 * 60_000;
const PURPOSE = "eggent-mcp-app-sandbox-v1";

function key(): string {
  const base = process.env.EGGENT_AUTH_SECRET?.trim() || "eggent-default-auth-secret-change-me";
  return createHmac("sha256", base).update(PURPOSE).digest("hex");
}

function sign(payload: string): string {
  return createHmac("sha256", key()).update(payload).digest("base64url");
}

/** `host` is the chat's origin: the only window the proxy talks to. */
export function mintSandboxToken(viewId: string, host: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ v: viewId, h: host, e: now + TOKEN_TTL_MS })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function readSandboxToken(token: string, now = Date.now()): { viewId: string; host: string } | null {
  const [payload, signature] = String(token || "").split(".", 2);
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { v?: unknown; h?: unknown; e?: unknown };
    if (typeof parsed.v !== "string" || typeof parsed.h !== "string" || typeof parsed.e !== "number" || parsed.e <= now) return null;
    return { viewId: parsed.v, host: parsed.h };
  } catch {
    return null;
  }
}

/** The configured sandbox origin template, or null for the opaque-origin mode. */
export function sandboxOriginTemplate(): string | null {
  const raw = process.env.EGGENT_MCP_APPS_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.replace("{id}", "x"));
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
  } catch {
    return null;
  }
  return raw.replace(/\/$/, "");
}

/** The origin a server's views are served from, when there is one of their own. */
export function sandboxOriginFor(server: string): string | null {
  const template = sandboxOriginTemplate();
  if (!template) return null;
  const id = createHash("sha256").update(`mcp-app:${server}`).digest("hex").slice(0, 16);
  return template.replace("{id}", id);
}

export function sandboxUrl(viewId: string, server: string, host: string): { url: string; separateOrigin: boolean } {
  const path = `/api/mcp-apps/sandbox/${mintSandboxToken(viewId, host)}`;
  const origin = sandboxOriginFor(server);
  return origin ? { url: `${origin}${path}`, separateOrigin: true } : { url: path, separateOrigin: false };
}
