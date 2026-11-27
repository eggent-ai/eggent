import type { NextRequest } from "next/server";
import { checkTerminalRequest, guardStatus, jsonError } from "@/lib/terminal/guard";
import { readResource } from "@/lib/mcp-apps/store";

/**
 * A view's page by its content hash, for the chat's code to hand to the
 * sandbox:
 *
 *   GET /api/mcp-apps/resources/<sha256>
 *
 * The address names the content, so the browser may keep it for good: a chat
 * with many views of one server downloads the page once, not once per view.
 * Answered as JSON, never as a page of this site.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ sha: string }> }) {
  const failure = await checkTerminalRequest(req, { write: false });
  if (failure) return jsonError(failure, guardStatus(failure));
  const { sha } = await params;
  const resource = await readResource(sha);
  if (!resource) return jsonError("not-found", 404);
  return new Response(JSON.stringify({ html: resource.html }), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
