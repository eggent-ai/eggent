import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpAppResource, McpAppView, McpUiPermission } from "@/lib/mcp-apps/types";
import { MCP_UI_PERMISSIONS } from "@/lib/mcp-apps/types";

/**
 * What the workspace keeps of its views, under data/mcp-apps:
 * - resources/<sha256>.json  the HTML and its `_meta.ui`, by content: a server's
 *   view is the same file for every call, so it is kept once, not per message;
 * - views/<viewId>.json      one per tool call that drew a view;
 * - context/<chatId>.json    what views told the model (latest per view);
 * - consent.json             permissions and "always allow" per server.
 * The chat itself keeps only the view's id (see types.ts McpAppRef).
 */

function root(): string {
  return path.join(process.cwd(), "data", "mcp-apps");
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
export function isAppId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Unique per write: two views of one chat report in the same millisecond, and a shared name made the
  // second rename fail (ENOENT) and answer 500.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(temporary, file);
}

/** One read-modify-write at a time per file, so one view's update does not drop another's. */
const queues = ((globalThis as { __eggentMcpAppsQueues?: Map<string, Promise<unknown>> }).__eggentMcpAppsQueues ??= new Map());
function serialized<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const settled = next.catch(() => undefined);
  queues.set(file, settled);
  void settled.then(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
  return next;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

export function resourceHash(resource: McpAppResource): string {
  return createHash("sha256").update(JSON.stringify([resource.uri, resource.html, resource.meta])).digest("hex");
}

export async function saveResource(resource: McpAppResource): Promise<string> {
  const sha = resourceHash(resource);
  const file = path.join(root(), "resources", `${sha}.json`);
  try {
    await fs.access(file);
  } catch {
    await writeJson(file, resource);
  }
  return sha;
}

export async function readResource(sha: string): Promise<McpAppResource | null> {
  if (!/^[a-f0-9]{64}$/.test(sha)) return null;
  return readJson<McpAppResource>(path.join(root(), "resources", `${sha}.json`));
}

export async function saveView(view: McpAppView): Promise<void> {
  if (!isAppId(view.viewId)) throw new Error("bad view id");
  await writeJson(path.join(root(), "views", `${view.viewId}.json`), view);
}

export async function readView(viewId: string): Promise<McpAppView | null> {
  if (!isAppId(viewId)) return null;
  return readJson<McpAppView>(path.join(root(), "views", `${viewId}.json`));
}

// ---- consent ------------------------------------------------------------

interface ServerConsent {
  permissions?: McpUiPermission[];
  tools?: string[];
}
type ConsentFile = { servers?: Record<string, ServerConsent> };

let consentChain: Promise<unknown> = Promise.resolve();

async function readConsent(): Promise<ConsentFile> {
  return (await readJson<ConsentFile>(path.join(root(), "consent.json"))) ?? {};
}

export async function serverConsent(server: string): Promise<{ permissions: McpUiPermission[]; tools: string[] }> {
  const entry = (await readConsent()).servers?.[server] ?? {};
  return {
    permissions: (entry.permissions ?? []).filter((name) => MCP_UI_PERMISSIONS.includes(name)),
    tools: (entry.tools ?? []).filter((name) => typeof name === "string"),
  };
}

/** Adds (or with `allow: false` takes back) a permission or an always-allowed tool. */
export function updateConsent(server: string, change: { permission?: McpUiPermission; tool?: string; allow: boolean }): Promise<void> {
  const next = consentChain.then(async () => {
    const file = await readConsent();
    const servers = file.servers ?? {};
    const entry: ServerConsent = { permissions: [], tools: [], ...servers[server] };
    const edit = <T,>(list: T[] | undefined, value: T): T[] => {
      const rest = (list ?? []).filter((item) => item !== value);
      return change.allow ? [...rest, value] : rest;
    };
    if (change.permission && MCP_UI_PERMISSIONS.includes(change.permission)) entry.permissions = edit(entry.permissions, change.permission);
    if (change.tool) entry.tools = edit(entry.tools, change.tool);
    servers[server] = entry;
    await writeJson(path.join(root(), "consent.json"), { ...file, servers });
  });
  consentChain = next.catch(() => {});
  return next;
}

// ---- model context ----------------------------------------------------------

export interface ViewContext {
  server: string;
  tool: string;
  text: string;
  updatedAt: string;
}
type ContextFile = { views?: Record<string, ViewContext> };

export const CONTEXT_MAX_CHARS = 8000;

export async function saveViewContext(chatId: string, viewId: string, context: ViewContext | null): Promise<void> {
  if (!isAppId(chatId) || !isAppId(viewId)) throw new Error("bad id");
  const file = path.join(root(), "context", `${chatId}.json`);
  await serialized(file, async () => {
    const current = (await readJson<ContextFile>(file)) ?? {};
    const views = { ...current.views };
    if (context) views[viewId] = { ...context, text: context.text.slice(0, CONTEXT_MAX_CHARS) };
    else delete views[viewId];
    await writeJson(file, { views });
  });
}

export async function chatViewContexts(chatId: string): Promise<ViewContext[]> {
  if (!isAppId(chatId)) return [];
  const file = (await readJson<ContextFile>(path.join(root(), "context", `${chatId}.json`))) ?? {};
  return Object.values(file.views ?? {}).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}
