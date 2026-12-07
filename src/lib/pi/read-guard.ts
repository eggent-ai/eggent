/**
 * What the `read` tool must not be pointed at.
 *
 * The runtime's `read` loads the whole file and cuts it into lines before it
 * looks at the limit it was given. A 240 MB scanned book opened that way took
 * the server down in the middle of the person's work, and a small PDF or an
 * Office file comes back as pages of bytes that mean nothing and cost tokens.
 * The refusal says how to read such a file instead.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { addHelperHook } from "@/lib/pi/helper-hooks";

export const MAX_READ_BYTES = 20 * 1024 * 1024;
const SNIFF_BYTES = 4096;

function startsWith(head: Buffer, bytes: number[]): boolean {
  return bytes.every((byte, index) => head[index] === byte);
}

function isImage(head: Buffer): boolean {
  return (
    startsWith(head, [0xff, 0xd8, 0xff]) ||
    startsWith(head, [0x89, 0x50, 0x4e, 0x47]) ||
    head.subarray(0, 3).toString("latin1") === "GIF" ||
    head.subarray(0, 2).toString("latin1") === "BM" ||
    (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP")
  );
}

function resolveTarget(target: string, cwd: string): string {
  const plain = target.startsWith("@") ? target.slice(1) : target;
  if (plain === "~" || plain.startsWith("~/")) return path.join(os.homedir(), plain.slice(1));
  return path.resolve(cwd, plain);
}

/** Why this file is not for `read`, or null when it is (or when `read` should say what is wrong itself). */
export async function readRefusal(target: string, cwd: string): Promise<string | null> {
  const file = resolveTarget(target, cwd);
  let head: Buffer;
  let size: number;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    size = stat.size;
    const handle = await fs.open(file, "r");
    try {
      const buffer = Buffer.alloc(SNIFF_BYTES);
      head = buffer.subarray(0, (await handle.read(buffer, 0, SNIFF_BYTES, 0)).bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  if (isImage(head)) return null;
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") {
    return `${target} is a PDF, which \`read\` cannot open. Use bash: \`pdfinfo\` for its size, \`pdftotext -f 1 -l 20 -layout <file> -\` for the text of some pages; a scan without text needs \`pdftoppm -r 100 -f N -l N -png\` and \`read\` on the picture.`;
  }
  if (size > MAX_READ_BYTES) {
    return `${target} is ${Math.round(size / 1048576)} MB, too large for \`read\`. Use bash to take the part you need: \`grep -n\`, \`sed -n '1,200p'\`, \`head -c\`.`;
  }
  // UTF-16 text is half zero bytes and says so in its first two.
  const utf16 = startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff]);
  if (!utf16 && head.includes(0)) {
    return `${target} is not a text file. Read it with a program for its format through bash (python-docx, openpyxl and python-pptx are installed; \`file\` says what it is).`;
  }
  return null;
}

function guard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "read") return undefined;
    const target = (event.input as { path?: unknown }).path;
    if (typeof target !== "string" || !target) return undefined;
    const reason = await readRefusal(target, ctx.cwd);
    return reason ? { block: true, reason } : undefined;
  });
}

export function createReadGuardExtension(): InlineExtension {
  // Helpers read files too, in sessions of their own.
  addHelperHook("read-guard", guard);
  return { name: "eggent-read-guard", hidden: true, factory: guard };
}
