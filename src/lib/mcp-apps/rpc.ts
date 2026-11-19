import { appCallTool, appReadResource, appTools, McpAppConnectionError } from "@/lib/mcp-apps/connection";
import { decideAppToolCall } from "@/lib/mcp-apps/policy";
import { serverConsent } from "@/lib/mcp-apps/store";
import type { McpAppView } from "@/lib/mcp-apps/types";

/**
 * What a view asks of its MCP server, after the chat has passed it on:
 * `tools/call` and `resources/read`, always to the server the view came from
 * (taken from the stored view - the request cannot name another), with the
 * visibility and confirmation rules of policy.ts. Anything else is refused.
 */

export type RpcOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: number; message: string; reason?: string };

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const REFUSED = -32000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export async function handleViewRequest(view: McpAppView, method: unknown, params: unknown, options: { confirmed?: boolean } = {}): Promise<RpcOutcome> {
  try {
    if (method === "tools/call") {
      const p = record(params);
      const args = record(p.arguments);
      const [tools, consent] = await Promise.all([appTools(view.scope, view.server), serverConsent(view.server)]);
      const decision = decideAppToolCall({ tools, name: p.name, confirmed: options.confirmed === true, alwaysAllowed: consent.tools });
      if (!decision.ok) return { ok: false, code: decision.code === "not-found" ? INVALID_PARAMS : REFUSED, message: decision.message, reason: decision.code };
      console.info(`[mcp-apps] view ${view.viewId} called ${view.server}/${decision.tool.name}`);
      return { ok: true, result: await appCallTool(view.scope, view.server, decision.tool.name, args) };
    }
    if (method === "resources/read") {
      const uri = record(params).uri;
      if (typeof uri !== "string" || !uri) return { ok: false, code: INVALID_PARAMS, message: "A resource read needs a uri." };
      return { ok: true, result: await appReadResource(view.scope, view.server, uri) };
    }
    return { ok: false, code: METHOD_NOT_FOUND, message: `Method not found: ${String(method)}` };
  } catch (error) {
    if (error instanceof McpAppConnectionError) return { ok: false, code: REFUSED, message: error.message, reason: error.code };
    return { ok: false, code: REFUSED, message: error instanceof Error ? error.message : String(error) };
  }
}
