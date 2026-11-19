import type { NextRequest } from "next/server";
import { guardedView } from "@/lib/mcp-apps/route-helpers";
import { handleViewRequest } from "@/lib/mcp-apps/rpc";

/**
 * A view's request to its MCP server, passed on by the chat:
 *
 *   POST /api/mcp-apps/rpc  { viewId, method: "tools/call" | "resources/read", params, confirmed? }
 *   -> { result } | { error: { code, message, reason? } }
 *
 * `confirmed` is the person's yes on the card, for a tool that changes
 * something (lib/mcp-apps/policy.ts).
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const guarded = await guardedView(req, body?.viewId, true);
  if ("response" in guarded) return guarded.response;
  const outcome = await handleViewRequest(guarded.view, body?.method, body?.params, { confirmed: body?.confirmed === true });
  const headers = { "Cache-Control": "no-store" };
  if (outcome.ok) return Response.json({ result: outcome.result }, { headers });
  return Response.json({ error: { code: outcome.code, message: outcome.message, ...(outcome.reason ? { reason: outcome.reason } : {}) } }, { headers });
}
