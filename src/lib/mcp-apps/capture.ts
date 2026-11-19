import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { appReadResource, appTools } from "@/lib/mcp-apps/connection";
import { cleanResourceMeta } from "@/lib/mcp-apps/csp";
import { toolResourceUri, toolTitle } from "@/lib/mcp-apps/policy";
import { saveResource, saveView } from "@/lib/mcp-apps/store";
import { MCP_APP_MIME, type McpAppRef, type McpCallToolResult } from "@/lib/mcp-apps/types";

/**
 * From a finished MCP tool call to a view in the chat.
 *
 * pi-mcp-adapter marks the result of a tool that has a view: its details carry
 * the server, the tool and `uiViewer`/`uiUrl` (its own local viewer, which we
 * keep switched off with MCP_UI_VIEWER=none). The raw MCP result is in
 * `details.mcpResult` - or, past 16 KB, in the file it names. We ask our own
 * connection for the tool's definition and its `ui://` resource, keep both,
 * and hand back a small reference for the chat to keep.
 */

const MAX_HTML_BYTES = 5 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export interface UiToolCall {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

/** The server, tool and arguments of a call the adapter says has a view, or null. */
export function uiToolCall(toolName: string, input: unknown, details: unknown): UiToolCall | null {
  const d = record(details);
  if (!d) return null;
  if (!("uiViewer" in d) && !("uiUrl" in d) && !("uiOpen" in d)) return null;
  if (d.error) return null;
  const server = typeof d.server === "string" ? d.server : null;
  const tool = typeof d.tool === "string" ? d.tool : null;
  if (!server || !tool) return null;
  const given = record(input) ?? {};
  // Through the proxy tool the arguments sit under `args`; a direct tool's input is them.
  const args = toolName === "mcp" ? record(given.args) ?? {} : given;
  return { server, tool, args };
}

/** The raw result the adapter kept, read back from its spill file when it was too big for details. */
export async function rawToolResult(details: unknown, fallbackContent: unknown): Promise<McpCallToolResult> {
  const d = record(details);
  const raw = record(d?.mcpResult);
  if (raw && Array.isArray(raw.content)) return raw as McpCallToolResult;
  const spilled = typeof raw?.fullResultPath === "string" ? raw.fullResultPath : null;
  if (spilled) {
    try {
      const parsed = record(JSON.parse(await fs.readFile(spilled, "utf-8")));
      if (parsed && Array.isArray(parsed.content)) return parsed as McpCallToolResult;
    } catch {
      // fall through to what the model saw
    }
  }
  return { content: Array.isArray(fallbackContent) ? fallbackContent : [] };
}

/** The adapter's own sentence about its local window, which nobody here can open. */
const LOCAL_VIEWER_LINE = /\n*(?:MCP UI window was suppressed\.|Updated the suppressed MCP UI session\.|Interactive UI is open\.[^\n]*|Updated the open UI\.|Interactive UI was unavailable;[^\n]*)(?: Open manually: \S+)?\s*$/;

export function withoutLocalViewerLine(text: string): string {
  return text.replace(LOCAL_VIEWER_LINE, "");
}

export function decodeHtml(content: Record<string, unknown>): string | null {
  if (typeof content.text === "string") return content.text;
  if (typeof content.blob === "string") {
    try {
      return Buffer.from(content.blob, "base64").toString("utf-8");
    } catch {
      return null;
    }
  }
  return null;
}

export interface CaptureInput {
  chatId: string;
  scope: string;
  toolCallId: string;
  call: UiToolCall;
  result: McpCallToolResult | null;
  cancelled?: string;
}

/** Keeps the view of a call and returns what the chat keeps, or null when there is none to draw. */
export async function captureMcpApp(input: CaptureInput): Promise<McpAppRef | null> {
  const { call } = input;
  const tools = await appTools(input.scope, call.server);
  const tool = tools.find((entry) => entry.name === call.tool);
  if (!tool) return null;
  const uri = toolResourceUri(tool);
  if (!uri) return null;
  const read = await appReadResource(input.scope, call.server, uri);
  const contents = (read.contents ?? []).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const content = contents.find((entry) => entry.uri === uri) ?? contents[0];
  if (!content) return null;
  const mime = typeof content.mimeType === "string" ? content.mimeType.replace(/\s+/g, "").toLowerCase() : "";
  if (mime !== MCP_APP_MIME) return null;
  const html = decodeHtml(content);
  if (!html || Buffer.byteLength(html) > MAX_HTML_BYTES) return null;
  const meta = cleanResourceMeta(content._meta);
  const sha = await saveResource({ uri, html, meta });
  const viewId = randomUUID();
  await saveView({
    viewId,
    chatId: input.chatId,
    scope: input.scope,
    server: call.server,
    toolCallId: input.toolCallId,
    tool,
    resourceUri: uri,
    resource: sha,
    args: call.args,
    result: input.result,
    ...(input.cancelled ? { cancelled: input.cancelled } : {}),
    createdAt: new Date().toISOString(),
  });
  return {
    viewId,
    toolCallId: input.toolCallId,
    server: call.server,
    tool: call.tool,
    title: toolTitle(tool),
    ...(meta.prefersBorder !== undefined ? { prefersBorder: meta.prefersBorder } : {}),
    ...(input.cancelled ? { cancelled: true } : {}),
  };
}

/** Where a tool result carries the view Eggent kept for it. */
export const MCP_APP_DETAILS_KEY = "eggentMcpApp";

export function mcpAppRefOf(output: unknown): McpAppRef | null {
  const details = record(record(output)?.details);
  const ref = record(details?.[MCP_APP_DETAILS_KEY]);
  if (!ref || typeof ref.viewId !== "string" || typeof ref.server !== "string") return null;
  return ref as unknown as McpAppRef;
}
