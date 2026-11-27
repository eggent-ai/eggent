/**
 * MCP Apps: an MCP tool that names a `ui://` resource gets its HTML view drawn
 * in the chat (SEP-1865, extension `io.modelcontextprotocol/ui`). These are the
 * shapes shared by the server, the stored chat and the screen.
 */

export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";

export interface McpUiCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export type McpUiPermission = "camera" | "microphone" | "geolocation" | "clipboardWrite";
export const MCP_UI_PERMISSIONS: readonly McpUiPermission[] = ["camera", "microphone", "geolocation", "clipboardWrite"];

/** `_meta.ui` of a UI resource, as far as a host acts on it. */
export interface McpUiResourceMeta {
  csp?: McpUiCsp;
  permissions?: Partial<Record<McpUiPermission, Record<string, never>>>;
  domain?: string;
  prefersBorder?: boolean;
}

/** A tool as the server lists it, the parts a host reads. */
export interface McpAppTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** The standard MCP tool result, as handed to the view. */
export interface McpCallToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * What the chat keeps of a view: enough to draw the card and to ask the
 * server for the rest. Stored on the tool part and streamed as `data-mcpApp`.
 */
export interface McpAppRef {
  viewId: string;
  toolCallId: string;
  server: string;
  tool: string;
  /** The tool's title, or its name made readable. */
  title: string;
  prefersBorder?: boolean;
  /** Set when the turn stopped before the tool answered. */
  cancelled?: boolean;
}

/** A view as the workspace keeps it, in data/mcp-apps/views/<viewId>.json. */
export interface McpAppView {
  viewId: string;
  chatId: string;
  /** "none" for the orchestrator, else a project id. */
  scope: string;
  server: string;
  toolCallId: string;
  tool: McpAppTool;
  resourceUri: string;
  /** sha256 of the stored resource (html + meta). */
  resource: string;
  args: Record<string, unknown>;
  result: McpCallToolResult | null;
  cancelled?: string;
  createdAt: string;
}

export interface McpAppResource {
  uri: string;
  html: string;
  meta: McpUiResourceMeta;
}

/** What the screen gets for a view. */
/** What GET /api/mcp-apps/views/<id> answers: the page is fetched apart, by `resource`. */
export type McpAppViewPayloadMeta = Omit<McpAppViewPayload, "html"> & { resource: string };

export interface McpAppViewPayload {
  view: Omit<McpAppView, "resource">;
  html: string;
  meta: McpUiResourceMeta;
  /** The sandbox proxy's address (token-signed, no cookie needed). */
  sandboxUrl: string;
  /** True when the proxy lives on an origin of its own and may keep allow-same-origin. */
  separateOrigin: boolean;
  /** Permissions the person allowed for this server. */
  granted: McpUiPermission[];
  /** Tools of this server the person allowed once and for all. */
  alwaysAllowed: string[];
}
