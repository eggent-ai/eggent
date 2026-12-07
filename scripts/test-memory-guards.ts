/**
 * The two ways a workspace's server ran out of memory: the chat list reading
 * every chat on every ask, and `read` pointed at a huge or binary file.
 * No network. Run with Node 22:  npm run test:memory-guards
 */
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "eggent-memory-")));
process.chdir(dir);
const { saveChat, getAllChats, deleteChat } = await import("../src/lib/storage/chat-store.ts");
const { readRefusal, MAX_READ_BYTES } = await import("../src/lib/pi/read-guard.ts");

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed += 1; console.log(`  FAIL  ${name}: ${e instanceof Error ? e.message : e}`); }
}

const chat = (id: string, title: string, minute: number) => ({
  id, title, createdAt: "2026-12-05T00:00:00Z", updatedAt: `2026-12-05T00:0${minute}:00Z`,
  messages: [{ id: `${id}-m`, role: "user", content: "hello", createdAt: "2026-12-05T00:00:00Z" }],
}) as never;

let reads = 0;
const realRead = fsp.readFile;
(fsp as { readFile: unknown }).readFile = async (...args: unknown[]) => {
  if (String(args[0]).includes(`${path.sep}chats${path.sep}`)) reads += 1;
  return (realRead as (...a: unknown[]) => Promise<unknown>)(...args);
};

await check("a chat that has not changed is not read again, however many ask", async () => {
  await saveChat(chat("a", "first", 1));
  await saveChat(chat("b", "second", 2));
  assert.deepEqual((await getAllChats()).map((c) => c.id), ["b", "a"]);
  assert.equal(reads, 2);
  await Promise.all(Array.from({ length: 8 }, () => getAllChats()));
  assert.equal(reads, 2);
});

await check("a saved chat is in the next list, and only it is read", async () => {
  reads = 0;
  await saveChat(chat("a", "renamed", 3));
  assert.deepEqual((await getAllChats()).map((c) => c.title), ["renamed", "second"]);
  assert.equal(reads, 1);
});

await check("a deleted chat leaves the list; a broken file is skipped until it is whole", async () => {
  await deleteChat("b");
  const broken = path.join(dir, "data", "chats", "c.json");
  await fsp.writeFile(broken, "{");
  assert.deepEqual((await getAllChats()).map((c) => c.id), ["a"]);
  await fsp.writeFile(broken, JSON.stringify(chat("c", "third", 4)));
  assert.deepEqual((await getAllChats()).map((c) => c.id), ["c", "a"]);
});

await check("a caller cannot change what the next one sees", async () => {
  (await getAllChats())[0].title = "changed";
  assert.equal((await getAllChats())[0].title, "third");
});

await check("read refuses a PDF, a huge file and a binary one, and says what to do", async () => {
  await fsp.writeFile("book.pdf", "%PDF-1.7\nsomething");
  assert.match((await readRefusal("book.pdf", dir)) ?? "", /pdftotext/);
  const big = await fsp.open("big.txt", "w");
  await big.write("line\n");
  await big.truncate(MAX_READ_BYTES + 1);
  await big.close();
  assert.match((await readRefusal("./big.txt", dir)) ?? "", /too large/);
  await fsp.writeFile("report.docx", Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0]));
  assert.match((await readRefusal(path.join(dir, "report.docx"), "/")) ?? "", /not a text file/);
});

await check("read is left alone for text, pictures, folders and missing files", async () => {
  await fsp.writeFile("notes.md", "# Notes\nκείμενο");
  await fsp.writeFile("empty.txt", "");
  await fsp.writeFile("utf16.csv", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a;b", "utf16le")]));
  await fsp.writeFile("page.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  for (const file of ["notes.md", "empty.txt", "utf16.csv", "page.png", ".", "missing.txt"]) {
    assert.equal(await readRefusal(file, dir), null, file);
  }
});

process.chdir(os.tmpdir());
await fsp.rm(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : "\nall ok");
process.exit(failed ? 1 : 0);
