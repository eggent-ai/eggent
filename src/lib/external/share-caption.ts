import { SHARE_SHEET_CAPTIONS } from "@/i18n/vocabulary";

/**
 * A caption that is only the phone's share-sheet line ("<phrase> <file name>")
 * says nothing about what to do with the file: drop it, so the file is kept
 * and the person's next words decide.
 */
export function withoutShareSheetCaption(
  caption: string,
  fileName: string,
  phrases: readonly string[] = SHARE_SHEET_CAPTIONS,
): string {
  const text = caption.trim();
  if (!text) return text;
  const lower = text.toLowerCase();
  for (const phrase of phrases) {
    const head = phrase.toLowerCase();
    if (!lower.startsWith(head)) continue;
    const rest = text.slice(phrase.length).trim();
    const stem = (name: string) => name.trim().replace(/\.[A-Za-z0-9]{1,6}$/, "").toLowerCase();
    if (!rest) return "";
    if (stem(rest) === stem(fileName) || /^[^\n]{1,200}\.[A-Za-z0-9]{2,6}$/.test(rest)) return "";
  }
  return text;
}
