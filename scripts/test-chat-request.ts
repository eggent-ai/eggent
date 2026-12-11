/**
 * A message from the chat screen carries the newest thing the person wrote,
 * not the whole conversation, and the chat route still finds it there.
 * Built against the real transport of the installed AI SDK, so a change in how
 * it hands the request over fails here rather than in a long chat on a slow link.
 */
import assert from "node:assert/strict";
import { DefaultChatTransport, type UIMessage } from "ai";
import { lastUserMessage } from "../src/lib/chat/request-messages.ts";

let failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`  ok    ${name}`); }
  catch (error) { failed += 1; console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : error}`); }
}

const big = "x".repeat(50_000);
const history: UIMessage[] = [];
for (let i = 0; i < 40; i += 1) {
  history.push({ id: `u${i}`, role: "user", parts: [{ type: "text", text: `question ${i}` }] });
  history.push({ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: big }] });
}
history.push({ id: "u-last", role: "user", parts: [{ type: "text", text: "the newest question" }] });

await check("only the newest message a person wrote is kept", () => {
  assert.deepEqual(lastUserMessage(history).map((m) => m.id), ["u-last"]);
  assert.deepEqual(lastUserMessage([...history, { id: "a-x", role: "assistant", parts: [] }]).map((m) => m.id), ["u-last"]);
  assert.deepEqual(lastUserMessage([]), []);
});

await check("the request the transport sends is small and still carries the chat's fields", async () => {
  const box: { sent: { body: string } | null } = { sent: null };
  const transport = new DefaultChatTransport({
    api: "/api/chat",
    body: () => ({ chatId: "c1", projectId: "p1", contextMode: "full" }),
    fetch: async (_url, init) => {
      box.sent = { body: String(init?.body) };
      return new Response("", { status: 500 });
    },
    prepareSendMessagesRequest: ({ id, messages, trigger, messageId, body }) => ({
      body: { ...body, id, trigger, messageId, messages: lastUserMessage(messages) },
    }),
  });
  await transport.sendMessages({ chatId: "c1", messages: history, trigger: "submit-message", messageId: undefined, abortSignal: undefined }).catch(() => undefined);
  const sent = box.sent;
  assert.ok(sent, "nothing was sent");
  const body = JSON.parse(sent!.body);
  assert.equal(body.chatId, "c1");
  assert.equal(body.projectId, "p1");
  assert.equal(body.contextMode, "full");
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].parts[0].text, "the newest question");
  assert.ok(sent!.body.length < 2_000, `request is ${sent!.body.length} bytes`);
});

await check("the chat route reads the message out of such a request", () => {
  // The same lookup the route does on `messages`.
  const body = { messages: lastUserMessage(history) };
  const last = [...body.messages].reverse().find((m) => m.role === "user") as UIMessage;
  const text = last.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
  assert.equal(text, "the newest question");
});

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
