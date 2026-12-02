/**
 * What a just-connected MCP server says it is for, in a line a person reads.
 *
 * Taken from the server's own `serverInfo.description` (MCP 2025-11-25), which
 * is written for people - never from `instructions`, which are written for the
 * model. One paragraph, plain text, short enough for a chat line; anything else
 * is left out rather than cut mid-sentence, and the message falls back to the
 * generic wording.
 */
export const SERVER_ABOUT_MAX = 300;

export function serverAbout(description: unknown): string | null {
  if (typeof description !== "string") return null;
  const first = description.replace(/\r\n?/g, "\n").split(/\n\s*\n/)[0] ?? "";
  // No markup from a stranger in our message: links and HTML are left out entirely.
  if (/<[a-z/!]|\]\(|https?:\/\//i.test(first)) return null;
  const text = first.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  if (text.length < 8 || text.length > SERVER_ABOUT_MAX) return null;
  return text;
}
