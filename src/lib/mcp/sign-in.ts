/**
 * Whether an MCP server is signed in, and signing it out.
 *
 * The sign-in is pi-mcp-adapter's: it keeps the tokens of an OAuth server under
 * the server's name, in the agent dir, for every project at once. So these go
 * through the adapter's own storage module - the same one the agent's session
 * loads - rather than a copy of its file format, which has changed between
 * versions (OS keyring, plain files, an encrypted file).
 *
 * Signing out forgets the tokens and the client registration; the next use of
 * the server asks for a sign-in again. A session already connected with the old
 * token keeps it until it reconnects, which a new message does.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureMcpTrustPolicy } from "@/lib/pi/mcp-trust";
import { getAllProjects, loadProjectMcpServers } from "@/lib/storage/project-store";

type AdapterAuth = {
  hasStoredTokens?: (server: string, options?: unknown) => boolean;
  removeAuthEntry?: (server: string, options?: unknown) => void;
  getAuthStorageOptions?: (oauthDir: unknown, cwd?: string, store?: unknown) => unknown;
  invalidateAuthEntryCache?: (server: string) => void;
};

async function loadAdapterAuth(agentDir: string): Promise<AdapterAuth | null> {
  const base = path.join(agentDir, "npm", "node_modules", "pi-mcp-adapter");
  for (const file of ["dist/mcp-auth.js", "mcp-auth.js"]) {
    const full = path.join(base, file);
    if (!fs.existsSync(full)) continue;
    try {
      return (await import(/* webpackIgnore: true */ pathToFileURL(full).href)) as AdapterAuth;
    } catch (error) {
      console.warn(`[mcp] could not load the adapter's sign-in store (${file}):`, error instanceof Error ? error.message : error);
    }
  }
  return null;
}

function storageOptions(auth: AdapterAuth, agentDir: string): unknown {
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, "mcp-adapter.json"), "utf-8")) as { settings?: unknown };
    if (parsed.settings && typeof parsed.settings === "object") settings = parsed.settings as Record<string, unknown>;
  } catch {
    // no settings: the adapter's defaults
  }
  try {
    return auth.getAuthStorageOptions?.(settings.oauthDir, agentDir, settings.oauthCredentialStore) ?? undefined;
  } catch {
    return undefined;
  }
}

async function withAdapter<T>(fn: (auth: AdapterAuth, options: unknown) => T): Promise<T | null> {
  const agentDir = getAgentDir();
  // The key of the encrypted store lives in this process's environment; a
  // route can run before any session has set it.
  ensureMcpTrustPolicy(agentDir);
  const auth = await loadAdapterAuth(agentDir);
  if (!auth) return null;
  return fn(auth, storageOptions(auth, agentDir));
}

/** true / false, or null when it cannot be told (no adapter, an old one, a store that will not open). */
export async function mcpSignedIn(server: string): Promise<boolean | null> {
  try {
    return await withAdapter((auth, options) => (auth.hasStoredTokens ? Boolean(auth.hasStoredTokens(server, options)) : null));
  } catch {
    return null;
  }
}

/** Forgets the server's sign-in. True when it is gone (or there was none). */
export async function mcpSignOut(server: string): Promise<boolean> {
  const done = await withAdapter((auth, options) => {
    if (!auth.removeAuthEntry) return false;
    auth.removeAuthEntry(server, options);
    auth.invalidateAuthEntryCache?.(server);
    return !(auth.hasStoredTokens?.(server, options) ?? false);
  });
  return done === true;
}

/** Other scopes whose .mcp.json names a server of this name: they share its sign-in. */
export async function scopesUsingMcpServer(server: string, except: string): Promise<string[]> {
  const scopes = ["none", ...(await getAllProjects().catch(() => [])).map((project) => project.id)];
  const using: string[] = [];
  for (const scope of scopes) {
    if (scope === except) continue;
    const config = await loadProjectMcpServers(scope).catch(() => null);
    if (config?.servers.some((entry) => entry.id === server)) using.push(scope);
  }
  return using;
}
