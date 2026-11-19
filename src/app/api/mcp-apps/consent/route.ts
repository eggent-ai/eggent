import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/terminal/guard";
import { guardedView } from "@/lib/mcp-apps/route-helpers";
import { updateConsent } from "@/lib/mcp-apps/store";
import { MCP_UI_PERMISSIONS, type McpUiPermission } from "@/lib/mcp-apps/types";

/**
 * The person's answer for a view's server: a browser permission the view asked
 * for (camera, microphone, location, clipboard), or "always allow" for one of
 * its tools that changes something.
 *
 *   POST /api/mcp-apps/consent  { viewId, permission? | tool?, allow }
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const guarded = await guardedView(req, body?.viewId, true);
  if ("response" in guarded) return guarded.response;
  const permission = typeof body?.permission === "string" && MCP_UI_PERMISSIONS.includes(body.permission as McpUiPermission)
    ? (body.permission as McpUiPermission)
    : undefined;
  const tool = typeof body?.tool === "string" && body.tool.length <= 256 ? body.tool : undefined;
  if (!permission && !tool) return jsonError("bad-request", 400);
  await updateConsent(guarded.view.server, { ...(permission ? { permission } : {}), ...(tool ? { tool } : {}), allow: body?.allow === true });
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
