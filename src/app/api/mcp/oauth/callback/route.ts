import { NextRequest } from "next/server";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { getServerTranslator } from "@/i18n/server";
import { chatPath } from "@/lib/dashboard-routes";
import { mcpOAuthRedirectUri, sessionForSignIn, takeMcpSignIn } from "@/lib/mcp/oauth-return";
import { appServerDescription } from "@/lib/mcp-apps/connection";
import { serverAbout } from "@/lib/mcp/server-about";
import { getChat, saveChat } from "@/lib/storage/chat-store";

export const dynamic = "force-dynamic";

/**
 * GET /api/mcp/oauth/callback?code=...&state=...
 *
 * Where a provider returns the person after they allowed an MCP server access
 * (lib/mcp/oauth-return.ts). The sign-in is finished in the session that
 * started it - the adapter holds what the code is exchanged with - and the chat
 * is told, so nobody copies an address anywhere. Behind the workspace's own
 * sign-in like every other route; the state is single-use and names the chat.
 */
export async function GET(req: NextRequest) {
  const t = await getServerTranslator(req.headers.get("accept-language"));
  const params = req.nextUrl.searchParams;
  const state = params.get("state") ?? "";
  const pending = state ? takeMcpSignIn(state) : null;
  if (!pending) return page(t("mcp.oauth.title"), t("mcp.oauth.expired"), null, t("mcp.oauth.back"));

  const back = chatPath(pending.chatId);
  const providerError = params.get("error");
  if (providerError) {
    const detail = params.get("error_description") || providerError;
    return page(t("mcp.oauth.title"), t("mcp.oauth.denied", { server: pending.server, detail }), back, t("mcp.oauth.back"));
  }

  const session = sessionForSignIn(pending);
  const tool = session?.getToolDefinition("mcp");
  if (!session || !tool) return page(t("mcp.oauth.title"), t("mcp.oauth.expired"), back, t("mcp.oauth.back"));

  // The address the provider sent the browser to, as the adapter expects it:
  // behind the proxy the request's own host is the container's.
  const redirectUrl = `${mcpOAuthRedirectUri() ?? req.nextUrl.origin + req.nextUrl.pathname}${req.nextUrl.search}`;
  let authenticated = false;
  let said = "";
  try {
    const result = await (tool.execute as (...args: unknown[]) => Promise<{ content?: Array<{ text?: string }>; details?: Record<string, unknown> }>)(
      `eggent-oauth-${crypto.randomUUID()}`,
      { action: "auth-complete", server: pending.server, args: { redirectUrl } },
      undefined,
      undefined,
      undefined
    );
    authenticated = result?.details?.authenticated === true;
    said = (result?.content ?? []).map((part) => part.text ?? "").join(" ").trim();
  } catch (error) {
    said = error instanceof Error ? error.message : String(error);
  }

  if (!authenticated) {
    console.warn(`[mcp] sign-in for ${pending.server} did not finish: ${said.slice(0, 300)}`);
    return page(t("mcp.oauth.title"), t("mcp.oauth.failed", { server: pending.server }), back, t("mcp.oauth.back"));
  }

  const about = await aboutTheServer(pending.chatId, pending.server);
  const text = about
    ? t("mcp.oauth.connectedAbout", { server: pending.server, about })
    : t("mcp.oauth.connected", { server: pending.server });
  await tellTheChat(pending.chatId, pending.server, text, session);
  return new Response(null, { status: 303, headers: { Location: back, "Cache-Control": "no-store" } });
}

/**
 * The server's own line about what it does, read over the workspace's own
 * connection (the one MCP views use) with the tokens just stored. Bounded, so
 * a slow server only costs the generic wording, never the redirect.
 */
async function aboutTheServer(chatId: string, server: string): Promise<string | null> {
  try {
    const chat = await getChat(chatId);
    const scope = chat?.projectId || "none";
    const description = await Promise.race([
      appServerDescription(scope, server),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ABOUT_WAIT_MS).unref?.()),
    ]);
    return serverAbout(description);
  } catch (error) {
    console.warn(`[mcp] could not read what ${server} is for:`, error instanceof Error ? error.message : error);
    return null;
  }
}

const ABOUT_WAIT_MS = 4000;

async function tellTheChat(chatId: string, server: string, text: string, session: AgentSession) {
  // The agent hears it in its own context, so "go on" is understood.
  try {
    session.sessionManager.appendCustomMessageEntry(
      "eggent-mcp-oauth",
      `Sign-in for MCP server "${server}" finished; it is ready to use. Connect it with mcp({ connect: "${server}" }) and carry on with the work the sign-in interrupted, without asking again what was already said. The chat has already told the person: "${text}" - do not say it again. If they only write "carry on" and nothing was in progress, ask in one line what they want done with it.`,
      true,
      undefined
    );
  } catch (error) {
    console.warn("[mcp] could not note the sign-in in the agent's context:", error);
  }
  // And the person sees it in the chat they come back to.
  try {
    const chat = await getChat(chatId);
    if (!chat) return;
    const now = new Date().toISOString();
    chat.messages.push({ id: crypto.randomUUID(), role: "assistant", content: text, createdAt: now });
    chat.updatedAt = now;
    await saveChat(chat);
  } catch (error) {
    console.warn("[mcp] could not tell the chat about the sign-in:", error);
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function page(title: string, message: string, back: string | null, backLabel: string): Response {
  const link = back ?? "/dashboard";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:15px/1.5 system-ui,sans-serif;background:#fafafa;color:#111}main{max-width:28rem;margin:1rem;padding:1.5rem;border:1px solid #e5e5e5;border-radius:12px;background:#fff}h1{font-size:1.1rem;margin:0 0 .5rem}a{color:inherit}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}main{background:#1a1a1a;border-color:#333}}</style>
</head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(backLabel)}</a></p></main></body></html>`;
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
