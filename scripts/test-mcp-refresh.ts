/**
 * Two copies of pi-mcp-adapter in one process - the agent's session and the
 * workspace's own connection for interactive views - must never present one
 * rotating refresh token twice. A server that treats a reused refresh token as
 * theft (Sendforsign does) revokes the whole grant, and the person has to sign
 * in again.
 *
 * Real code: two separate copies of the adapter's dist (so two module graphs,
 * as pi's and ours are), one encrypted token store, the workspace's view
 * connection (lib/mcp-apps/connection.ts) as one of them, and a local OAuth +
 * MCP server that rotates refresh tokens and revokes on reuse. Both copies meet
 * an expired access token at the same moment. Without the guard the grant is
 * revoked (the failure this exists for); with it, one refresh goes out and
 * both copies work.
 *
 * Needs pi-mcp-adapter: EGGENT_MCP_ADAPTER_DIR=<package dir>. No network.
 *   npm run test:mcp-refresh
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const adapterDir = process.env.EGGENT_MCP_ADAPTER_DIR ?? process.env.EGGENT_MCP_ADAPTER ?? "/opt/eggent-pi-seed/npm/node_modules/pi-mcp-adapter";
const SERVER = "rotating";

type Report = { refreshes: number; reuses: number; revoked: boolean; session: string; view: string };

async function runCase(guarded: boolean): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-refresh-"));
  process.chdir(root);
  fs.mkdirSync(path.join(root, "data", "projects"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  process.env.EGGENT_MCP_OAUTH_STORE = "file";
  process.env.EGGENT_MCP_APPS = "on";
  delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;

  // Two copies of the adapter's dist beside each other, resolving the same dependencies.
  const copies = path.join(root, "copies");
  for (const name of ["session", "view"]) {
    fs.mkdirSync(path.join(copies, name), { recursive: true });
    fs.cpSync(path.join(adapterDir, "dist"), path.join(copies, name, "dist"), { recursive: true });
    fs.copyFileSync(path.join(adapterDir, "package.json"), path.join(copies, name, "package.json"));
  }
  fs.symlinkSync(path.dirname(adapterDir), path.join(copies, "node_modules"));
  process.env.EGGENT_MCP_ADAPTER_DIR = path.join(copies, "view");

  // The OAuth + MCP server: refresh tokens rotate; a used one coming back revokes everything.
  let access = "none-valid-yet";
  let refresh = "refresh-0";
  const used = new Set<string>();
  let revoked = false;
  let refreshes = 0;
  let reuses = 0;
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      const url = new URL(req.url ?? "/", base);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server") || url.pathname.startsWith("/.well-known/openid-configuration")) {
        return json(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/token") {
        const params = new URLSearchParams(body);
        if (params.get("grant_type") !== "refresh_token") return json(400, { error: "unsupported_grant_type" });
        refreshes += 1;
        const presented = params.get("refresh_token") ?? "";
        if (revoked) return json(400, { error: "invalid_grant" });
        if (used.has(presented)) {
          reuses += 1;
          revoked = true;
          return json(400, { error: "invalid_grant", error_description: "refresh token reused: grant revoked" });
        }
        if (presented !== refresh) return json(400, { error: "invalid_grant" });
        used.add(presented);
        // A token endpoint that takes a moment, as a real one does: the second copy arrives meanwhile.
        await new Promise((resolve) => setTimeout(resolve, 150));
        access = `access-${crypto.randomUUID()}`;
        refresh = `refresh-${crypto.randomUUID()}`;
        return json(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh });
      }
      if (url.pathname === "/mcp") {
        const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        if (revoked || bearer !== access) {
          res.writeHead(401, { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
          return res.end();
        }
        const mcp = new Server({ name: "rotating", version: "1" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] }));
        mcp.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "pong" }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => { void transport.close(); void mcp.close(); });
        await mcp.connect(transport);
        return transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const serverUrl = `${base}/mcp`;
  fs.writeFileSync(path.join(root, "data", "projects", ".mcp.json"), JSON.stringify({ mcpServers: { [SERVER]: { url: serverUrl } } }));

  // The settings file and the store's key, as a workspace has them.
  const { ensureMcpTrustPolicy } = await import("../src/lib/pi/mcp-trust.ts");
  if (!guarded) process.env.EGGENT_TEST_NO_REFRESH_GUARD = "1";
  ensureMcpTrustPolicy(process.env.PI_CODING_AGENT_DIR);

  // A signed-in server whose access token just expired.
  const imp = (copy: string, file: string) => import(pathToFileURL(path.join(copies, copy, "dist", file)).href);
  const auth = await imp("session", "mcp-auth.js");
  const options = auth.getAuthStorageOptions(undefined, path.join(root, "data", "projects"), "encrypted-file");
  auth.saveAuthEntry(SERVER, {
    tokens: { accessToken: "expired-access", refreshToken: "refresh-0", expiresAt: Math.floor(Date.now() / 1000) - 30, issuer: base },
    clientInfo: { clientId: "client-1", issuer: base, redirectUris: ["http://127.0.0.1:1/callback"] },
    serverUrl,
  }, serverUrl, options);

  // The "session": the other copy, set up as pi-mcp-adapter sets itself up.
  const [{ McpServerManager }, flow, config] = await Promise.all([imp("session", "server-manager.js"), imp("session", "mcp-auth-flow.js"), imp("session", "config.js")]);
  const cwd = path.join(root, "data", "projects");
  const loaded = config.loadMcpConfig(undefined, cwd);
  const sessionManager = new McpServerManager(cwd);
  sessionManager.setAuthStorageOptions(auth.getAuthStorageOptions(loaded.settings?.oauthDir, cwd, loaded.settings?.oauthCredentialStore));
  sessionManager.setOAuthRuntime(flow.createOAuthRuntime());

  const { appConnection, closeAppConnections } = await import("../src/lib/mcp-apps/connection.ts");
  const describe = (outcome: PromiseSettledResult<{ status?: string }>) =>
    outcome.status === "fulfilled" ? String(outcome.value?.status) : `rejected: ${(outcome.reason as Error)?.message ?? outcome.reason}`.slice(0, 160);
  const [session, view] = await Promise.allSettled([
    sessionManager.connect(SERVER, loaded.mcpServers[SERVER]),
    appConnection("none", SERVER),
  ]);
  const report: Report = { refreshes, reuses, revoked, session: describe(session), view: describe(view) };
  await Promise.allSettled([sessionManager.closeAll(), closeAppConnections()]);
  server.close();
  process.stdout.write(`\nREPORT${JSON.stringify(report)}\n`);
  process.exit(0);
}

const onlyCase = process.argv[2];
if (onlyCase) {
  await runCase(onlyCase === "guarded");
} else if (!fs.existsSync(path.join(adapterDir, "dist", "server-manager.js"))) {
  console.log("skipped: no pi-mcp-adapter (set EGGENT_MCP_ADAPTER_DIR)");
} else {
  const self = fileURLToPath(import.meta.url);
  const inCase = (name: string): Report => {
    const out = spawnSync(process.execPath, [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
      "--import", path.resolve("scripts/alias-loader-register.mjs"), self, name,
    ], { encoding: "utf-8", timeout: 120_000, cwd: process.cwd(), env: { ...process.env, EGGENT_MCP_ADAPTER_DIR: adapterDir } });
    const line = out.stdout.split("\n").find((entry) => entry.startsWith("REPORT"));
    if (!line) throw new Error(`no report (status ${out.status}): ${(out.stderr || out.stdout).slice(-1500)}`);
    return JSON.parse(line.slice("REPORT".length)) as Report;
  };
  let failed = 0;
  const check = (title: string, fn: () => void) => {
    try { fn(); console.log(`  ok    ${title}`); } catch (error) { failed += 1; console.log(`  FAIL  ${title}: ${error instanceof Error ? error.message : String(error)}`); }
  };
  console.log("One rotating refresh token, two copies of the adapter\n");
  const bare = inCase("unguarded");
  check("without the guard the race reproduces: the token goes out twice and the grant is revoked", () => {
    assert.ok(bare.reuses >= 1 && bare.revoked, JSON.stringify(bare));
  });
  const safe = inCase("guarded");
  check("with the guard one refresh goes out, nothing is revoked", () => {
    assert.equal(safe.reuses, 0, JSON.stringify(safe));
    assert.equal(safe.revoked, false, JSON.stringify(safe));
    assert.equal(safe.refreshes, 1, JSON.stringify(safe));
  });
  check("and both the session and the view are connected", () => {
    assert.equal(safe.session, "connected", JSON.stringify(safe));
    assert.equal(safe.view, "connected", JSON.stringify(safe));
  });
  console.log(`\n${failed ? `${failed} failed` : "all passed"}`);
  process.exit(failed ? 1 : 0);
}
