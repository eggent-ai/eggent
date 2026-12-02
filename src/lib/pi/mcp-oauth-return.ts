import type { AgentSession, InlineExtension } from "@earendil-works/pi-coding-agent";
import { mcpOAuthRedirectUri, rememberMcpSignIn, returningSignInText, returningState } from "@/lib/mcp/oauth-return";

/**
 * A sign-in the adapter starts with our redirect is remembered for the chat
 * that started it, and the adapter's own instruction ("open this, then paste
 * the redirect URL back") is replaced: the person comes back to the workspace
 * and /api/mcp/oauth/callback finishes it (lib/mcp/oauth-return.ts).
 *
 * The adapter's own `mcp({ action: "install", url })` adds a server with no
 * redirect and starts its sign-in at once, so on a hosted workspace the person
 * was sent back to a dead 127.0.0.1. Where we have a return address it is
 * turned back to upsert_mcp_server, which writes the server with it.
 */
export function installRedirectReason(input: unknown, redirectUri = mcpOAuthRedirectUri()): string | null {
  if (!redirectUri || !input || typeof input !== "object") return null;
  const params = input as { action?: unknown; url?: unknown; server?: unknown };
  if (params.action !== "install") return null;
  const url = typeof params.url === "string" ? params.url : "";
  const id = typeof params.server === "string" && params.server.trim() ? params.server.trim() : "<short-name>";
  return [
    "Not done: in this workspace an MCP server is added with upsert_mcp_server, not mcp({ action: \"install\" }), so that its sign-in returns to the workspace instead of a dead 127.0.0.1 page.",
    `Call upsert_mcp_server with transport "http", id "${id}"${url ? `, url "${url}"` : ""}, then mcp({ connect: "${id}" }). If it needs a sign-in, give the person the link it returns.`,
  ].join("\n");
}

export function createMcpOAuthReturnExtension(chatId: string, getSession?: () => AgentSession | null): InlineExtension {
  return {
    name: "eggent-mcp-oauth-return",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (event.toolName !== "mcp") return undefined;
        const reason = installRedirectReason(event.input);
        return reason ? { block: true, reason } : undefined;
      });
      pi.on("tool_result", (event) => {
        if (event.toolName !== "mcp" || event.isError) return undefined;
        const details = (event as { details?: unknown }).details as Record<string, unknown> | undefined;
        if (details?.mode !== "auth-start") return undefined;
        const url = details.authorizationUrl;
        const server = details.server;
        if (typeof url !== "string" || typeof server !== "string") return undefined;
        const state = returningState(url);
        if (!state) return undefined;
        rememberMcpSignIn(state, chatId, server, getSession?.() ?? null);
        return { content: [{ type: "text", text: returningSignInText(server, url) }] };
      });
    },
  };
}
