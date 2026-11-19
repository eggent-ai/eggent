import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/terminal/guard";
import { chatOrigin, guardedView, viewPayload } from "@/lib/mcp-apps/route-helpers";

/**
 * A view as the chat draws it: the stored call, the HTML and its declared
 * policy, the sandbox proxy's signed address, what the person allowed.
 *
 *   GET /api/mcp-apps/views/<viewId>
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const guarded = await guardedView(req, id, false);
  if ("response" in guarded) return guarded.response;
  const payload = await viewPayload(guarded.view, chatOrigin(req));
  if (!payload) return jsonError("not-found", 404);
  return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
}
