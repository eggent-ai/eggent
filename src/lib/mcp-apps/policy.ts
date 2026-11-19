import type { McpAppTool } from "@/lib/mcp-apps/types";

/**
 * Who may call which tool, per SEP-1865 "Visibility":
 * - `_meta.ui.visibility` defaults to ["model", "app"];
 * - a tool without "model" stays out of the agent's list (pi-mcp-adapter does that);
 * - a tool without "app" is refused to a view;
 * - a view reaches only the server it came from (it cannot name another: the
 *   route takes the server from the stored view, never from the request).
 * And Eggent's own rule on top: a tool that does not say it only reads
 * (`annotations.readOnlyHint: true`) runs from a view only once the person
 * said yes - this time, or always for that tool of that server.
 */

export type Audience = "model" | "app";

function uiMeta(tool: McpAppTool): Record<string, unknown> {
  const ui = tool._meta?.ui;
  return ui && typeof ui === "object" && !Array.isArray(ui) ? (ui as Record<string, unknown>) : {};
}

/** The tool's view, if it names one (the flat `ui/resourceUri` key is the deprecated spelling). */
export function toolResourceUri(tool: McpAppTool): string | null {
  const nested = uiMeta(tool).resourceUri;
  const flat = tool._meta?.["ui/resourceUri"];
  const uri = typeof nested === "string" ? nested : typeof flat === "string" ? flat : null;
  return uri && uri.startsWith("ui://") ? uri : null;
}

/** Undefined means "not said" (both); anything malformed means nobody. */
export function toolVisibility(tool: McpAppTool): Audience[] | undefined {
  const value = uiMeta(tool).visibility;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  const out: Audience[] = [];
  for (const entry of value) {
    if (entry !== "model" && entry !== "app") return [];
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

export function visibleTo(tool: McpAppTool, audience: Audience): boolean {
  const visibility = toolVisibility(tool);
  return visibility === undefined || visibility.includes(audience);
}

export function onlyReads(tool: McpAppTool): boolean {
  return tool.annotations?.readOnlyHint === true;
}

export type AppCallDecision =
  | { ok: true; tool: McpAppTool }
  | { ok: false; code: "not-found" | "not-for-app" | "confirm"; message: string; tool?: McpAppTool };

export function decideAppToolCall(input: {
  tools: McpAppTool[];
  name: unknown;
  confirmed: boolean;
  alwaysAllowed: string[];
}): AppCallDecision {
  const name = typeof input.name === "string" ? input.name : "";
  const tool = input.tools.find((entry) => entry.name === name);
  if (!tool) return { ok: false, code: "not-found", message: `This server has no tool "${name}".` };
  if (!visibleTo(tool, "app")) return { ok: false, code: "not-for-app", message: `"${name}" is not available to the view.`, tool };
  if (!onlyReads(tool) && !input.confirmed && !input.alwaysAllowed.includes(name)) {
    return { ok: false, code: "confirm", message: `"${name}" needs the person's confirmation.`, tool };
  }
  return { ok: true, tool };
}

/** A readable name for a tool: its title, or its name with the separators made spaces. */
export function toolTitle(tool: McpAppTool): string {
  if (typeof tool.title === "string" && tool.title.trim()) return tool.title.trim();
  const words = tool.name.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : tool.name;
}
