import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { rememberMcpSignIn, returningSignInText, returningState } from "@/lib/mcp/oauth-return";

/**
 * A sign-in the adapter starts with our redirect is remembered for the chat
 * that started it, and the adapter's own instruction ("open this, then paste
 * the redirect URL back") is replaced: the person comes back to the workspace
 * and /api/mcp/oauth/callback finishes it (lib/mcp/oauth-return.ts).
 */
export function createMcpOAuthReturnExtension(chatId: string): InlineExtension {
  return {
    name: "eggent-mcp-oauth-return",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_result", (event) => {
        if (event.toolName !== "mcp" || event.isError) return undefined;
        const details = (event as { details?: unknown }).details as Record<string, unknown> | undefined;
        if (details?.mode !== "auth-start") return undefined;
        const url = details.authorizationUrl;
        const server = details.server;
        if (typeof url !== "string" || typeof server !== "string") return undefined;
        const state = returningState(url);
        if (!state) return undefined;
        rememberMcpSignIn(state, chatId, server);
        return { content: [{ type: "text", text: returningSignInText(server, url) }] };
      });
    },
  };
}
