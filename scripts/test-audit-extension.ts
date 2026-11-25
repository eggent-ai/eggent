/**
 * The activity log as this app writes it: what one step is summarized as
 * (pointed-at things only, secrets masked), and the sender (batches, a file to
 * wait in when the address does not answer, the older events first after it).
 *
 * Run with Node 22: npm run test:audit-extension
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-audit-"));
process.chdir(workdir);

const { summarizeToolInput, registerAuditHooks } = await import("../src/lib/audit/extension.ts");
const sender = await import("../src/lib/audit/sender.ts");
type AuditEvent = import("../src/lib/audit/sender.ts").AuditEvent;

let failed = 0;
async function check(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : error}`);
  }
}

console.log("what a step is written as:");
await check("a command is the command", () => assert.equal(summarizeToolInput("bash", { command: "ls -la /app/data" }), "ls -la /app/data"));
await check("a file is its path", () => assert.equal(summarizeToolInput("write", { path: "site/index.html", content: "<html>secret page</html>" }), "path: site/index.html"));
await check("what a file was written with is never kept", () => assert.ok(!summarizeToolInput("write", { path: "a.md", content: "the report text" }).includes("report text")));
await check("a key in a command is masked", () => {
  const text = summarizeToolInput("bash", { command: "curl -H 'Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwxyz0123456789' https://api.example.test" });
  assert.ok(!text.includes("sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"), text);
});
await check("a call with nothing recognisable names its fields, not their values", () => assert.equal(summarizeToolInput("custom", { secretThing: "x", other: 1 }), "custom (secretThing, other)"));
await check("a long command is cut", () => assert.ok(summarizeToolInput("bash", { command: "x".repeat(5000) }).length <= 500));

console.log("\nthe hooks:");
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const handlers = new Map<string, Handler>();
const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) };
registerAuditHooks(pi as never, () => ({ chatId: "chat-1" }));
const sent: Array<{ url: string; events: AuditEvent[] }> = [];
let answering = true;
sender.setAuditPosterForTests(async (url, token, events) => {
  assert.equal(token, "eggs_test");
  if (!answering) return false;
  sent.push({ url, events });
  return true;
});
await check("nothing is collected without the address", async () => {
  delete process.env.EGGENT_AUDIT_API_URL;
  handlers.get("tool_call")!({ toolCallId: "t0", toolName: "bash", input: { command: "ls" } }, {});
  handlers.get("tool_result")!({ toolCallId: "t0", toolName: "bash", input: { command: "ls" }, isError: false }, {});
  await sender.flushAuditEvents();
  assert.equal(sent.length, 0);
});
process.env.EGGENT_AUDIT_API_URL = "https://eggent.acme.example.test/api/instances/ivan/audit";
process.env.EGGENT_SERVICES_TOKEN = "eggs_test";
await check("a prompt and a step reach the address, in order, with the chat", async () => {
  handlers.get("before_agent_start")!({ prompt: "Build a warehouse staffing board" }, {});
  handlers.get("tool_call")!({ toolCallId: "t1", toolName: "bash", input: { command: "npm run build" } }, {});
  handlers.get("tool_result")!({ toolCallId: "t1", toolName: "bash", input: { command: "npm run build" }, isError: true }, {});
  await sender.flushAuditEvents();
  const events = sent.flatMap((batch) => batch.events);
  assert.deepEqual(events.map((event) => event.kind), ["prompt", "tool_error"]);
  assert.equal(events[0].summary, "Build a warehouse staffing board");
  assert.equal(events[1].tool, "bash");
  assert.equal(events[1].chatId, "chat-1");
  assert.equal(typeof events[1].durationMs, "number");
});
await check("while the address does not answer, events wait in a file", async () => {
  sent.length = 0;
  answering = false;
  handlers.get("before_agent_start")!({ prompt: "first" }, {});
  await sender.flushAuditEvents();
  handlers.get("before_agent_start")!({ prompt: "second" }, {});
  await sender.flushAuditEvents();
  const file = path.join(workdir, "data", "audit-outbox.jsonl");
  assert.equal(fs.readFileSync(file, "utf-8").trim().split("\n").length, 2);
  assert.equal(sent.length, 0);
});
await check("when it answers again, the waiting ones go first and the file goes", async () => {
  answering = true;
  handlers.get("before_agent_start")!({ prompt: "third" }, {});
  await sender.flushAuditEvents();
  assert.deepEqual(sent.flatMap((batch) => batch.events).map((event) => event.summary), ["first", "second", "third"]);
  assert.equal(fs.existsSync(path.join(workdir, "data", "audit-outbox.jsonl")), false);
});
await check("many events go in batches of at most a hundred", async () => {
  sent.length = 0;
  for (let index = 0; index < 250; index += 1) handlers.get("before_agent_start")!({ prompt: `p${index}` }, {});
  await sender.flushAuditEvents();
  assert.ok(sent.every((batch) => batch.events.length <= 100));
  assert.equal(sent.flatMap((batch) => batch.events).length, 250);
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
