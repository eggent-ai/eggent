import type { NextRequest } from "next/server";
import { guardedView } from "@/lib/mcp-apps/route-helpers";
import { contextText } from "@/lib/mcp-apps/context-note";
import { saveViewContext } from "@/lib/mcp-apps/store";

/**
 * What a view tells the model (`ui/update-model-context`): the latest per view,
 * kept beside the chat and put into the following turns' prompt - never stored
 * as the person's words.
 *
 *   POST /api/mcp-apps/context  { viewId, content?, structuredContent? }
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const guarded = await guardedView(req, body?.viewId, true);
  if ("response" in guarded) return guarded.response;
  const { view } = guarded;
  const text = contextText(body?.content, body?.structuredContent);
  await saveViewContext(view.chatId, view.viewId, text ? { server: view.server, tool: view.tool.name, text, updatedAt: new Date().toISOString() } : null);
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
