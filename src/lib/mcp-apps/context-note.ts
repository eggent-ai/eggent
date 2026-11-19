import { chatViewContexts, CONTEXT_MAX_CHARS } from "@/lib/mcp-apps/store";

/**
 * `ui/update-model-context`: a view tells the model what the person is looking
 * at or has chosen. The latest of each view is put into every following turn's
 * prompt, the way the file open beside the chat is - as a note from the host,
 * never as the person's words, and not kept in the conversation itself.
 */

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") return b.text;
      if (b.type === "resource_link" && typeof b.uri === "string") return `[${typeof b.name === "string" ? b.name : "resource"}: ${b.uri}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** The context a view sent, as one text, or "" when it cleared it. */
export function contextText(content: unknown, structuredContent: unknown): string {
  const parts = [textOf(content)];
  if (structuredContent && typeof structuredContent === "object") {
    try {
      parts.push(JSON.stringify(structuredContent));
    } catch {
      // not JSON: left out
    }
  }
  return parts.filter((part) => part.trim()).join("\n").slice(0, CONTEXT_MAX_CHARS);
}

/** The note for the next turn's prompt, or "" when no view of this chat said anything. */
export async function mcpAppContextNote(chatId: string): Promise<string> {
  const contexts = await chatViewContexts(chatId).catch(() => []);
  if (!contexts.length) return "";
  const blocks = contexts.slice(-5).map((entry) => `From the view of ${entry.server} (${entry.tool}), updated ${entry.updatedAt}:\n${entry.text}`);
  return [
    "Interactive views open in this chat have told you this about what the person sees or chose there. It is context from the view, not the person's words:",
    ...blocks,
  ].join("\n\n");
}
