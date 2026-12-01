import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { installMcpRefreshGuard } from "@/lib/mcp/refresh-guard";

/**
 * A project's MCP servers, and who may start them.
 *
 * pi-mcp-adapter starts a server from a project's .mcp.json only once somebody
 * has allowed it. With a card to show, it asks; with no way to show one - an
 * external-API or messenger turn, a helper, a scheduled run - the server is
 * skipped, and the agent then tells the person that a tool they connected does
 * not exist.
 *
 * Where a deployment says so, the workspace's own files count as allowed: the
 * agent running there already has a shell, so a server is one more command it
 * could have run anyway, and the question protects nothing. A public link never
 * reaches this - a session answering one loads no extensions at all.
 */
export function mcpWorkspaceTrusted(): boolean {
  return process.env.EGGENT_MCP_TRUST_WORKSPACE === "1";
}

const APPROVAL_QUESTION = /^Allow project MCP server\b/;

/** Answering yes is what makes the adapter keep its own record of the approval. */
export function isProjectMcpApprovalQuestion(title: string): boolean {
  return APPROVAL_QUESTION.test(title);
}

const ADAPTER_CONFIG = "mcp-adapter.json";

/** Views of MCP tools are drawn in the chat unless EGGENT_MCP_APPS=off (lib/mcp-apps/sandbox.ts). */
export function mcpAppViewsWanted(): boolean {
  return process.env.EGGENT_MCP_APPS?.trim().toLowerCase() !== "off";
}

/**
 * Where OAuth tokens of an MCP server are kept, unless somebody chose already.
 *
 * The adapter keeps them in the OS credential store by default, and a Linux
 * server - a Docker container above all - has none: every sign-in fails with
 * "Failed to read OAuth credentials ... from the OS secure credential store"
 * before the person is even sent to the provider. The adapter's own answer for
 * a headless machine is an AES-GCM file in the agent dir, keyed by
 * PI_MCP_ADAPTER_OAUTH_FILE_KEY; the key is made once and kept beside it, 0600.
 * It protects nothing from the agent (it has a shell), which is true of the
 * credential store in a container too. EGGENT_MCP_OAUTH_STORE=keyring keeps
 * the adapter's default.
 */
const OAUTH_KEY_ENV = "PI_MCP_ADAPTER_OAUTH_FILE_KEY";
const OAUTH_KEY_FILE = "mcp-oauth-key";

export function mcpOAuthFileStoreWanted(): boolean {
  const choice = process.env.EGGENT_MCP_OAUTH_STORE?.trim();
  if (choice === "keyring") return false;
  if (choice === "file") return true;
  return process.platform === "linux";
}

function canonicalKey(value: string | undefined): boolean {
  if (!value) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value;
}

/** Makes sure the adapter can open its encrypted file store in this process. */
export function ensureMcpOAuthFileKey(agentDir: string): boolean {
  if (canonicalKey(process.env[OAUTH_KEY_ENV])) return true;
  const file = path.join(agentDir, OAUTH_KEY_FILE);
  let key: string | undefined;
  try {
    key = fs.readFileSync(file, "utf-8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!canonicalKey(key)) {
    if (key !== undefined) {
      // A key that does not read as one is not ours to replace: tokens may sit behind it.
      console.warn(`MCP: ${file} does not hold a 32-byte base64 key; OAuth stays on the adapter's default`);
      return false;
    }
    key = crypto.randomBytes(32).toString("base64");
    fs.mkdirSync(agentDir, { recursive: true });
    try {
      fs.writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      key = fs.readFileSync(file, "utf-8").trim();
      if (!canonicalKey(key)) return false;
    }
  }
  process.env[OAUTH_KEY_ENV] = key;
  return true;
}

/**
 * The adapter's user-global settings, written by us: who may start a project's
 * servers (only where the deployment trusts the workspace), and where OAuth
 * tokens are kept. Read only from this file: a project's own .mcp.json cannot
 * grant itself either. The adapter asks nobody in a session with no UI at all,
 * and goes by projectServers instead.
 */
export function ensureMcpTrustPolicy(agentDir: string): void {
  // Every copy of the adapter in this process refreshes an OAuth token through
  // one guard, so a rotating refresh token is never presented twice.
  installMcpRefreshGuard();
  const trust = mcpWorkspaceTrusted();
  const fileStore = mcpOAuthFileStoreWanted();
  const apps = mcpAppViewsWanted();
  // The view of a tool is drawn in the chat (lib/mcp-apps): the adapter's own
  // local viewer - a browser tab or a window on this machine - stays shut.
  if (apps) process.env.MCP_UI_VIEWER = "none";
  // Signing a server out from the settings page goes through the adapter's
  // store from another module copy; the session's copy must not answer from a
  // cache of tokens that are gone.
  if (fileStore) process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE ??= "1";
  const file = path.join(agentDir, ADAPTER_CONFIG);
  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    config = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Somebody's own file that does not parse is theirs to fix, not ours to replace.
      console.warn(`MCP: left ${file} alone: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  const settings = (config.settings && typeof config.settings === "object" && !Array.isArray(config.settings)
    ? config.settings
    : {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...settings };
  if (trust) next.projectServers = "allow";
  // Somebody who chose a store, or a folder for the old plain files, chose.
  if (fileStore && settings.oauthCredentialStore === undefined && settings.oauthDir === undefined) {
    if (ensureMcpOAuthFileKey(agentDir)) next.oauthCredentialStore = "encrypted-file";
  } else if (settings.oauthCredentialStore === "encrypted-file") {
    ensureMcpOAuthFileKey(agentDir);
  }
  // The raw MCP result of a direct tool rides in its details (the proxy tool's
  // always does), so a view gets structuredContent as the server sent it.
  // Somebody's own choice stands.
  if (apps && settings.directToolResultDetails === undefined) next.directToolResultDetails = "bounded";
  // One way to add a server: upsert_mcp_server (and the settings page), which
  // write it to .mcp.json with this workspace's sign-in return. The adapter's
  // own mcp({ action: "install" }) adds one past both and starts its sign-in on
  // a 127.0.0.1 address at once. Somebody's own choice stands.
  if (settings.allowInstall === undefined) next.allowInstall = false;
  if (
    next.allowInstall === settings.allowInstall &&
    next.projectServers === settings.projectServers &&
    next.oauthCredentialStore === settings.oauthCredentialStore &&
    next.directToolResultDetails === settings.directToolResultDetails
  ) return;
  const written = { mcpServers: {}, ...config, settings: next };
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(temporary, `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

const RUNTIME_REGISTER_EVENT = "pi-mcp-adapter:runtime-register:v1";
const RUNTIME_REGISTER_VERSION = 1;

type ExtensionEvents = { emit(channel: string, data: unknown): void };

/**
 * Tell a running adapter about a server just written to .mcp.json, so it can be
 * used in the same turn - the adapter's own way in, for servers that appear after
 * it started. Fails closed: a name it already holds, or no adapter, answers false,
 * and the server comes into use with the next session instead.
 */
export function registerMcpServerNow(events: ExtensionEvents | null, name: string, definition: unknown): boolean {
  if (!events || !mcpWorkspaceTrusted()) return false;
  const request: { version: number; name: string; definition: unknown; result?: { ok: boolean } } = {
    version: RUNTIME_REGISTER_VERSION,
    name,
    definition,
  };
  try {
    events.emit(RUNTIME_REGISTER_EVENT, request);
  } catch {
    return false;
  }
  return request.result?.ok === true;
}
