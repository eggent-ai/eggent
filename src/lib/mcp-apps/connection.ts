import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureMcpTrustPolicy } from "@/lib/pi/mcp-trust";
import { getWorkDir } from "@/lib/storage/project-store";
import type { McpAppTool, McpCallToolResult } from "@/lib/mcp-apps/types";

/**
 * The workspace's own connection to an MCP server, for its views.
 *
 * The agent's connection lives in its session, and the session is disposed
 * when the turn ends - while the person may go on working in the view for an
 * hour. So the server keeps a connection of its own per (scope, server): made
 * by pi-mcp-adapter's own manager, loaded from the same agent dir the sessions
 * load it from, with the scope's MCP config read by the adapter's own loader.
 * Same transport, same headers, the same OAuth tokens from the same store, the
 * same `io.modelcontextprotocol/ui` capability - only a second connection.
 * Made when a view first needs it, closed after ten idle minutes.
 */

const IDLE_MS = 10 * 60_000;

type Manager = {
  connect(name: string, definition: unknown, signal?: AbortSignal): Promise<Connection>;
  getConnection(name: string): Connection | undefined;
  readResource(name: string, uri: string, signal?: AbortSignal): Promise<{ contents?: unknown[] }>;
  close(name: string): Promise<void>;
  setAuthStorageOptions?(options: unknown): void;
  setOAuthRuntime?(runtime: unknown): void;
  setDefaultRequestTimeoutMs?(ms: number | undefined): void;
};
type Connection = {
  status: "connected" | "closed" | "needs-auth";
  tools: McpAppTool[];
  client: {
    callTool(params: { name: string; arguments?: Record<string, unknown> }, options?: unknown): Promise<McpCallToolResult>;
    listTools?(params?: unknown, options?: unknown): Promise<{ tools: McpAppTool[]; nextCursor?: string }>;
    getServerVersion?(): { description?: unknown } | undefined;
  };
};

type AdapterModules = {
  McpServerManager: new (cwd?: string) => Manager;
  loadMcpConfig: (overridePath: string | undefined, cwd: string) => { mcpServers?: Record<string, unknown>; settings?: Record<string, unknown> };
  getAuthStorageOptions?: (oauthDir: unknown, cwd?: string, store?: unknown) => unknown;
  createOAuthRuntime?: (signal?: AbortSignal) => unknown;
};

export class McpAppConnectionError extends Error {
  readonly code: "no-adapter" | "no-server" | "needs-auth" | "failed";
  constructor(code: McpAppConnectionError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

let modules: Promise<AdapterModules | null> | null = null;

/** Where the adapter is: the agent dir the sessions use, or a test's own. */
export function adapterDir(): string {
  const override = process.env.EGGENT_MCP_ADAPTER_DIR?.trim();
  if (override) return override;
  return path.join(getAgentDir(), "npm", "node_modules", "pi-mcp-adapter");
}

async function load(): Promise<AdapterModules | null> {
  const base = adapterDir();
  const file = (name: string) => path.join(base, "dist", name);
  if (!fs.existsSync(file("server-manager.js")) || !fs.existsSync(file("config.js"))) return null;
  const imp = (name: string) => import(/* webpackIgnore: true */ pathToFileURL(file(name)).href);
  try {
    const [manager, config, auth, flow] = await Promise.all([
      imp("server-manager.js"),
      imp("config.js"),
      fs.existsSync(file("mcp-auth.js")) ? imp("mcp-auth.js") : Promise.resolve({}),
      fs.existsSync(file("mcp-auth-flow.js")) ? imp("mcp-auth-flow.js") : Promise.resolve({}),
    ]);
    if (typeof manager.McpServerManager !== "function" || typeof config.loadMcpConfig !== "function") return null;
    return {
      McpServerManager: manager.McpServerManager,
      loadMcpConfig: config.loadMcpConfig,
      getAuthStorageOptions: auth.getAuthStorageOptions,
      createOAuthRuntime: flow.createOAuthRuntime,
    };
  } catch (error) {
    console.warn("[mcp-apps] could not load the MCP adapter:", error instanceof Error ? error.message : error);
    return null;
  }
}

function adapter(): Promise<AdapterModules | null> {
  modules ??= load().then((value) => {
    if (!value) modules = null;
    return value;
  });
  return modules;
}

interface Entry {
  manager: Manager;
  server: string;
  ready: Promise<Connection>;
  timer?: ReturnType<typeof setTimeout>;
}

const store = globalThis as typeof globalThis & { __eggentMcpAppConnections?: Map<string, Entry> };
function entries(): Map<string, Entry> {
  store.__eggentMcpAppConnections ??= new Map();
  return store.__eggentMcpAppConnections;
}

function keyOf(scope: string, server: string): string {
  return `${scope}\u0000${server}`;
}

function scheduleClose(key: string, entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (entries().get(key) !== entry) return;
    entries().delete(key);
    void entry.manager.close(entry.server).catch(() => {});
  }, IDLE_MS);
  entry.timer.unref?.();
}

async function open(scope: string, server: string): Promise<Entry> {
  const mods = await adapter();
  if (!mods) throw new McpAppConnectionError("no-adapter", "The MCP adapter is not installed in this workspace.");
  ensureMcpTrustPolicy(getAgentDir());
  const cwd = getWorkDir(scope);
  const config = mods.loadMcpConfig(undefined, cwd);
  const definition = config.mcpServers?.[server];
  if (!definition) throw new McpAppConnectionError("no-server", `No MCP server named "${server}" here.`);
  const manager = new mods.McpServerManager(cwd);
  const settings = config.settings ?? {};
  try {
    const options = mods.getAuthStorageOptions?.(settings.oauthDir, cwd, settings.oauthCredentialStore);
    if (options !== undefined) manager.setAuthStorageOptions?.(options);
  } catch (error) {
    console.warn("[mcp-apps] OAuth store options:", error instanceof Error ? error.message : error);
  }
  if (mods.createOAuthRuntime) manager.setOAuthRuntime?.(mods.createOAuthRuntime());
  manager.setDefaultRequestTimeoutMs?.(typeof settings.requestTimeoutMs === "number" ? settings.requestTimeoutMs : undefined);
  const entry: Entry = {
    manager,
    server,
    ready: manager.connect(server, definition).then((connection) => {
      if (connection.status === "needs-auth") {
        throw new McpAppConnectionError("needs-auth", `${server} asks to sign in again. Ask the agent in the chat to use it, and sign in.`);
      }
      return connection;
    }),
  };
  return entry;
}

/** The connection for a scope's server, made on first use. */
export async function appConnection(scope: string, server: string): Promise<Connection> {
  const key = keyOf(scope, server);
  let entry = entries().get(key);
  if (!entry) {
    entry = await open(scope, server);
    entries().set(key, entry);
    entry.ready.catch(() => {
      if (entries().get(key) === entry) entries().delete(key);
      void entry!.manager.close(server).catch(() => {});
    });
  }
  scheduleClose(key, entry);
  const connection = await entry.ready;
  if (connection.status !== "connected") {
    entries().delete(key);
    throw new McpAppConnectionError("failed", `${server} is not connected.`);
  }
  return connection;
}

/** The server's tools, as listed on connecting (the adapter keeps them current). */
export async function appTools(scope: string, server: string): Promise<McpAppTool[]> {
  return (await appConnection(scope, server)).tools ?? [];
}

export async function appReadResource(scope: string, server: string, uri: string): Promise<{ contents?: unknown[] }> {
  await appConnection(scope, server);
  const entry = entries().get(keyOf(scope, server));
  if (!entry) throw new McpAppConnectionError("failed", `${server} is not connected.`);
  return entry.manager.readResource(server, uri);
}

export async function appCallTool(scope: string, server: string, name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
  const connection = await appConnection(scope, server);
  return connection.client.callTool({ name, arguments: args });
}

/** The server's own description of itself (`serverInfo.description`), if it gave one. */
export async function appServerDescription(scope: string, server: string): Promise<unknown> {
  const connection = await appConnection(scope, server);
  return connection.client.getServerVersion?.()?.description;
}

/** For tests and shutdown. */
export async function closeAppConnections(): Promise<void> {
  const all = [...entries().values()];
  entries().clear();
  await Promise.all(all.map((entry) => {
    if (entry.timer) clearTimeout(entry.timer);
    return entry.manager.close(entry.server).catch(() => {});
  }));
}
