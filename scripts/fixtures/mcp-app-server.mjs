#!/usr/bin/env node
/**
 * A small MCP server with an interactive view, for the MCP Apps tests and for
 * checking the card in a browser. Speaks stdio, or Streamable HTTP when given
 * `--http <port>`. FIXTURE_PREFIX renames its tools so two copies can stand
 * for two different servers.
 *
 * Tools (prefix "board" by default):
 *   <p>_show      the view's tool, visible to the model and the view, read-only
 *   <p>_refresh   view only, read-only
 *   <p>_add       view only, changes something (no readOnlyHint)
 *   <p>_secret    model only: the view must never reach it
 */
import fs from "node:fs";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const prefix = process.env.FIXTURE_PREFIX || "board";
const VIEW_URI = `ui://${prefix}/view`;
const MIME = "text/html;profile=mcp-app";
const items = ["first"];
let calls = [];

const VIEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>${prefix} view</title>
<style>body{font:14px system-ui;margin:0;padding:12px;color:var(--color-text-primary,#111);background:var(--color-background-primary,#fff)}button{margin:2px}</style>
</head><body>
<h3 id="title">${prefix}</h3>
<div id="status">starting</div>
<ul id="items"></ul>
<div>
<button id="refresh">Refresh</button>
<button id="add">Add item</button>
<button id="secret">Call model-only</button>
<button id="other">Call other server</button>
<button id="message">Send message</button>
<button id="context">Update context</button>
<button id="full">Full screen</button>
<button id="link">Open link</button>
</div>
<pre id="log" style="white-space:pre-wrap;font-size:11px"></pre>
<script>
let id = 0; const pending = new Map();
const log = (t) => { document.getElementById("log").textContent += t + "\\n"; };
function request(method, params) {
  const rid = ++id;
  parent.postMessage({ jsonrpc: "2.0", id: rid, method, params }, "*");
  return new Promise((resolve, reject) => pending.set(rid, { resolve, reject }));
}
function notify(method, params) { parent.postMessage({ jsonrpc: "2.0", method, params }, "*"); }
window.__fixture = { request, notify, events: [] };
function render(result) {
  const list = (result && result.structuredContent && result.structuredContent.items) || [];
  document.getElementById("items").innerHTML = list.map((i) => "<li>" + String(i).replace(/</g, "&lt;") + "</li>").join("");
}
window.addEventListener("message", (event) => {
  const data = event.data || {};
  window.__fixture.events.push(data.method || ("reply:" + data.id));
  if (data.id !== undefined && pending.has(data.id) && !data.method) {
    const p = pending.get(data.id); pending.delete(data.id);
    if (data.error) p.reject(data.error); else p.resolve(data.result);
    return;
  }
  if (data.method === "ui/notifications/tool-input") log("input " + JSON.stringify(data.params.arguments));
  if (data.method === "ui/notifications/tool-result") { render(data.params); document.getElementById("status").textContent = "result"; }
  if (data.method === "ui/notifications/tool-cancelled") document.getElementById("status").textContent = "cancelled";
  if (data.method === "ui/notifications/host-context-changed") log("context " + JSON.stringify(data.params));
  if (data.method === "ui/resource-teardown") parent.postMessage({ jsonrpc: "2.0", id: data.id, result: {} }, "*");
  if (data.method === "ping") parent.postMessage({ jsonrpc: "2.0", id: data.id, result: {} }, "*");
});
async function start() {
  const init = await request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "fixture", version: "1" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } });
  window.__fixture.init = init;
  document.getElementById("status").textContent = "initialized " + (init.hostContext && init.hostContext.theme);
  notify("ui/notifications/initialized", {});
  const report = () => notify("ui/notifications/size-changed", { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
  new ResizeObserver(report).observe(document.body);
  report();
}
const act = (name, fn) => document.getElementById(name).onclick = () => fn().then((r) => { log(name + " ok " + JSON.stringify(r).slice(0, 200)); return r; }, (e) => log(name + " error " + JSON.stringify(e)));
act("refresh", async () => { const r = await request("tools/call", { name: "${prefix}_refresh", arguments: {} }); render(r); return r; });
act("add", async () => { const r = await request("tools/call", { name: "${prefix}_add", arguments: { item: "item " + Date.now() % 1000 } }); render(r); return r; });
act("secret", () => request("tools/call", { name: "${prefix}_secret", arguments: {} }));
act("other", () => request("tools/call", { name: "other_refresh", arguments: {} }));
act("message", () => request("ui/message", { role: "user", content: [{ type: "text", text: "Hello from the ${prefix} view" }] }));
act("context", () => request("ui/update-model-context", { content: [{ type: "text", text: "The person is looking at ${prefix} items: " + items.length }], structuredContent: { selected: "first" } }));
act("full", () => request("ui/request-display-mode", { mode: "fullscreen" }));
act("link", () => request("ui/open-link", { url: "https://example.test/" }));
start().catch((e) => log("init failed " + JSON.stringify(e)));
</script></body></html>`;

function result(text) {
  return { content: [{ type: "text", text }], structuredContent: { items: [...items] } };
}

function tools() {
  return [
    {
      name: `${prefix}_show`,
      description: `Shows the ${prefix} items in an interactive view.`,
      inputSchema: { type: "object", properties: { filter: { type: "string" } } },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: VIEW_URI } },
    },
    {
      name: `${prefix}_refresh`,
      description: "Reloads the items (for the view).",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: VIEW_URI, visibility: ["app"] } },
    },
    {
      name: `${prefix}_add`,
      description: "Adds an item (for the view).",
      inputSchema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
      _meta: { ui: { resourceUri: VIEW_URI, visibility: ["app"] } },
    },
    {
      name: `${prefix}_secret`,
      description: "Model only.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["model"] } },
    },
  ];
}

function createServer() {
  const server = new Server({ name: `${prefix}-fixture`, version: "1.0.0" }, { capabilities: { tools: {}, resources: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    calls.push(name);
    if (process.env.FIXTURE_CALL_LOG) {
      const fs = await import("node:fs");
      fs.appendFileSync(process.env.FIXTURE_CALL_LOG, `${name} ${JSON.stringify(request.params.arguments ?? {})}\n`);
    }
    if (name === `${prefix}_show` || name === `${prefix}_refresh`) return result(`${items.length} item(s): ${items.join(", ")}`);
    if (name === `${prefix}_add`) {
      items.push(String(request.params.arguments?.item ?? "item"));
      return result(`added; ${items.length} item(s)`);
    }
    if (name === `${prefix}_secret`) return { content: [{ type: "text", text: "the secret" }] };
    return { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{ uri: VIEW_URI, name: `${prefix} view`, mimeType: MIME }],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== VIEW_URI) throw new Error(`no resource ${request.params.uri}`);
    return {
      contents: [{
        uri: VIEW_URI,
        mimeType: MIME,
        // A test can ship a newer page: FIXTURE_VIEW_EXTRA names a file whose text is added when it exists.
        text: VIEW_HTML + (process.env.FIXTURE_VIEW_EXTRA && fs.existsSync(process.env.FIXTURE_VIEW_EXTRA) ? fs.readFileSync(process.env.FIXTURE_VIEW_EXTRA, "utf-8") : ""),
        _meta: { ui: { csp: { connectDomains: ["https://api.example.test"], resourceDomains: ["https://cdn.example.test", "https://bad.example.test; script-src *"] }, prefersBorder: true, permissions: { clipboardWrite: {} } } },
      }],
    };
  });
  return server;
}

const httpIndex = process.argv.indexOf("--http");
if (httpIndex > 0) {
  const port = Number(process.argv[httpIndex + 1] || 3401);
  http.createServer(async (req, res) => {
    if (!req.url?.startsWith("/mcp")) { res.writeHead(404).end(); return; }
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => transport.handleRequest(req, res, body ? JSON.parse(body) : undefined));
  }).listen(port, "127.0.0.1", () => console.error(`fixture MCP on http://127.0.0.1:${port}/mcp`));
} else {
  await createServer().connect(new StdioServerTransport());
}
