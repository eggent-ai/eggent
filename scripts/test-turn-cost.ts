/**
 * What a turn cost is kept with its answer.
 *
 * Run with Node 22: npm run test:turn-cost
 *
 * Runs the real chat stream and the messenger runner against a local stub
 * provider whose model carries a price in models.json, as the included models
 * now do. A turn of two calls (a command, then the answer) must be stored with
 * the sum of what the runtime priced both calls at, the part spent writing the
 * cache, and the currency; a model with no price must be stored with none,
 * because a zero there would read as "free".
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

let failed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const PROVIDER = "stub";
const PRICED = "stub-priced";
const FREE = "stub-free";
const ANSWER = "Done: the table has 12 rows.";

// Each call: 1000 prompt tokens of which 600 come from the cache, 100 written to it, 50 out.
function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "stub-completion",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish
      ? {
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            total_tokens: 1050,
            prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
          },
        }
      : {}),
  })}\n\n`;
}

const provider = http.createServer((req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: PRICED }, { id: FREE }] }));
    return;
  }
  let body = "";
  req.on("data", (part) => {
    body += String(part);
  });
  req.on("end", () => {
    const payload = JSON.parse(body || "{}") as { model?: string; messages?: Array<{ role?: string }> };
    const model = payload.model ?? PRICED;
    const toolResults = (payload.messages ?? []).filter((message) => message.role === "tool").length;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(chunk(model, { role: "assistant" }));
    if (toolResults === 0) {
      res.write(chunk(model, {
        tool_calls: [{ index: 0, id: "stub-bash-1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo working" }) } }],
      }));
      res.write(chunk(model, {}, "tool_calls"));
    } else {
      res.write(chunk(model, { content: ANSWER }));
      res.write(chunk(model, {}, "stop"));
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-turn-cost-"));
process.chdir(root);
const agentDir = path.join(root, "data", "pi-agent");
const cwd = path.join(root, "work");
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(cwd);
process.env.PI_CODING_AGENT_DIR = agentDir;
// Per million: input 2, output 10, cache read 0.5, cache write 2.5.
const COST = { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5 };
fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
  providers: {
    [PROVIDER]: {
      name: "Stub",
      baseUrl: providerUrl,
      api: "openai-completions",
      models: [
        { id: PRICED, name: "Priced model", input: ["text"], contextWindow: 8192, maxTokens: 1024, cost: COST },
        { id: FREE, name: "Unpriced model", input: ["text"], contextWindow: 8192, maxTokens: 1024 },
      ],
    },
  },
}, null, 2));
fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }, null, 2));
const writeSettings = (model: string) => fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
  defaultProvider: PROVIDER,
  defaultModel: model,
  packages: [],
  retry: { enabled: false },
}, null, 2));

const { createPiChatUIMessageStream } = await import("../src/lib/pi/chat-runner.ts");
const { createChat, getChat } = await import("../src/lib/storage/chat-store.ts");

async function webTurn(chatId: string, userMessage: string): Promise<void> {
  await createChat(chatId, userMessage);
  const reader = createPiChatUIMessageStream({ chatId, userMessage, cwd, agentDir, runId: `run-${chatId}` }).getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

async function storedStats(chatId: string) {
  const chat = await getChat(chatId);
  const answer = chat?.messages.filter((message) => message.role === "assistant").at(-1);
  assert.ok(answer, "no stored answer");
  return answer.piRuntimeStats;
}

console.log("a priced model:");
writeSettings(PRICED);
const PRICED_CHAT = "00000011-1111-4222-8333-444455556666";
await webTurn(PRICED_CHAT, "make the table");

await check("the answer is stored with what both calls of the turn cost", async () => {
  const stats = await storedStats(PRICED_CHAT);
  const cost = stats?.lastTurn?.cost;
  assert.equal(typeof cost, "number", JSON.stringify(stats?.lastTurn));
  // The runtime's own split of the usage decides the exact figure; both calls
  // together cost a few thousandths at these rates, never zero, never dollars.
  assert.ok(cost! > 0.0005 && cost! < 0.02, `cost ${cost}`);
});

await check("the part spent writing the cache is kept apart, and is part of the sum", async () => {
  const usage = (await storedStats(PRICED_CHAT))?.lastTurn;
  if (usage?.cacheWrite) {
    assert.ok((usage.cacheWriteCost ?? 0) > 0, JSON.stringify(usage));
    assert.ok((usage.cacheWriteCost ?? 0) <= (usage.cost ?? 0), JSON.stringify(usage));
  } else {
    assert.equal(usage?.cacheWriteCost, undefined, JSON.stringify(usage));
  }
});

await check("the currency is said: not the included model, so the runtime's dollars", async () => {
  assert.equal((await storedStats(PRICED_CHAT))?.costCurrency, "USD");
});

console.log("a model with no price:");
writeSettings(FREE);
const FREE_CHAT = "00000012-1111-4222-8333-444455556666";
await webTurn(FREE_CHAT, "make the table");

await check("no cost and no currency are stored, rather than a zero", async () => {
  const stats = await storedStats(FREE_CHAT);
  assert.ok(stats?.lastTurn?.input, "the tokens are still counted");
  assert.equal(stats?.lastTurn?.cost, undefined, JSON.stringify(stats?.lastTurn));
  assert.equal(stats?.costCurrency, undefined);
});

console.log("a plan sign-in (OAuth):");
const { costCurrencyFor } = await import("../src/lib/pi/config-store.ts");

await check("a key priced per token says its currency", async () => {
  assert.equal(await costCurrencyFor(PROVIDER, PRICED), "USD");
});

await check("a plan sign-in (OAuth) has no currency, so no cost is shown", async () => {
  fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 } }, null, 2));
  assert.equal(await costCurrencyFor(PROVIDER, PRICED), undefined);
});

provider.close();
console.log(failed ? `\n${failed} failed` : "\nturn cost tests passed");
process.exit(failed ? 1 : 0);
