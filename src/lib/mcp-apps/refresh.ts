import { appReadResource } from "@/lib/mcp-apps/connection";
import { decodeHtml } from "@/lib/mcp-apps/capture";
import { cleanResourceMeta } from "@/lib/mcp-apps/csp";
import { saveResource, saveView } from "@/lib/mcp-apps/store";
import { MCP_APP_MIME, type McpAppView } from "@/lib/mcp-apps/types";

/**
 * A view keeps the page its server had when the call was made; a server that
 * ships a new page would leave every older card on the old one. When a chat
 * draws a view, the server is asked again for that page (once per server and
 * page every few minutes, shared by every card that asks meanwhile) and the
 * view moves to it. A server that does not answer in time, or answers with
 * something that is not a view, leaves the view on the page it has.
 */

const FRESH_FOR_MS = 5 * 60 * 1000;
const WAIT_MS = 3000;
const MAX_HTML_BYTES = 5 * 1024 * 1024;

type Look = { at: number; sha: Promise<string | null> };

function looks(): Map<string, Look> {
  const holder = globalThis as typeof globalThis & { __eggentMcpAppLooks?: Map<string, Look> };
  holder.__eggentMcpAppLooks ??= new Map();
  return holder.__eggentMcpAppLooks;
}

async function readCurrent(scope: string, server: string, uri: string): Promise<string | null> {
  const read = await appReadResource(scope, server, uri);
  const contents = (read.contents ?? []).filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
  const content = contents.find((entry) => entry.uri === uri) ?? contents[0];
  if (!content) return null;
  const mime = typeof content.mimeType === "string" ? content.mimeType.replace(/\s+/g, "").toLowerCase() : "";
  if (mime !== MCP_APP_MIME) return null;
  const html = decodeHtml(content);
  if (!html || Buffer.byteLength(html) > MAX_HTML_BYTES) return null;
  return saveResource({ uri, html, meta: cleanResourceMeta(content._meta) });
}

/** The server's current page for this view, or null when it could not be had. */
export function currentResource(scope: string, server: string, uri: string, now = Date.now()): Promise<string | null> {
  const key = JSON.stringify([scope, server, uri]);
  const known = looks().get(key);
  if (known && now - known.at < FRESH_FOR_MS) return known.sha;
  const sha = readCurrent(scope, server, uri).catch(() => null);
  looks().set(key, { at: now, sha });
  return sha;
}

export async function refreshedView(view: McpAppView, now = Date.now()): Promise<McpAppView> {
  if (process.env.EGGENT_MCP_APPS_REFRESH === "0") return view;
  const timer = new Promise<null>((resolve) => setTimeout(() => resolve(null), WAIT_MS).unref?.());
  const sha = await Promise.race([currentResource(view.scope, view.server, view.resourceUri, now), timer]);
  if (!sha || sha === view.resource) return view;
  const moved = { ...view, resource: sha };
  await saveView(moved).catch(() => {});
  return moved;
}
