/**
 * An MCP tool with a view, end to end through a real turn: the real runner,
 * the real pi-mcp-adapter in the session, a real MCP server
 * (scripts/fixtures/mcp-app-server.mjs) and a stand-in model that calls it.
 *
 * What it proves: the adapter's own window stays shut and its localhost line
 * never reaches the model or the person; the view is kept and its reference
 * streams to the web as `data-mcpApp` and is stored on the tool part, so a
 * reload draws it; a messenger's turn gets the text and no card.
 *
 * Needs pi-mcp-adapter: EGGENT_MCP_ADAPTER=<package dir>, else the image's
 * seed; skipped without one. No network, no credential. Node 22:
 *   npm run test:mcp-apps-turn
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER = "stub";
const MODEL = "stub-model";
const CHAT = "33333333-3333-4333-8333-333333333333";
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "mcp-app-server.mjs");

const adapterDir = [
  process.env.EGGENT_MCP_ADAPTER,
  process.env.EGGENT_MCP_ADAPTER_DIR,
  "/opt/eggent-pi-seed/npm/node_modules/pi-mcp-adapter",
].find((dir) => dir && fs.existsSync(path.join(dir, "dist", "server-manager.js")));

type Report = {
  modelSaw: string[];
  streamed: Array<Record<string, unknown>>;
  stored: Array<Record<string, unknown>>;
  interactions: string[];
  reply: string;
  view: Record<string, unknown> | null;
  policy: unknown;
};

async function runCase(name: string): Promise<void> {
  const modelSaw: string[] = [];
  const provider = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      return;
    }
    let body = "";
    req.on("data", (part) => { body += String(part); });
    req.on("end", () => {
      const payload = JSON.parse(body || "{}") as { messages?: Array<{ role?: string; content?: unknown }> };
      const messages = payload.messages ?? [];
      const answers = messages.filter((message) => message.role === "tool");
      for (const answer of answers) modelSaw.push(JSON.stringify(answer.content));
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ role: "assistant" }));
      if (answers.length === 0) {
        res.write(chunk({ tool_calls: [{ index: 0, id: "call-0", type: "function", function: { name: "mcp", arguments: JSON.stringify({ tool: "board_show", args: { filter: "all" } }) } }] }));
        res.write(chunk({}, "tool_calls"));
      } else {
        res.write(chunk({ content: "Here is the board." }));
        res.write(chunk({}, "stop"));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-apps-turn-"));
  process.chdir(root);
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
    providers: {
      [PROVIDER]: {
        name: "Stub",
        baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`,
        api: "openai-completions",
        models: [{ id: MODEL, name: "Stub model", input: ["text"], contextWindow: 16384, maxTokens: 2048 }],
      },
    },
  }));
  fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: PROVIDER, defaultModel: MODEL, packages: [adapterDir] }));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.EGGENT_MCP_ADAPTER_DIR = adapterDir;
  process.env.EGGENT_LEARNING = "off";
  process.env.EGGENT_TURN_WATCHDOG = "off";
  process.env.EGGENT_MCP_TRUST_WORKSPACE = "1";
  delete process.env.MCP_UI_VIEWER;

  const { runPiAgentText, createPiChatUIMessageStream } = await import("../src/lib/pi/chat-runner.ts");
  const { createChat, getChat } = await import("../src/lib/storage/chat-store.ts");
  const { upsertProjectMcpServer } = await import("../src/lib/storage/project-store.ts");
  const { readView } = await import("../src/lib/mcp-apps/store.ts");
  const { closeAppConnections } = await import("../src/lib/mcp-apps/connection.ts");
  fs.mkdirSync(path.join(root, "data", "projects"), { recursive: true });
  await upsertProjectMcpServer("none", { id: "board", transport: "stdio", command: process.execPath, args: [fixture] } as never);
  await createChat(CHAT, "t");

  const interactions: string[] = [];
  const streamed: Array<Record<string, unknown>> = [];
  let reply = "";
  if (name === "web") {
    const stream = createPiChatUIMessageStream({ chatId: CHAT, userMessage: "Show me the board", onPiInteraction: (i: { message?: string; title?: string }) => interactions.push(`${i.title}: ${i.message}`) } as never);
    const reader = (stream as ReadableStream<unknown>).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const parsed = typeof value === "string" ? value : JSON.stringify(value);
      for (const line of parsed.split("\n")) {
        const text = line.startsWith("data: ") ? line.slice(6) : line;
        try {
          const entry = JSON.parse(text) as Record<string, unknown>;
          if (entry && typeof entry === "object") streamed.push(entry);
        } catch {
          // not a JSON chunk
        }
      }
    }
  } else {
    reply = await runPiAgentText({ chatId: CHAT, userMessage: "Show me the board" } as never);
  }
  const chat = await getChat(CHAT);
  const stored = (chat?.messages ?? []).flatMap((message) => (message.parts ?? []) as Array<Record<string, unknown>>);
  const ref = stored.find((part) => part.mcpApp)?.mcpApp as { viewId?: string } | undefined;
  const view = ref?.viewId ? ((await readView(ref.viewId)) as unknown as Record<string, unknown>) : null;
  await closeAppConnections();
  const policyFile = path.join(agentDir, "mcp-adapter.json");
  const report: Report = {
    modelSaw,
    streamed: streamed.filter((entry) => typeof entry.type === "string" && /mcpApp|tool-output|piInteraction/.test(String(entry.type))),
    stored,
    interactions: [
      ...interactions,
      ...streamed.filter((entry) => entry.type === "data-piInteraction").map((entry) => JSON.stringify(entry.data)),
    ],
    reply,
    view,
    policy: fs.existsSync(policyFile) ? JSON.parse(fs.readFileSync(policyFile, "utf-8")) : undefined,
  };
  process.stdout.write(`\nREPORT${JSON.stringify(report)}\n`);
  process.exit(0);
}

const onlyCase = process.argv[2];
if (onlyCase) {
  await runCase(onlyCase);
} else if (!adapterDir) {
  console.log("skipped: no pi-mcp-adapter (set EGGENT_MCP_ADAPTER)");
} else {
  let failed = 0;
  let ran = 0;
  const self = fileURLToPath(import.meta.url);
  const inCase = (name: string): Report => {
    const out = spawnSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types",
      "--import", path.resolve("scripts/alias-loader-register.mjs"),
      self, name,
    ], { encoding: "utf-8", timeout: 120_000, cwd: process.cwd(), env: { ...process.env, EGGENT_TEST_STUBS: "i18n/server" } });
    const line = out.stdout.split("\n").find((entry) => entry.startsWith("REPORT"));
    if (!line) throw new Error(`no report (status ${out.status}): ${(out.stderr || out.stdout).slice(-1200)}`);
    return JSON.parse(line.slice("REPORT".length)) as Report;
  };
  const check = (title: string, report: () => Report, fn: (report: Report) => void) => {
    ran += 1;
    try {
      fn(report());
      console.log(`  ok    ${title}`);
    } catch (error) {
      failed += 1;
      console.log(`  FAIL  ${title}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let web: Report | null = null;
  let messenger: Report | null = null;
  const webReport = () => (web ??= inCase("web"));
  const messengerReport = () => (messenger ??= inCase("messenger"));

  console.log("A tool with a view, in a web turn\n");
  check("the model gets the server's answer, told the view is in the chat, and no localhost link", webReport, (report) => {
    const seen = report.modelSaw.join(" ");
    assert.match(seen, /1 item\(s\): first/);
    assert.match(seen, /interactive view in the chat/);
    assert.doesNotMatch(seen, /127\.0\.0\.1|Open manually/);
  });
  check("the view's reference streams to the page", webReport, (report) => {
    const part = report.streamed.find((entry) => entry.type === "data-mcpApp") as { data?: { server?: string; tool?: string; viewId?: string } } | undefined;
    assert.ok(part, `streamed: ${JSON.stringify(report.streamed).slice(0, 400)}`);
    assert.equal(part.data?.server, "board");
    assert.equal(part.data?.tool, "board_show");
  });
  check("it is stored on the tool part, with the call's arguments and the raw result", webReport, (report) => {
    const tool = report.stored.find((part) => part.mcpApp) as { mcpApp?: { viewId?: string } } | undefined;
    assert.ok(tool?.mcpApp?.viewId);
    assert.deepEqual(report.view?.args, { filter: "all" });
    assert.deepEqual((report.view?.result as { structuredContent?: unknown })?.structuredContent, { items: ["first"] });
  });
  check("no card with the adapter's localhost window shows up", webReport, (report) => {
    assert.ok(!report.interactions.some((entry) => /127\.0\.0\.1|MCP UI/.test(entry)), report.interactions.join(" | "));
  });
  check("the adapter is set to hand over raw results and keep its window shut", webReport, (report) => {
    assert.equal((report.policy as { settings?: { directToolResultDetails?: string } })?.settings?.directToolResultDetails, "bounded");
  });

  console.log("\nIn a messenger's turn\n");
  check("the answer is text, with no localhost link, and says where the view can be used", messengerReport, (report) => {
    assert.match(report.reply, /Here is the board/);
    assert.match(report.reply, /board showed an interactive view here/);
    assert.doesNotMatch(report.reply, /127\.0\.0\.1/);
    assert.doesNotMatch(report.modelSaw.join(" "), /127\.0\.0\.1/);
  });

  console.log(`\n${ran - failed} of ${ran} passed`);
  process.exit(failed ? 1 : 0);
}
