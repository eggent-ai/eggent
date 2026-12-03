/**
 * MCP Apps: an MCP tool's interactive view drawn in the chat.
 *
 * Drives the real code: the policy built from `_meta.ui.csp`, the sandbox
 * proxy and its key, who may call what (visibility, the view's own server,
 * the person's yes), the capture of a view from an adapter-shaped result and
 * the view's requests - over a real MCP server (scripts/fixtures) reached
 * through pi-mcp-adapter's own connection manager - the routes' guard and the
 * chat's side of the postMessage bridge.
 *
 * The adapter is looked for in EGGENT_MCP_ADAPTER_DIR, else the agent dir's
 * npm/node_modules/pi-mcp-adapter (PI_CODING_AGENT_DIR); without it the
 * checks that need a server are skipped and say so. No network. Node 22:
 *   npm run test:mcp-apps
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";

let failed = 0;
let ran = 0;
let skipped = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  ran += 1;
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}
function skip(name: string, why: string): void {
  skipped += 1;
  console.log(`  skip  ${name} (${why})`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "mcp-app-server.mjs");
const realAgentDir = process.env.PI_CODING_AGENT_DIR;
const adapterFromEnv = process.env.EGGENT_MCP_ADAPTER_DIR
  ?? (realAgentDir ? path.join(realAgentDir, "npm", "node_modules", "pi-mcp-adapter") : "");
const adapterPresent = Boolean(adapterFromEnv) && fs.existsSync(path.join(adapterFromEnv, "dist", "server-manager.js"));
if (adapterPresent) process.env.EGGENT_MCP_ADAPTER_DIR = adapterFromEnv;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-apps-"));
process.chdir(root);
fs.mkdirSync(path.join(root, "data", "projects"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
process.env.EGGENT_AUTH_SECRET = "test-secret-for-mcp-apps";
delete process.env.EGGENT_MCP_APPS_ORIGIN;
const callLog = path.join(root, "calls.log");
fs.writeFileSync(path.join(root, "data", "projects", ".mcp.json"), JSON.stringify({
  mcpServers: {
    board: { command: process.execPath, args: [fixture], env: { FIXTURE_CALL_LOG: callLog, FIXTURE_VIEW_EXTRA: path.join(root, "view-extra.html") } },
    other: { command: process.execPath, args: [fixture], env: { FIXTURE_PREFIX: "other", FIXTURE_CALL_LOG: callLog } },
  },
}));

const csp = await import("../src/lib/mcp-apps/csp.ts");
const sandbox = await import("../src/lib/mcp-apps/sandbox.ts");
const policy = await import("../src/lib/mcp-apps/policy.ts");
const capture = await import("../src/lib/mcp-apps/capture.ts");
const store = await import("../src/lib/mcp-apps/store.ts");
const { proxyPageHtml, proxyPageHeaders } = await import("../src/lib/mcp-apps/proxy-page.ts");
const { isAdapterViewerNotice } = await import("../src/lib/mcp-apps/notices.ts");
const { contextText, mcpAppContextNote } = await import("../src/lib/mcp-apps/context-note.ts");
const { chatMessagesToUIMessages } = await import("../src/lib/chat/ui-messages.ts");

console.log("policy of a view");

await check("no declaration: nothing from anywhere, nowhere to connect, no frames", () => {
  const value = csp.viewContentSecurityPolicy(undefined);
  assert.match(value, /default-src 'none'/);
  assert.match(value, /connect-src 'none'/);
  assert.match(value, /frame-src 'none'/);
  assert.match(value, /object-src 'none'/);
  assert.match(value, /base-uri 'self'/);
  assert.match(value, /script-src 'self' 'unsafe-inline';/);
});

await check("declared origins land in their directives, and connect-src never gets 'self'", () => {
  const value = csp.viewContentSecurityPolicy({
    connectDomains: ["https://api.example.test", "wss://live.example.test"],
    resourceDomains: ["https://*.cdn.example.test"],
    frameDomains: ["https://player.example.test"],
  });
  assert.match(value, /connect-src https:\/\/api\.example\.test wss:\/\/live\.example\.test;/);
  assert.match(value, /script-src 'self' 'unsafe-inline' https:\/\/\*\.cdn\.example\.test;/);
  assert.match(value, /img-src 'self' data: blob: https:\/\/\*\.cdn\.example\.test;/);
  assert.match(value, /frame-src https:\/\/player\.example\.test;/);
  assert.doesNotMatch(value, /connect-src[^;]*'self'/);
});

await check("a declared source cannot smuggle a directive, a keyword or a wildcard", () => {
  const value = csp.viewContentSecurityPolicy({
    connectDomains: ["https://ok.example.test", "https://x.example.test; script-src *", "*", "'unsafe-eval'", "https://a.example.test https://b.example.test", "javascript:alert(1)", "data:"],
    resourceDomains: ["https://evil.example.test\nscript-src *"],
  });
  assert.match(value, /connect-src https:\/\/ok\.example\.test;/);
  assert.doesNotMatch(value, /unsafe-eval|\*;|script-src \*|evil|javascript|b\.example/);
});

await check("permissions: only what was both asked and allowed reaches the frame", () => {
  const asked = csp.requestedPermissions({ permissions: { camera: {}, clipboardWrite: {} } });
  assert.deepEqual(asked, ["camera", "clipboardWrite"]);
  assert.equal(csp.allowAttribute(asked, []), "");
  assert.equal(csp.allowAttribute(asked, ["clipboardWrite", "microphone"]), "clipboard-write");
});

console.log("sandbox proxy");

await check("the key names the view and the chat's origin, and nothing else opens it", () => {
  const token = sandbox.mintSandboxToken("view-1", "https://ws.example.test");
  assert.deepEqual(sandbox.readSandboxToken(token), { viewId: "view-1", host: "https://ws.example.test" });
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ v: "view-2", h: "https://ws.example.test", e: Date.now() + 1e6 })).toString("base64url");
  assert.equal(sandbox.readSandboxToken(`${forged}.${signature}`), null);
  assert.equal(sandbox.readSandboxToken(`${payload}.x${signature.slice(1)}`), null);
  assert.equal(sandbox.readSandboxToken(token, Date.now() + 13 * 3600_000), null);
});

await check("with no sandbox origin the proxy is the workspace's own path (an opaque frame)", () => {
  delete process.env.EGGENT_MCP_APPS_ORIGIN;
  const where = sandbox.sandboxUrl("v", "board", "https://ws.example.test");
  assert.equal(where.separateOrigin, false);
  assert.match(where.url, /^\/api\/mcp-apps\/sandbox\//);
});

await check("an opaque proxy never keeps the workspace's origin; one on its own origin does", () => {
  assert.doesNotMatch(csp.proxyFrameSandbox(false), /allow-same-origin/);
  assert.match(csp.proxyFrameSandbox(true), /allow-same-origin/);
  for (const flags of [csp.proxyFrameSandbox(false), csp.proxyFrameSandbox(true)]) {
    assert.doesNotMatch(flags, /allow-top-navigation|allow-popups|allow-modals/);
    // A view's own download button (a file made in the page) works: without this the browser drops it.
    assert.match(flags, /allow-downloads/);
  }
  const inner = /"innerSandbox":"([^"]*)"/.exec(proxyPageHtml("https://ws.example.test", true))?.[1] ?? "";
  assert.match(inner, /allow-downloads/, "the inner frame passes the download on too");
});

await check("with one, each server gets an origin of its own", () => {
  process.env.EGGENT_MCP_APPS_ORIGIN = "https://{id}.apps.example.test";
  const a = sandbox.sandboxUrl("v", "board", "https://ws.example.test");
  const b = sandbox.sandboxUrl("v", "other", "https://ws.example.test");
  assert.equal(a.separateOrigin, true);
  assert.match(a.url, /^https:\/\/[a-f0-9]{16}\.apps\.example\.test\/api\/mcp-apps\/sandbox\//);
  assert.notEqual(new URL(a.url).origin, new URL(b.url).origin);
  process.env.EGGENT_MCP_APPS_ORIGIN = "javascript:alert(1)";
  assert.equal(sandbox.sandboxUrl("v", "board", "https://ws.example.test").separateOrigin, false);
  delete process.env.EGGENT_MCP_APPS_ORIGIN;
});

await check("the proxy page talks only to the chat's origin and loads the HTML once", () => {
  const html = proxyPageHtml("https://ws.example.test", false);
  assert.match(html, /"host":"https:\/\/ws\.example\.test"/);
  assert.match(html, /if \(event\.origin !== C\.host\) return;/);
  assert.match(html, /\|\| loaded\) return;/);
  assert.match(html, /window\.parent\.postMessage\(data, C\.host\)/);
  const headers = proxyPageHeaders({ csp: {} }, "https://ws.example.test");
  assert.match(headers["Content-Security-Policy"], /frame-ancestors https:\/\/ws\.example\.test$/);
  assert.match(headers["Content-Security-Policy"], /connect-src 'none'/);
  assert.equal(headers["Cache-Control"], "no-store");
});

console.log("who may call what");

const tools = [
  { name: "show", annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://x/view" } } },
  { name: "refresh", annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["app"] } } },
  { name: "add", _meta: { ui: { visibility: ["app"] } } },
  { name: "secret", annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["model"] } } },
  { name: "weird", _meta: { ui: { visibility: "app" } } },
];

await check("visibility defaults to both and a malformed one means nobody", () => {
  assert.equal(policy.visibleTo(tools[0], "app"), true);
  assert.equal(policy.visibleTo(tools[0], "model"), true);
  assert.equal(policy.visibleTo(tools[1], "model"), false);
  assert.equal(policy.visibleTo(tools[3], "app"), false);
  assert.equal(policy.visibleTo(tools[4], "app"), false);
  assert.equal(policy.toolResourceUri(tools[0]), "ui://x/view");
  assert.equal(policy.toolResourceUri({ name: "flat", _meta: { "ui/resourceUri": "ui://x/old" } }), "ui://x/old");
  assert.equal(policy.toolResourceUri({ name: "web", _meta: { ui: { resourceUri: "https://x.example.test" } } }), null);
});

await check("a view may not call a model-only tool, nor one that does not exist", () => {
  const secret = policy.decideAppToolCall({ tools, name: "secret", confirmed: true, alwaysAllowed: ["secret"] });
  assert.equal(secret.ok, false);
  assert.equal(!secret.ok && secret.code, "not-for-app");
  const missing = policy.decideAppToolCall({ tools, name: "nope", confirmed: true, alwaysAllowed: [] });
  assert.equal(!missing.ok && missing.code, "not-found");
});

await check("a tool that changes something needs the person's yes, once or always", () => {
  const ask = policy.decideAppToolCall({ tools, name: "add", confirmed: false, alwaysAllowed: [] });
  assert.equal(!ask.ok && ask.code, "confirm");
  assert.equal(policy.decideAppToolCall({ tools, name: "add", confirmed: true, alwaysAllowed: [] }).ok, true);
  assert.equal(policy.decideAppToolCall({ tools, name: "add", confirmed: false, alwaysAllowed: ["add"] }).ok, true);
  assert.equal(policy.decideAppToolCall({ tools, name: "refresh", confirmed: false, alwaysAllowed: [] }).ok, true);
});

console.log("from a tool result to a view");

await check("the adapter's marks are read from both tool paths", () => {
  const viaProxy = capture.uiToolCall("mcp", { tool: "board_show", args: { filter: "a" } }, { mode: "call", server: "board", tool: "board_show", uiOpen: false, uiViewer: "suppressed", uiUrl: "http://127.0.0.1:1/" });
  assert.deepEqual(viaProxy, { server: "board", tool: "board_show", args: { filter: "a" } });
  const direct = capture.uiToolCall("board_board_show", { filter: "b" }, { server: "board", tool: "board_show", uiOpen: false, uiViewer: undefined, uiUrl: undefined });
  assert.deepEqual(direct, { server: "board", tool: "board_show", args: { filter: "b" } });
  assert.equal(capture.uiToolCall("mcp", {}, { mode: "call", server: "board", tool: "x" }), null);
  assert.equal(capture.uiToolCall("mcp", {}, { error: "tool_error", server: "board", tool: "x", uiViewer: "suppressed" }), null);
});

await check("the localhost line goes, the rest of the answer stays", () => {
  assert.equal(capture.withoutLocalViewerLine("3 items\n\nMCP UI window was suppressed. Open manually: http://127.0.0.1:4100/?s=1"), "3 items");
  assert.equal(capture.withoutLocalViewerLine("done\n\nInteractive UI is open. I'll respond to your prompts and intents as you interact with it."), "done");
  assert.equal(capture.withoutLocalViewerLine("plain text"), "plain text");
  assert.ok(isAdapterViewerNotice("MCP UI window suppressed (MCP_UI_VIEWER=none). Open manually: http://127.0.0.1:1"));
  assert.ok(!isAdapterViewerNotice("Signed in to board"));
});

await check("the raw result comes from details, or from the file the adapter spilled it to", async () => {
  const raw = { content: [{ type: "text", text: "x" }], structuredContent: { a: 1 } };
  assert.deepEqual(await capture.rawToolResult({ mcpResult: raw }, []), raw);
  const file = path.join(root, "spill.json");
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.deepEqual(await capture.rawToolResult({ mcpResult: { omitted: true, fullResultPath: file } }, []), raw);
  assert.deepEqual(await capture.rawToolResult({}, [{ type: "text", text: "seen" }]), { content: [{ type: "text", text: "seen" }] });
});

await check("a stored call with a view is drawn again after a reload", () => {
  const ref = { viewId: "v1", toolCallId: "t1", server: "board", tool: "board_show", title: "Board show" };
  const [message] = chatMessagesToUIMessages([{
    id: "m1", role: "assistant", content: "", createdAt: new Date().toISOString(),
    parts: [{ type: "tool", toolCallId: "t1", toolName: "mcp", args: {}, output: "x", status: "completed", mcpApp: ref }],
  }]);
  const data = message.parts.find((part) => (part as { type: string }).type === "data-mcpApp") as { data?: unknown } | undefined;
  assert.deepEqual(data?.data, ref);
});

await check("context from a view: the latest per view, as a note, cut to size", async () => {
  assert.equal(contextText([{ type: "text", text: "picked row 3" }], { row: 3 }), "picked row 3\n{\"row\":3}");
  await store.saveViewContext("chat-1", "view-a", { server: "board", tool: "board_show", text: "first", updatedAt: "2026-01-01T00:00:00Z" });
  await store.saveViewContext("chat-1", "view-a", { server: "board", tool: "board_show", text: "second", updatedAt: "2026-01-01T00:00:01Z" });
  await store.saveViewContext("chat-1", "view-b", { server: "other", tool: "other_show", text: "x".repeat(20_000), updatedAt: "2026-01-01T00:00:02Z" });
  const note = await mcpAppContextNote("chat-1");
  assert.match(note, /not the person's words/);
  assert.match(note, /second/);
  assert.doesNotMatch(note, /first/);
  assert.ok(note.length < 9000);
  assert.equal(await mcpAppContextNote("chat-none"), "");
});

const { createMcpAppsExtension: makeExtension } = await import("../src/lib/pi/mcp-apps-extension.ts");
type Handler = (event: Record<string, unknown>) => Promise<unknown>;
const createMcpAppsExtension = (options: { chatId: string; scope: string }) =>
  makeExtension(options) as unknown as { factory: (pi: { on: (name: string, fn: Handler) => void }) => void };
const { handleViewRequest } = await import("../src/lib/mcp-apps/rpc.ts");
const { closeAppConnections } = await import("../src/lib/mcp-apps/connection.ts");

let viewId = "";
if (!adapterPresent) {
  for (const name of ["capture over a real server", "the view's requests", "routes"]) skip(name, "no pi-mcp-adapter: set EGGENT_MCP_ADAPTER_DIR");
} else {
  console.log("over a real MCP server, through the adapter's connection");

  await check("the extension keeps the view, says where it is and drops the localhost line", async () => {
    const handlers: Record<string, Handler> = {};
    const ext = createMcpAppsExtension({ chatId: "chat-1", scope: "none" });
    ext.factory({ on: (name, fn) => { handlers[name] = fn; } });
    const handler = handlers.tool_result;
    assert.ok(handler);
    const raw = { content: [{ type: "text", text: "1 item(s): first" }], structuredContent: { items: ["first"] } };
    const out = await handler({
      toolName: "mcp",
      toolCallId: "call-1",
      input: { tool: "board_show", args: { filter: "f" } },
      isError: false,
      content: [{ type: "text", text: "1 item(s): first\n\nMCP UI window was suppressed. Open manually: http://127.0.0.1:4100/" }],
      details: { mode: "call", server: "board", tool: "board_show", uiOpen: false, uiViewer: "suppressed", uiUrl: "http://127.0.0.1:4100/", mcpResult: raw },
    }) as { content: Array<{ text: string }>; details: Record<string, unknown> };
    const text = out.content.map((block) => block.text).join("");
    assert.doesNotMatch(text, /127\.0\.0\.1/);
    assert.match(text, /interactive view in the chat/);
    const ref = capture.mcpAppRefOf({ details: out.details });
    assert.ok(ref);
    assert.equal(ref.server, "board");
    assert.equal(ref.prefersBorder, true);
    viewId = ref.viewId;
    const view = await store.readView(viewId);
    assert.equal(view?.resourceUri, "ui://board/view");
    assert.deepEqual(view?.args, { filter: "f" });
    assert.deepEqual(view?.result, raw);
    const resource = await store.readResource(view!.resource);
    assert.match(resource!.html, /board view/);
    // The fixture declares one clean and one poisoned resource origin.
    assert.deepEqual(resource!.meta.csp?.resourceDomains, ["https://cdn.example.test"]);
  });

  await check("a tool with no view, or an error, is left as it was", async () => {
    const handlers: Record<string, Handler> = {};
    createMcpAppsExtension({ chatId: "chat-1", scope: "none" }).factory({ on: (name, fn) => { handlers[name] = fn; } });
    const handler = handlers.tool_result;
    assert.equal(await handler({ toolName: "read", toolCallId: "c", input: {}, isError: false, content: [], details: {} }), undefined);
    assert.equal(await handler({ toolName: "mcp", toolCallId: "c", input: {}, isError: true, content: [], details: { server: "board", tool: "board_show", uiViewer: "x" } }), undefined);
    const secret = await handler({ toolName: "mcp", toolCallId: "c", input: { tool: "board_secret" }, isError: false, content: [{ type: "text", text: "s" }], details: { server: "board", tool: "board_secret", uiViewer: "x" } }) as { details?: unknown };
    assert.equal(capture.mcpAppRefOf(secret), null);
  });

  console.log("the view's requests");
  const view = () => store.readView(viewId).then((value) => value!);

  await check("a view-only tool that reads runs, and the server sees exactly that call", async () => {
    fs.writeFileSync(callLog, "");
    const out = await handleViewRequest(await view(), "tools/call", { name: "board_refresh", arguments: {} });
    assert.equal(out.ok, true);
    assert.deepEqual((out as { result: { structuredContent: unknown } }).result.structuredContent, { items: ["first"] });
    assert.equal(fs.readFileSync(callLog, "utf-8").trim(), "board_refresh {}");
  });

  await check("a model-only tool is refused to the view and never reaches the server", async () => {
    fs.writeFileSync(callLog, "");
    const out = await handleViewRequest(await view(), "tools/call", { name: "board_secret", arguments: {} }, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(!out.ok && out.reason, "not-for-app");
    assert.equal(fs.readFileSync(callLog, "utf-8"), "");
  });

  await check("another server's tool cannot be reached from this view", async () => {
    fs.writeFileSync(callLog, "");
    const out = await handleViewRequest(await view(), "tools/call", { name: "other_refresh", arguments: {}, server: "other" }, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(!out.ok && out.reason, "not-found");
    assert.equal(fs.readFileSync(callLog, "utf-8"), "");
  });

  await check("a changing tool waits for the person's yes, then runs once", async () => {
    fs.writeFileSync(callLog, "");
    const ask = await handleViewRequest(await view(), "tools/call", { name: "board_add", arguments: { item: "second" } });
    assert.equal(!ask.ok && ask.reason, "confirm");
    assert.equal(fs.readFileSync(callLog, "utf-8"), "");
    const yes = await handleViewRequest(await view(), "tools/call", { name: "board_add", arguments: { item: "second" } }, { confirmed: true });
    assert.equal(yes.ok, true);
    assert.equal(fs.readFileSync(callLog, "utf-8").trim(), 'board_add {"item":"second"}');
  });

  await check("'always allow' is kept per server and tool", async () => {
    await store.updateConsent("board", { tool: "board_add", allow: true });
    const out = await handleViewRequest(await view(), "tools/call", { name: "board_add", arguments: { item: "third" } });
    assert.equal(out.ok, true);
    await store.updateConsent("board", { tool: "board_add", allow: false });
    const again = await handleViewRequest(await view(), "tools/call", { name: "board_add", arguments: { item: "fourth" } });
    assert.equal(!again.ok && again.reason, "confirm");
  });

  await check("resources/read goes to the same server; other methods are refused", async () => {
    const read = await handleViewRequest(await view(), "resources/read", { uri: "ui://board/view" });
    assert.equal(read.ok, true);
    const nope = await handleViewRequest(await view(), "sampling/createMessage", {});
    assert.equal(!nope.ok && nope.code, -32601);
  });

  console.log("routes");
  const { AUTH_COOKIE_NAME, createSessionToken } = await import("../src/lib/auth/session.ts");
  const rpcRoute = await import("../src/app/api/mcp-apps/rpc/route.ts");
  const viewsRoute = await import("../src/app/api/mcp-apps/views/[id]/route.ts");
  const sandboxRoute = await import("../src/app/api/mcp-apps/sandbox/[token]/route.ts");
  const resourcesRoute = await import("../src/app/api/mcp-apps/resources/[sha]/route.ts");
  const { refreshedView } = await import("../src/lib/mcp-apps/refresh.ts");
  const { readView, readResource } = await import("../src/lib/mcp-apps/store.ts");
  const ORIGIN = "https://workspace.example.test";
  const owner = await createSessionToken("owner@example.test", false);
  const stock = await createSessionToken("admin", true);
  function request(pathname: string, options: { cookie?: string | null; origin?: string | null; type?: string; body?: unknown } = {}) {
    const headers = new Headers({ host: new URL(ORIGIN).host });
    const cookie = options.cookie === undefined ? owner : options.cookie;
    if (cookie) headers.set("cookie", `${AUTH_COOKIE_NAME}=${cookie}`);
    const origin = options.origin === undefined ? ORIGIN : options.origin;
    if (origin) headers.set("origin", origin);
    if (options.body !== undefined) headers.set("content-type", options.type ?? "application/json");
    return new NextRequest(`${ORIGIN}${pathname}`, {
      method: options.body === undefined ? "GET" : "POST",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }
  const body = () => ({ viewId, method: "tools/call", params: { name: "board_refresh", arguments: {} } });

  await check("a view's request needs the session, this site and JSON", async () => {
    assert.equal((await rpcRoute.POST(request("/api/mcp-apps/rpc", { cookie: null, body: body() }))).status, 401);
    assert.equal((await rpcRoute.POST(request("/api/mcp-apps/rpc", { cookie: stock, body: body() }))).status, 401);
    assert.equal((await rpcRoute.POST(request("/api/mcp-apps/rpc", { origin: "https://other.example.test", body: body() }))).status, 403);
    assert.equal((await rpcRoute.POST(request("/api/mcp-apps/rpc", { type: "text/plain", body: body() }))).status, 415);
    const ok = await rpcRoute.POST(request("/api/mcp-apps/rpc", { body: body() }));
    assert.equal(ok.status, 200);
    assert.ok(((await ok.json()) as { result?: unknown }).result);
  });

  await check("the view's payload carries the proxy's key, and the proxy serves the declared policy", async () => {
    const response = await viewsRoute.GET(request(`/api/mcp-apps/views/${viewId}`), { params: Promise.resolve({ id: viewId }) });
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { sandboxUrl: string; separateOrigin: boolean; html: string; view: Record<string, unknown> };
    assert.equal(payload.separateOrigin, false);
    assert.equal(payload.view.resource, undefined);
    const token = payload.sandboxUrl.split("/").pop()!;
    const page = await sandboxRoute.GET(new NextRequest(`${ORIGIN}${payload.sandboxUrl}`), { params: Promise.resolve({ token }) });
    assert.equal(page.status, 200);
    const policyHeader = page.headers.get("content-security-policy") ?? "";
    assert.match(policyHeader, /connect-src https:\/\/api\.example\.test;/);
    assert.match(policyHeader, /frame-ancestors https:\/\/workspace\.example\.test/);
    assert.doesNotMatch(policyHeader, /bad\.example\.test/);
    const bad = await sandboxRoute.GET(new NextRequest(`${ORIGIN}/api/mcp-apps/sandbox/x.y`), { params: Promise.resolve({ token: "x.y" }) });
    assert.equal(bad.status, 403);
    assert.equal((await viewsRoute.GET(request(`/api/mcp-apps/views/${viewId}`, { cookie: null }), { params: Promise.resolve({ id: viewId }) })).status, 401);
  });

  await check("the payload names the page by hash; the page comes once, kept by the browser, behind the session", async () => {
    const response = await viewsRoute.GET(request(`/api/mcp-apps/views/${viewId}`), { params: Promise.resolve({ id: viewId }) });
    const payload = (await response.json()) as { html?: string; resource: string };
    assert.equal(payload.html, undefined);
    assert.match(payload.resource, /^[a-f0-9]{64}$/);
    const page = await resourcesRoute.GET(request(`/api/mcp-apps/resources/${payload.resource}`), { params: Promise.resolve({ sha: payload.resource }) });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("cache-control") ?? "", /immutable/);
    assert.match(page.headers.get("content-type") ?? "", /application\/json/);
    assert.match(((await page.json()) as { html: string }).html, /board view/);
    assert.equal((await resourcesRoute.GET(request(`/api/mcp-apps/resources/${payload.resource}`, { cookie: null }), { params: Promise.resolve({ sha: payload.resource }) })).status, 401);
    assert.equal((await resourcesRoute.GET(request("/api/mcp-apps/resources/x"), { params: Promise.resolve({ sha: "x" }) })).status, 404);
  });

  await check("a view drawn again moves to the page its server has now", async () => {
    const before = (await readView(viewId))!;
    fs.writeFileSync(path.join(root, "view-extra.html"), "<!-- new look -->");
    const moved = await refreshedView(before, Date.now() + 10 * 60 * 1000);
    assert.notEqual(moved.resource, before.resource);
    assert.match((await readResource(moved.resource))!.html, /new look/);
    assert.equal((await readView(viewId))!.resource, moved.resource);
    const same = await refreshedView(moved, Date.now() + 20 * 60 * 1000);
    assert.equal(same.resource, moved.resource);
  });

  await check("with a sandbox origin the proxy answers only on the server's own origin", async () => {
    process.env.EGGENT_MCP_APPS_ORIGIN = "https://{id}.apps.example.test";
    const where = sandbox.sandboxUrl(viewId, "board", ORIGIN);
    const token = where.url.split("/").pop()!;
    const right = await sandboxRoute.GET(new NextRequest(where.url, { headers: { host: new URL(where.url).host } }), { params: Promise.resolve({ token }) });
    assert.equal(right.status, 200);
    const wrong = await sandboxRoute.GET(new NextRequest(where.url, { headers: { host: "workspace.example.test" } }), { params: Promise.resolve({ token }) });
    assert.equal(wrong.status, 404);
    delete process.env.EGGENT_MCP_APPS_ORIGIN;
  });

  await closeAppConnections();
}

console.log("the chat's side of the bridge");
{
  // A window of our own, enough for the bridge: message events in, postMessage out.
  const target = new EventTarget() as EventTarget & Record<string, unknown>;
  (globalThis as Record<string, unknown>).window = target;
  const { McpAppHostBridge, messageText } = await import("../src/lib/mcp-apps/host-bridge.ts");
  const sent: Array<Record<string, unknown>> = [];
  const frameWindow = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
  const stranger = { postMessage: () => undefined };
  const deliver = (data: unknown, source: unknown = frameWindow) => {
    const event = new Event("message") as Event & Record<string, unknown>;
    Object.defineProperty(event, "data", { value: data });
    Object.defineProperty(event, "source", { value: source });
    Object.defineProperty(event, "origin", { value: "null" });
    target.dispatchEvent(event);
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  let broken = "";
  const calls: string[] = [];
  const bridge = new McpAppHostBridge({
    frame: { contentWindow: frameWindow } as unknown as HTMLIFrameElement,
    proxyOrigin: "*",
    html: "<p>view</p>",
    allow: "",
    toolInput: { q: 1 },
    toolResult: { content: [{ type: "text", text: "r" }] },
    hostContext: () => ({ theme: "dark", displayMode: "inline" }),
    hostCapabilities: { openLinks: {} },
    serverRequest: async (method) => { calls.push(method); return { ok: true }; },
    onMessage: async (text) => { calls.push(`message:${text}`); },
    onModelContext: async () => { calls.push("context"); },
    onOpenLink: async () => true,
    onDisplayMode: () => "fullscreen",
    onSize: () => undefined,
    onBroken: (reason) => { broken = reason; },
  });

  await check("the HTML goes once, when the proxy is ready; a second 'ready' closes the frame", async () => {
    deliver({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, "ui/notifications/sandbox-resource-ready");
    assert.equal((sent[0].params as { html: string }).html, "<p>view</p>");
    deliver({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} });
    assert.equal(sent.length, 1);
    assert.match(broken, /reloaded/);
  });

  await check("nobody but the card's own frame is listened to", async () => {
    sent.length = 0;
    deliver({ jsonrpc: "2.0", id: 9, method: "ui/initialize", params: {} }, stranger);
    await tick();
    assert.equal(sent.length, 0);
  });

  await check("server requests wait for the handshake; then input and result follow it", async () => {
    sent.length = 0;
    deliver({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } });
    await tick();
    assert.equal((sent[0].error as { code: number }).code, -32000);
    assert.deepEqual(calls, []);
    sent.length = 0;
    deliver({ jsonrpc: "2.0", id: 2, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    await tick();
    assert.equal((sent[0].result as { protocolVersion: string }).protocolVersion, "2026-01-26");
    assert.equal((sent[0].result as { hostContext: { theme: string } }).hostContext.theme, "dark");
    sent.length = 0;
    deliver({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    assert.deepEqual(sent.map((message) => message.method), ["ui/notifications/tool-input", "ui/notifications/tool-result"]);
    assert.deepEqual((sent[0].params as { arguments: unknown }).arguments, { q: 1 });
  });

  await check("requests after the handshake reach the card; bad links and unknown methods do not", async () => {
    sent.length = 0;
    deliver({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "x" } });
    deliver({ jsonrpc: "2.0", id: 4, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "hi" }] } });
    deliver({ jsonrpc: "2.0", id: 5, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
    deliver({ jsonrpc: "2.0", id: 6, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
    deliver({ jsonrpc: "2.0", id: 7, method: "ui/whatever", params: {} });
    deliver({ jsonrpc: "2.0", id: 8, method: "ping" });
    await tick();
    const byId = new Map(sent.map((message) => [message.id, message]));
    assert.deepEqual(calls, ["tools/call", "message:hi"]);
    assert.equal((byId.get(5)?.error as { code: number }).code, -32000);
    assert.deepEqual(byId.get(6)?.result, { mode: "fullscreen" });
    assert.equal((byId.get(7)?.error as { code: number }).code, -32601);
    assert.deepEqual(byId.get(8)?.result, {});
  });

  await check("a message must be the person's text", () => {
    assert.equal(messageText({ role: "user", content: { type: "text", text: " a " } }), "a");
    assert.equal(messageText({ role: "assistant", content: [{ type: "text", text: "x" }] }), "");
    assert.equal(messageText({ role: "user", content: [{ type: "image", data: "x" }] }), "");
  });
  bridge.dispose();
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${ran - failed}/${ran} passed${skipped ? `, ${skipped} skipped` : ""}`);
if (realAgentDir === undefined && !adapterPresent) console.log("(set EGGENT_MCP_ADAPTER_DIR to run the server checks)");
process.exit(failed ? 1 : 0);
