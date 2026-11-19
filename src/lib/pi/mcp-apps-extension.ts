import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { captureMcpApp, MCP_APP_DETAILS_KEY, rawToolResult, uiToolCall, withoutLocalViewerLine } from "@/lib/mcp-apps/capture";

/**
 * An MCP tool with a view (MCP Apps): when its call ends, the view is kept for
 * the chat (lib/mcp-apps/capture.ts) and the result says where it went.
 *
 * The adapter ends such a result with a line about its own local window
 * ("Open manually: http://127.0.0.1:..."). That line is replaced with one the
 * model can act on - the view is in front of the person in the chat - and the
 * view's reference rides in the details, where the chat runner picks it up.
 * A view that cannot be kept changes nothing: the answer is the text it was.
 */
const SHOWN = "The person sees this result as an interactive view in the chat, and can work in it.";

export function createMcpAppsExtension(options: { chatId: string; scope: string }): InlineExtension {
  return {
    name: "eggent-mcp-apps",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_result", async (event) => {
        if (event.isError) return undefined;
        const details = (event as { details?: unknown }).details;
        const call = uiToolCall(event.toolName, (event as { input?: unknown }).input, details);
        if (!call) return undefined;
        const content = (event.content ?? []).map((block) =>
          block.type === "text" ? { ...block, text: withoutLocalViewerLine(block.text) } : block
        );
        let ref = null;
        try {
          ref = await captureMcpApp({
            chatId: options.chatId,
            scope: options.scope,
            toolCallId: event.toolCallId,
            call,
            result: await rawToolResult(details, event.content),
          });
        } catch (error) {
          console.warn(`[mcp-apps] no view for ${call.server}/${call.tool}:`, error instanceof Error ? error.message : error);
        }
        if (!ref) return { content };
        const last = content.length - 1;
        const said = last >= 0 && content[last].type === "text"
          ? content.map((block, index) => (index === last && block.type === "text" ? { ...block, text: `${block.text}\n\n${SHOWN}` } : block))
          : [...content, { type: "text" as const, text: SHOWN }];
        return {
          content: said,
          details: { ...(details as Record<string, unknown>), uiUrl: undefined, [MCP_APP_DETAILS_KEY]: ref },
        };
      });
    },
  };
}
