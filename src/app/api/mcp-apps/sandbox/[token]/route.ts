import type { NextRequest } from "next/server";
import { proxyPageHeaders, proxyPageHtml } from "@/lib/mcp-apps/proxy-page";
import { readSandboxToken, sandboxOriginFor } from "@/lib/mcp-apps/sandbox";
import { readResource, readView } from "@/lib/mcp-apps/store";

/**
 * A view's sandbox proxy page (lib/mcp-apps/proxy-page.ts):
 *
 *   GET /api/mcp-apps/sandbox/<token>
 *
 * No session: the frame sends no cookie. The signed token names the view and
 * the chat's origin; the policy comes from the stored resource, never from the
 * address. With a sandbox origin configured, the page is served only on the
 * origin that belongs to the view's server.
 */
function plain(text: string, status: number): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const claim = readSandboxToken(token);
  if (!claim) return plain("This view has expired. Open the chat again.", 403);
  const view = await readView(claim.viewId);
  if (!view) return plain("Not found.", 404);
  const resource = await readResource(view.resource);
  if (!resource) return plain("Not found.", 404);
  const origin = sandboxOriginFor(view.server);
  if (origin) {
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "";
    if (new URL(origin).host !== host) return plain("Not found.", 404);
  }
  return new Response(proxyPageHtml(claim.host, Boolean(origin)), { headers: proxyPageHeaders(resource.meta, claim.host) });
}
