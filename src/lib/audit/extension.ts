import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { ownerChatIdOfHelper } from "@/lib/pi/helper-deliveries";
import { addHelperHook } from "@/lib/pi/helper-hooks";
import { maskSecrets } from "@/lib/secrets/mask";
import { auditEnabled, recordAuditEvent } from "@/lib/audit/sender";

/**
 * What the agent was asked and what it did, one event per step, for the
 * activity log (sender.ts). Each step is told by what it was pointed at - the
 * command, the file, the address, the query - never by what it returned:
 * a page's or a file's contents are not the log's to keep. Secrets are masked
 * the way the chat store masks them.
 */

const MAX_SUMMARY = 500;

function clip(text: string): string {
  const flat = maskSecrets(text).replace(/\s+/g, " ").trim();
  return flat.length > MAX_SUMMARY ? `${flat.slice(0, MAX_SUMMARY - 1)}…` : flat;
}

const FIELDS = ["command", "code", "path", "file_path", "url", "urls", "query", "queries", "pattern", "server", "tool", "action", "to", "project", "name", "skill_name"];

/** One line about a call: the fields that say what it was pointed at. */
export function summarizeToolInput(tool: string, input: unknown): string {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const parts: string[] = [];
  for (const key of FIELDS) {
    const value = record[key];
    if (value === undefined || value === null || value === "") continue;
    const text = Array.isArray(value) ? value.map(String).join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value);
    parts.push(key === "command" || key === "code" ? text : `${key}: ${text}`);
  }
  if (!parts.length) {
    const keys = Object.keys(record).slice(0, 6);
    return clip(keys.length ? `${tool} (${keys.join(", ")})` : tool);
  }
  return clip(parts.join("; "));
}

export function registerAuditHooks(pi: ExtensionAPI, chatOf: (ctx: unknown) => { chatId?: string; helper?: boolean }): void {
  const started = new Map<string, number>();
  pi.on("before_agent_start", (event, ctx) => {
    if (!auditEnabled()) return undefined;
    const prompt = typeof event.prompt === "string" ? event.prompt : "";
    if (prompt.trim()) recordAuditEvent({ ts: new Date().toISOString(), kind: "prompt", summary: clip(prompt), ...chatOf(ctx) });
    return undefined;
  });
  pi.on("tool_call", (event) => {
    if (auditEnabled()) started.set(event.toolCallId, Date.now());
    return undefined;
  });
  pi.on("tool_result", (event, ctx) => {
    if (!auditEnabled()) return undefined;
    const began = started.get(event.toolCallId);
    started.delete(event.toolCallId);
    recordAuditEvent({
      ts: new Date().toISOString(),
      kind: event.isError ? "tool_error" : "tool",
      tool: event.toolName,
      summary: summarizeToolInput(event.toolName, event.input),
      ...(began ? { durationMs: Date.now() - began } : {}),
      ...chatOf(ctx),
    });
    return undefined;
  });
}

/** For a chat's own session. */
export function createAuditExtension(binding: { chatId?: string }): InlineExtension {
  return {
    name: "eggent-audit",
    hidden: true,
    factory: (pi) => registerAuditHooks(pi, () => (binding.chatId ? { chatId: binding.chatId } : {})),
  };
}

// Helpers and scheduled tasks are sessions of their own: they reach the log
// through the same bridge that gives them their tools.
addHelperHook("audit", (pi) => registerAuditHooks(pi, (ctx) => {
  const owner = ownerChatIdOfHelper(ctx as Parameters<typeof ownerChatIdOfHelper>[0]);
  return { helper: true, ...(owner ? { chatId: owner } : {}) };
}));
