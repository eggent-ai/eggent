import type { NextRequest } from "next/server";
import { checkTerminalRequest, guardStatus, jsonError } from "@/lib/terminal/guard";
import { requestedPermissions } from "@/lib/mcp-apps/csp";
import { sandboxUrl } from "@/lib/mcp-apps/sandbox";
import { refreshedView } from "@/lib/mcp-apps/refresh";
import { isAppId, readResource, readView, serverConsent } from "@/lib/mcp-apps/store";
import type { McpAppView, McpAppViewPayloadMeta } from "@/lib/mcp-apps/types";

/**
 * Every view route asks what the terminal's routes ask: a signed-in person
 * past the stock login, on this site, and JSON for anything that writes. A
 * view's own requests reach these only through the chat's code (the view runs
 * in a frame with no cookie and no origin of ours).
 */
export async function guardedView(
  req: NextRequest,
  viewId: unknown,
  write: boolean
): Promise<{ view: McpAppView } | { response: Response }> {
  const failure = await checkTerminalRequest(req, { write });
  if (failure) return { response: jsonError(failure, guardStatus(failure)) };
  if (!isAppId(viewId)) return { response: jsonError("not-found", 404) };
  const view = await readView(viewId);
  if (!view) return { response: jsonError("not-found", 404) };
  return { view };
}

export function chatOrigin(req: NextRequest): string {
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host;
  const proto = req.headers.get("x-forwarded-proto") || req.nextUrl.protocol.replace(/:$/, "");
  return `${proto.split(",")[0].trim()}://${host.split(",")[0].trim()}`;
}

/**
 * What the chat needs to draw a view, without the page itself: the HTML is
 * the same for every call of a server (often megabytes), so the chat fetches
 * it once by its hash from /api/mcp-apps/resources/<sha> and the browser
 * keeps it. The view is first brought up to the server's current page.
 */
export async function viewPayload(stored: McpAppView, origin: string): Promise<McpAppViewPayloadMeta | null> {
  const view = await refreshedView(stored);
  const resource = await readResource(view.resource);
  if (!resource) return null;
  const consent = await serverConsent(view.server);
  const { url, separateOrigin } = sandboxUrl(view.viewId, view.server, origin);
  const rest: Omit<McpAppView, "resource"> & { resource?: string } = { ...view };
  delete rest.resource;
  return {
    view: rest,
    resource: view.resource,
    meta: resource.meta,
    sandboxUrl: url,
    separateOrigin,
    granted: consent.permissions.filter((name) => requestedPermissions(resource.meta).includes(name)),
    alwaysAllowed: consent.tools,
  };
}
