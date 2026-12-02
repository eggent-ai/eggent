/**
 * A chat's file is replaced whole or not at all: a write cut short by a full
 * disk must leave the previous chat readable (it used to tear the file and the
 * chat vanished from every list). No network. Run with Node 22:
 *   npm run test:chat-write
 */
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eggent-chat-write-"));
process.chdir(dir);
const { saveChat, getChat } = await import("../src/lib/storage/chat-store.ts");

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed += 1; console.log(`  FAIL  ${name}: ${e instanceof Error ? e.message : e}`); }
}

const chat = { id: "c1", title: "t", messages: [{ id: "m1", role: "user", content: "hello", createdAt: "2026-12-02T00:00:00Z" }], createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" } as never;

await check("a chat is saved and read back", async () => {
  await saveChat(chat);
  assert.equal((await getChat("c1"))?.messages.length, 1);
});

await check("a write cut short by a full disk leaves the previous chat whole", async () => {
  const real = fsp.writeFile;
  (fsp as { writeFile: unknown }).writeFile = async (file: string, text: string) => {
    await real(file, String(text).slice(0, 40));
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  const bigger = { ...(chat as object), messages: [...(chat as { messages: unknown[] }).messages, { id: "m2", role: "assistant", content: "x".repeat(5000), createdAt: "2026-12-02T00:01:00Z" }] } as never;
  await assert.rejects(saveChat(bigger), /ENOSPC/);
  (fsp as { writeFile: unknown }).writeFile = real;
  const back = await getChat("c1");
  assert.equal(back?.messages.length, 1, "the old chat should still parse");
  const left = (await fsp.readdir(path.join(dir, "data", "chats"))).filter((f) => f !== "c1.json");
  assert.deepEqual(left, [], "no temporary file is left behind");
});

await fsp.rm(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
