import { withMcpOAuthReturn } from "@/lib/mcp/oauth-return";
import fs from "fs/promises";
import path from "path";
import type {
  Project,
  ProjectSkill,
  ProjectSkillMetadata,
  ProjectMcpConfig,
  McpServerConfig,
  McpServersFileCursor,
} from "@/lib/types";
import { deleteChatsByProjectId } from "@/lib/storage/chat-store";
import { clearMemoryCache } from "@/lib/memory/memory";
import { publishUiSyncEvent } from "@/lib/realtime/event-bus";
import { LEARNED_FILENAME } from "@/lib/learning/paths";
import { readFrontmatterStrings } from "@/lib/skills/frontmatter";
import { SKILL_NAME_PATTERN, SKILL_REPLACED_DIRNAME } from "@/lib/skills/limits";

const DATA_DIR = path.join(process.cwd(), "data");
const PROJECTS_DIR = path.join(DATA_DIR, "projects");

/** ID used for the orchestrator scope — its work dir is data/projects */
export const GLOBAL_PROJECT_ID = "none";

/**
 * Whether this id addresses the orchestrator rather than a project.
 *
 * The orchestrator is a workspace like any project: it keeps context.md,
 * memory.md, skills/ and .mcp.json. They live directly in data/projects, which
 * is its working directory, next to the project directories it coordinates.
 */
export function isOrchestratorScope(projectId?: string | null): boolean {
  return !projectId || projectId === GLOBAL_PROJECT_ID;
}

/**
 * Names a new project may not take, because the orchestrator's own files
 * already occupy them inside data/projects.
 */
export function isReservedProjectId(projectId: string): boolean {
  const id = projectId.trim().toLowerCase();
  return (
    id === GLOBAL_PROJECT_ID ||
    id === PROJECT_SKILLS_DIRNAME ||
    id === PROJECT_CONTEXT_FILENAME ||
    id === PROJECT_MEMORY_FILENAME ||
    id === LEARNED_FILENAME ||
    id === PROJECT_MCP_FILENAME
  );
}

/**
 * Resolve work directory for a project or the orchestrator.
 * When projectId is null/undefined or GLOBAL_PROJECT_ID ("none"), returns data/projects.
 */
export function getWorkDir(projectId?: string | null): string {
  if (isOrchestratorScope(projectId)) return PROJECTS_DIR;
  return projectDir(projectId as string);
}

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

export const PROJECT_CONTEXT_FILENAME = "context.md";
export const PROJECT_MEMORY_FILENAME = "memory.md";
export const PROJECT_SKILLS_DIRNAME = "skills";
export const PROJECT_MCP_FILENAME = ".mcp.json";
const LEGACY_PROJECT_MCP_FILENAME = "mcp.json";
export const PROJECT_MODEL_FILENAME = "model.json";
export const PROJECT_METADATA_FILENAME = "project.json";

/**
 * Directory of a real project.
 *
 * Only containment is checked, so any name the filesystem accepts keeps
 * working: an id is rejected only when it would step outside data/projects, or
 * when it is the reserved orchestrator id, whose files live in data/projects
 * itself rather than in a subdirectory of it.
 */
function projectDir(projectId: string) {
  if (isOrchestratorScope(projectId)) {
    throw new Error(`Project id "${GLOBAL_PROJECT_ID}" is reserved for the orchestrator.`);
  }
  const resolved = path.resolve(PROJECTS_DIR, projectId);
  if (path.dirname(resolved) !== path.resolve(PROJECTS_DIR)) {
    throw new Error(`Project id escapes the projects directory: "${projectId}".`);
  }
  return resolved;
}

function projectMetaDir(projectId: string) {
  return path.join(projectDir(projectId), ".meta");
}

function projectMetaFile(projectId: string) {
  return path.join(projectDir(projectId), PROJECT_METADATA_FILENAME);
}

function legacyProjectMetaFile(projectId: string) {
  return path.join(projectMetaDir(projectId), "project.json");
}

export function getProjectContextPath(projectId: string): string {
  return path.join(getWorkDir(projectId), PROJECT_CONTEXT_FILENAME);
}

export function getProjectMemoryPath(projectId: string): string {
  return path.join(getWorkDir(projectId), PROJECT_MEMORY_FILENAME);
}

/** Model overrides are per project; the orchestrator uses the global default model. */
export function getProjectModelSettingsPath(projectId: string): string {
  return path.join(projectDir(projectId), PROJECT_MODEL_FILENAME);
}

/** Path to a workspace's skills directory — Agent Skills spec */
export function getProjectSkillsDir(projectId: string): string {
  return path.join(getWorkDir(projectId), PROJECT_SKILLS_DIRNAME);
}

/** Legacy path to project's .meta/instructions directory (kept for compatibility/migration). */
function getProjectLegacyInstructionsDir(projectId: string): string {
  return path.join(projectMetaDir(projectId), "instructions");
}

function getProjectLegacySkillsDir(projectId: string): string {
  return path.join(projectMetaDir(projectId), "skills");
}

/** @deprecated Use getProjectSkillsDir. Kept for compatibility with existing imports. */
export function getProjectInstructionsDir(projectId: string): string {
  return getProjectSkillsDir(projectId);
}

/** Workspace root directory where .mcp.json lives. */
export function getProjectMcpDir(projectId: string): string {
  return getWorkDir(projectId);
}

/** Path to a workspace's standard MCP config consumed by pi-mcp-adapter. */
export function getProjectMcpServersPath(projectId: string): string {
  return path.join(getWorkDir(projectId), PROJECT_MCP_FILENAME);
}

function getLegacyProjectMcpServersPath(projectId: string): string {
  return path.join(getWorkDir(projectId), LEGACY_PROJECT_MCP_FILENAME);
}

/**
 * Normalize Cursor-style mcpServers object to ProjectMcpConfig.
 * Entry with `url` → http; otherwise `command` → stdio.
 */
function normalizeMcpServersFile(parsed: unknown): ProjectMcpConfig | null {
  // Cursor format: { mcpServers: { [id]: { command, args?, env? } | { url, headers? } } }
  const cursor = parsed as McpServersFileCursor;
  if (cursor?.mcpServers && typeof cursor.mcpServers === "object") {
    const servers: McpServerConfig[] = [];
    for (const [id, val] of Object.entries(cursor.mcpServers)) {
      if (!val || typeof val !== "object") continue;
      if ("url" in val && typeof val.url === "string") {
        servers.push({
          id,
          transport: "http",
          url: val.url,
          headers: val.headers,
        });
      } else if ("command" in val && typeof val.command === "string") {
        servers.push({
          id,
          transport: "stdio",
          command: val.command,
          args: Array.isArray(val.args) ? val.args : [],
          env: val.env,
          cwd: val.cwd,
        });
      }
    }
    if (servers.length === 0) return null;
    return { servers };
  }
  // Legacy format: { servers: [ { id, transport, ... } ] }
  const legacy = parsed as ProjectMcpConfig;
  if (Array.isArray(legacy?.servers) && legacy.servers.every((s) => s?.id && s?.transport)) {
    return legacy;
  }
  return null;
}

/**
 * One change to a scope's .mcp.json at a time.
 *
 * Every change here reads the list, alters it and writes it back, so two at once kept
 * only the last one's: an agent adding two servers in one step was left with one. On
 * `globalThis` because each route is compiled with its own copy of this module. Not
 * re-entrant: nothing called inside may come back here for the same scope.
 */
async function withMcpFile<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const holder = globalThis as typeof globalThis & { __eggentMcpFileQueues?: Map<string, Promise<unknown>> };
  const queues = (holder.__eggentMcpFileQueues ??= new Map());
  const key = path.resolve(getProjectMcpServersPath(projectId));
  const turn = (queues.get(key) ?? Promise.resolve()).then(work, work);
  // What waits behind goes on whether this one worked out or not.
  const settled = turn.then(() => undefined, () => undefined);
  queues.set(key, settled);
  try {
    return await turn;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

async function readProjectMcpServersRaw(projectId: string): Promise<string | null> {
  const primary = await readTextIfExists(getProjectMcpServersPath(projectId));
  if (primary !== null) return primary;
  return readTextIfExists(getLegacyProjectMcpServersPath(projectId));
}

/**
 * Load MCP servers config for a project. Returns null if file missing or invalid.
 * Supports Cursor format (mcpServers object) and legacy format (servers array).
 */
export async function loadProjectMcpServers(
  projectId: string
): Promise<ProjectMcpConfig | null> {
  try {
    const content = await readProjectMcpServersRaw(projectId);
    if (content === null) return null;
    const parsed = JSON.parse(content) as unknown;
    return normalizeMcpServersFile(parsed);
  } catch {
    return null;
  }
}

function normalizeStringRecord(
  value: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!value) return undefined;
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    const key = k.trim();
    if (!key) continue;
    normalized[key] = String(v);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function toCursorMcpServersFile(config: ProjectMcpConfig): McpServersFileCursor {
  const mcpServers: McpServersFileCursor["mcpServers"] = {};
  for (const server of config.servers) {
    if (server.transport === "http") {
      const headers = normalizeStringRecord(server.headers);
      mcpServers[server.id] = headers
        ? { url: server.url, headers }
        : { url: server.url };
      continue;
    }

    const args = Array.isArray(server.args)
      ? server.args.filter((a): a is string => typeof a === "string")
      : undefined;
    const env = normalizeStringRecord(server.env);
    const stdioEntry: {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    } = { command: server.command };
    if (args && args.length > 0) stdioEntry.args = args;
    if (env) stdioEntry.env = env;
    if (server.cwd?.trim()) stdioEntry.cwd = server.cwd.trim();
    mcpServers[server.id] = stdioEntry;
  }
  return { mcpServers };
}

async function loadProjectMcpServersFileCursor(
  projectId: string
): Promise<McpServersFileCursor> {
  try {
    const content = await readProjectMcpServersRaw(projectId);
    if (content === null) return { mcpServers: {} };
    const parsed = JSON.parse(content) as unknown;
    const cursor = parsed as McpServersFileCursor;
    if (cursor?.mcpServers && typeof cursor.mcpServers === "object") {
      const normalized = normalizeMcpServersFile(parsed);
      if (normalized) return toCursorMcpServersFile(normalized);
      return { mcpServers: {} };
    }

    const normalized = normalizeMcpServersFile(parsed);
    if (normalized) return toCursorMcpServersFile(normalized);
    return { mcpServers: {} };
  } catch {
    return { mcpServers: {} };
  }
}

function validateMcpServerId(value: string): string | null {
  const id = value.trim();
  if (!id) return "MCP server id is required.";
  if (id.length > 120) return "MCP server id must be at most 120 characters.";
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
    return "MCP server id may contain only letters, numbers, dots, underscores, and hyphens.";
  }
  return null;
}

export async function upsertProjectMcpServer(
  projectId: string,
  server: McpServerConfig
): Promise<
  | { success: true; filePath: string; action: "created" | "updated" }
  | { success: false; error: string }
> {
  const id = server.id.trim();
  const idErr = validateMcpServerId(id);
  if (idErr) return { success: false, error: idErr };

  return withMcpFile(projectId, async () => {
    const cursor = await loadProjectMcpServersFileCursor(projectId);
    const existed = Object.prototype.hasOwnProperty.call(cursor.mcpServers, id);

    if (server.transport === "http") {
      const url = server.url.trim();
      if (!url) return { success: false, error: "HTTP MCP server url is required." };
      const headers = normalizeStringRecord(server.headers);
      cursor.mcpServers[id] = headers ? { url, headers } : { url };
    } else {
      const command = server.command.trim();
      if (!command) {
        return { success: false, error: "STDIO MCP server command is required." };
      }
      const args = Array.isArray(server.args)
        ? server.args.map((a) => a.trim()).filter((a) => a.length > 0)
        : undefined;
      const env = normalizeStringRecord(server.env);
      const stdioEntry: {
        command: string;
        args?: string[];
        env?: Record<string, string>;
        cwd?: string;
      } = { command };
      if (args && args.length > 0) stdioEntry.args = args;
      if (env) stdioEntry.env = env;
      if (server.cwd?.trim()) stdioEntry.cwd = server.cwd.trim();
      cursor.mcpServers[id] = stdioEntry;
    }

    const filePath = getProjectMcpServersPath(projectId);
    await replaceTextFile(filePath, JSON.stringify(cursor, null, 2));
    return { success: true, filePath, action: existed ? "updated" : "created" };
  });
}

export async function deleteProjectMcpServer(
  projectId: string,
  serverId: string
): Promise<{ success: true; filePath: string } | { success: false; error: string }> {
  const id = serverId.trim();
  const idErr = validateMcpServerId(id);
  if (idErr) return { success: false, error: idErr };

  return withMcpFile(projectId, async () => {
    const cursor = await loadProjectMcpServersFileCursor(projectId);
    if (!Object.prototype.hasOwnProperty.call(cursor.mcpServers, id)) {
      return { success: false, error: `MCP server "${id}" not found.` };
    }

    delete cursor.mcpServers[id];
    const filePath = getProjectMcpServersPath(projectId);
    await replaceTextFile(filePath, JSON.stringify(cursor, null, 2));
    return { success: true, filePath };
  });
}

export async function saveProjectMcpServersContent(
  projectId: string,
  rawContent: string
): Promise<
  | {
      success: true;
      filePath: string;
      content: string;
      servers: McpServerConfig[];
    }
  | { success: false; error: string }
> {
  const trimmed = rawContent.trim();
  const defaultContent = JSON.stringify({ mcpServers: {} }, null, 2);
  const parseTarget = trimmed ? rawContent : defaultContent;

  let parsed: unknown;
  try {
    parsed = JSON.parse(parseTarget);
  } catch {
    return {
      success: false,
      error: "Invalid JSON. Provide a valid .mcp.json object.",
    };
  }

  const maybeCursor = parsed as McpServersFileCursor;
  const isCursorObject =
    maybeCursor?.mcpServers &&
    typeof maybeCursor.mcpServers === "object" &&
    !Array.isArray(maybeCursor.mcpServers);

  const normalized = normalizeMcpServersFile(parsed);
  if (!normalized && !isCursorObject) {
    return {
      success: false,
      error:
        "Unsupported format. Use { \"mcpServers\": { ... } } (Cursor format) or { \"servers\": [ ... ] }.",
    };
  }

  const servers = normalized?.servers ?? [];
  for (const server of servers) {
    const idError = validateMcpServerId(server.id);
    if (idError) {
      return { success: false, error: `Invalid server id "${server.id}": ${idError}` };
    }

    if (server.transport === "http" && !server.url.trim()) {
      return { success: false, error: `HTTP server "${server.id}" requires a non-empty url.` };
    }
    if (server.transport === "stdio" && !server.command.trim()) {
      return {
        success: false,
        error: `STDIO server "${server.id}" requires a non-empty command.`,
      };
    }
  }

  const cursor = normalized ? toCursorMcpServersFile(normalized) : { mcpServers: {} };
  const content = JSON.stringify(cursor, null, 2);

  const filePath = getProjectMcpServersPath(projectId);
  await withMcpFile(projectId, () => replaceTextFile(filePath, content));

  return {
    success: true,
    filePath,
    content,
    servers,
  };
}

export async function ensureProjectMcpAdapterConfig(
  projectId: string,
  cwd?: string
): Promise<string> {
  return withMcpFile(projectId, async () => {
    const sourcePath = getProjectMcpServersPath(projectId);
    let content = await readProjectMcpServersRaw(projectId);
    if (content === null) {
      content = JSON.stringify({ mcpServers: {} }, null, 2);
    }

    // The scope's own file never leaves this machine, so the cloud's return
    // address for a sign-in goes in here and nowhere else (lib/mcp/oauth-return).
    content = withMcpOAuthReturn(content);

    await replaceTextFile(sourcePath, content);

    const targetDir = cwd ? path.resolve(cwd) : getWorkDir(projectId);
    const targetPath = path.join(targetDir, PROJECT_MCP_FILENAME);
    if (path.resolve(targetPath) !== path.resolve(sourcePath)) {
      await replaceTextFile(targetPath, content);
    }

    return targetPath;
  });
}

const SKILL_FILE = "SKILL.md";

/** Agent Skills spec: lowercase, numbers, hyphens; no leading/trailing/consecutive hyphens (e.g. pdf, pdf-parsing) */
const NAME_REGEX = SKILL_NAME_PATTERN;
const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_MAX_SKILL_FILES = 600;
const GITHUB_MAX_TOTAL_BYTES = 30 * 1024 * 1024;

interface ParsedGitHubSkillUrl {
  owner: string;
  repo: string;
  ref?: string;
  sourcePath: string;
}

interface GitHubContentItem {
  type: string;
  path: string;
  download_url: string | null;
  url?: string;
}

interface GitHubFileDescriptor {
  repoPath: string;
  downloadUrl: string | null;
  apiUrl: string | null;
}

interface DownloadedGitHubFile {
  relativePath: string;
  content: Buffer;
}

async function dirExists(dir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Move legacy .meta skills/instructions to root skills/ when possible.
 * Keeps backward compatibility for existing projects.
 */
async function migrateLegacySkillsDir(projectId: string): Promise<void> {
  // The orchestrator never had a .meta directory to migrate from.
  if (isOrchestratorScope(projectId)) return;
  const skillsDir = getProjectSkillsDir(projectId);
  const legacyDirs = [getProjectLegacySkillsDir(projectId), getProjectLegacyInstructionsDir(projectId)];
  if (await dirExists(skillsDir)) return;

  for (const legacyDir of legacyDirs) {
    if (!(await dirExists(legacyDir))) continue;
    try {
      await fs.rename(legacyDir, skillsDir);
      return;
    } catch {
      // fallback below
    }

    try {
      await fs.mkdir(skillsDir, { recursive: true });
      await fs.cp(legacyDir, skillsDir, { recursive: true });
      return;
    } catch {
      // Keep legacy dirs if migration fails; readers still check them.
    }
  }
}

async function getProjectSkillDirs(projectId: string): Promise<string[]> {
  const skillsDir = getProjectSkillsDir(projectId);
  if (isOrchestratorScope(projectId)) return [skillsDir];

  await migrateLegacySkillsDir(projectId);

  const legacySkillsDir = getProjectLegacySkillsDir(projectId);
  const legacyInstructionsDir = getProjectLegacyInstructionsDir(projectId);
  const dirs: string[] = [];

  if (await dirExists(skillsDir)) dirs.push(skillsDir);
  if (await dirExists(legacySkillsDir)) dirs.push(legacySkillsDir);
  if (await dirExists(legacyInstructionsDir)) dirs.push(legacyInstructionsDir);
  if (dirs.length === 0) dirs.push(skillsDir);

  return dirs;
}

/** Where a skill of this name is installed in the scope, legacy locations included. */
export async function findProjectSkillDir(
  projectId: string,
  skillName: string
): Promise<string | null> {
  const dirs = await getProjectSkillDirs(projectId);
  for (const baseDir of dirs) {
    const skillDir = path.join(baseDir, skillName);
    if (await dirExists(skillDir)) return skillDir;
  }
  return null;
}

/**
 * The scope's skills directory, ready to be written to: a legacy `.meta` one is
 * moved into place first, and the directory is created if it is not there.
 */
export async function ensureProjectSkillsDir(projectId: string): Promise<string> {
  await migrateLegacySkillsDir(projectId);
  const baseDir = getProjectSkillsDir(projectId);
  await ensureDir(baseDir);
  return baseDir;
}

/** Validate skill name per Agent Skills spec. Returns error message or null if valid. */
export function validateSkillName(name: string): string | null {
  const n = name.trim();
  if (!n) return "Skill name is required.";
  if (n.length > 64) return "Skill name must be at most 64 characters.";
  if (!NAME_REGEX.test(n)) return "Skill name must use only lowercase letters, numbers, and hyphens; cannot start or end with a hyphen or contain consecutive hyphens (e.g. pdf, pdf-parsing, my-skill).";
  return null;
}

function parseFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("---")) {
    return { frontmatter: {}, body: trimmed };
  }
  const rest = trimmed.slice(3);
  const endIdx = rest.indexOf("\n---");
  const frontmatterBlock = endIdx >= 0 ? rest.slice(0, endIdx) : "";
  const body = endIdx >= 0 ? rest.slice(endIdx + 4).trim() : rest.trim();
  // Real YAML first, so a description written as a folded or literal block, or a
  // value with a trailing comment, reads as it was meant. A header that is not
  // YAML - an unquoted `description: Use when: ...` - is still read line by
  // line, as it always was, because skills in that shape are in use.
  return { frontmatter: readFrontmatterStrings(frontmatterBlock) ?? readFrontmatterLines(frontmatterBlock), body };
}

function readFrontmatterLines(block: string): Record<string, string> {
  const frontmatter: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^([a-zA-Z][a-zA-Z0-9_-]*):\s*(.*)$/);
    if (match) {
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      frontmatter[match[1].toLowerCase()] = value;
    }
  }
  return frontmatter;
}

/**
 * A description on one line, as the runtime's skills table and the skills list
 * both want it: a literal block keeps its newlines, and a newline inside a
 * table row ends the row.
 */
function skillDescription(frontmatter: Record<string, string>): string {
  return (frontmatter.description ?? "").replace(/\s+/g, " ").trim().slice(0, 1024);
}

/**
 * Load only skill metadata (name, description) for system prompt.
 * Keeps context small (~50–100 tokens per skill). Full instructions loaded via load_skill tool.
 * https://agentskills.io/integrate-skills
 */
export async function loadProjectSkillsMetadata(
  projectId: string
): Promise<ProjectSkillMetadata[]> {
  const baseDirs = await getProjectSkillDirs(projectId);
  const list: ProjectSkillMetadata[] = [];
  const seen = new Set<string>();

  for (const baseDir of baseDirs) {
    try {
      const entries = await fs.readdir(baseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const key = entry.name.toLowerCase();
        if (seen.has(key)) continue;

        const skillDir = path.join(baseDir, entry.name);
        const skillFilePath = path.join(skillDir, SKILL_FILE);
        let content: string;
        try {
          content = await fs.readFile(skillFilePath, "utf-8");
        } catch {
          continue;
        }

        const { frontmatter } = parseFrontmatter(content);
        const dirNameLower = entry.name.toLowerCase();
        if (entry.name.length > 64 || !NAME_REGEX.test(dirNameLower) || dirNameLower.includes("--")) continue;
        const name = (frontmatter.name ?? entry.name).trim().toLowerCase();
        const description = skillDescription(frontmatter);
        if (!name || !description) continue;
        if (name !== dirNameLower) continue;

        seen.add(key);
        list.push({
          name: entry.name,
          description,
          skillDir,
          ...(frontmatter.origin === "learned" ? { learned: true } : {}),
          ...(frontmatter.origin === "company" ? { company: true } : {}),
        });
      }
    } catch {
      // directory missing or not readable
    }
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A skill the person's organization gives them carries `origin: company`: it
 * is written and kept in step from outside this workspace, so nothing here -
 * the person's screens or the agent's tools - changes or removes it. A copy
 * changed by other means is put back by whoever delivered it.
 */
export async function isCompanySkillDir(skillDir: string): Promise<boolean> {
  try {
    const { frontmatter } = parseFrontmatter(await fs.readFile(path.join(skillDir, SKILL_FILE), "utf-8"));
    return frontmatter.origin === "company";
  } catch {
    return false;
  }
}

export const COMPANY_SKILL_REFUSAL = "This skill comes from your organization and is kept in step by it; it cannot be changed or removed here. Ask the organization's administrator.";

/**
 * Create a new skill in the project (Agent Skills spec).
 * Validates name and description; writes skills/<name>/SKILL.md.
 * Fails if a skill with that name already exists.
 */
export async function createSkill(
  projectId: string,
  params: {
    skill_name: string;
    description: string;
    body: string;
    compatibility?: string;
    license?: string;
  }
): Promise<{ success: true; skillDir: string } | { success: false; error: string }> {
  const name = params.skill_name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  const err = validateSkillName(name);
  if (err) return { success: false, error: err };

  const description = params.description.trim().slice(0, 1024);
  if (!description) return { success: false, error: "Description is required (1–1024 characters)." };

  await migrateLegacySkillsDir(projectId);
  const baseDir = getProjectSkillsDir(projectId);
  await ensureDir(baseDir);
  const existingSkillDir = await findProjectSkillDir(projectId, name);
  if (existingSkillDir) {
    return { success: false, error: `Skill "${name}" already exists. Choose a different name or delete the existing skill first.` };
  }
  const skillDir = path.join(baseDir, name);

  const body = (params.body ?? "").trim();
  const licenseLine = params.license?.trim() ? `license: ${escapeYamlValue(params.license.trim())}\n` : "";
  const compatibilityLine = params.compatibility?.trim() ? `compatibility: ${escapeYamlValue(params.compatibility.trim().slice(0, 500))}\n` : "";
  const frontmatter = `---
name: ${name}
description: ${escapeYamlValue(description)}
${licenseLine}${compatibilityLine}---`;

  const content = body ? `${frontmatter}\n\n${body}` : `${frontmatter}\n`;

  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, SKILL_FILE), content, "utf-8");

  return { success: true, skillDir };
}

function escapeYamlValue(s: string): string {
  if (/^[a-zA-Z0-9][a-zA-Z0-9 -]*$/.test(s) && !s.includes(":") && !s.includes("\n")) return s;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function normalizePosixPath(input: string): string {
  const normalized = path.posix.normalize(input.replace(/\\/g, "/"));
  return normalized.replace(/^\/+/, "").replace(/\/+$/, "");
}

function encodeGitHubPath(pathValue: string): string {
  return normalizePosixPath(pathValue)
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseGitHubSkillUrl(rawUrl: string): { ok: true; value: ParsedGitHubSkillUrl } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid URL. Provide a full GitHub URL." };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== "github.com" && hostname !== "www.github.com") {
    return {
      ok: false,
      error: "Only github.com URLs are supported for skill import.",
    };
  }

  const parts = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
  if (parts.length < 2) {
    return {
      ok: false,
      error: "GitHub URL must include owner and repository.",
    };
  }

  const owner = parts[0].trim();
  const repo = parts[1].replace(/\.git$/i, "").trim();
  if (!owner || !repo) {
    return {
      ok: false,
      error: "GitHub URL must include valid owner and repository names.",
    };
  }

  let ref: string | undefined;
  let sourcePath = "";

  if (parts.length >= 3) {
    const mode = parts[2];
    if (mode === "tree" || mode === "blob" || mode === "raw") {
      if (parts[3]) {
        ref = parts[3].trim();
      }
      if (parts.length > 4) {
        sourcePath = normalizePosixPath(parts.slice(4).join("/"));
      }
    }
  }

  return {
    ok: true,
    value: {
      owner,
      repo,
      ref,
      sourcePath,
    },
  };
}

function githubApiHeaders(accept = "application/vnd.github+json"): HeadersInit {
  return {
    Accept: accept,
    "User-Agent": "eggent-skill-installer",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function fetchGitHubJson(
  url: string
): Promise<{ ok: true; data: unknown } | { ok: false; error: string; status: number }> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: githubApiHeaders(),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : "Network error calling GitHub API.",
    };
  }

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as
      | { message?: string }
      | null;
    const remaining = response.headers.get("x-ratelimit-remaining");
    const resetAt = response.headers.get("x-ratelimit-reset");
    if (response.status === 403 && remaining === "0") {
      const reset = resetAt
        ? new Date(Number(resetAt) * 1000).toISOString()
        : "later";
      return {
        ok: false,
        status: response.status,
        error: `GitHub API rate limit exceeded. Try again after ${reset}.`,
      };
    }
    return {
      ok: false,
      status: response.status,
      error:
        payload?.message?.trim() ||
        `GitHub API request failed with status ${response.status}.`,
    };
  }

  const data = await response.json().catch(() => null);
  if (data === null) {
    return {
      ok: false,
      status: response.status,
      error: "GitHub API returned invalid JSON.",
    };
  }
  return { ok: true, data };
}

function asGitHubContentItem(value: unknown): GitHubContentItem | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const entry = value as Record<string, unknown>;
  const type = typeof entry.type === "string" ? entry.type : "";
  const filePath = typeof entry.path === "string" ? entry.path : "";
  if (!type || !filePath) return null;
  const downloadUrl = typeof entry.download_url === "string" ? entry.download_url : null;
  const apiUrl = typeof entry.url === "string" ? entry.url : null;
  return {
    type,
    path: normalizePosixPath(filePath),
    download_url: downloadUrl,
    url: apiUrl ?? undefined,
  };
}

async function resolveGitHubRef(
  owner: string,
  repo: string,
  ref: string | undefined
): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
  const trimmedRef = ref?.trim();
  if (trimmedRef) {
    return { ok: true, ref: trimmedRef };
  }

  const repoMeta = await fetchGitHubJson(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  );
  if (!repoMeta.ok) {
    return {
      ok: false,
      error: `Failed to resolve repository default branch: ${repoMeta.error}`,
    };
  }

  const defaultBranch =
    typeof (repoMeta.data as { default_branch?: unknown }).default_branch === "string"
      ? (repoMeta.data as { default_branch: string }).default_branch.trim()
      : "";
  if (!defaultBranch) {
    return {
      ok: false,
      error: "Failed to resolve repository default branch.",
    };
  }
  return { ok: true, ref: defaultBranch };
}

async function collectGitHubFiles(
  owner: string,
  repo: string,
  ref: string,
  sourcePath: string
): Promise<{ ok: true; files: GitHubFileDescriptor[] } | { ok: false; error: string }> {
  const queue: string[] = [sourcePath];
  const visitedDirs = new Set<string>();
  const files: GitHubFileDescriptor[] = [];

  while (queue.length > 0) {
    const current = normalizePosixPath(queue.shift() ?? "");
    if (visitedDirs.has(current)) continue;
    visitedDirs.add(current);

    const encoded = encodeGitHubPath(current);
    const endpoint =
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents` +
      `${encoded ? `/${encoded}` : ""}?ref=${encodeURIComponent(ref)}`;
    const result = await fetchGitHubJson(endpoint);
    if (!result.ok) {
      return {
        ok: false,
        error:
          current
            ? `Failed to read GitHub path "${current}": ${result.error}`
            : `Failed to read repository root: ${result.error}`,
      };
    }

    const list = Array.isArray(result.data) ? result.data : [result.data];
    for (const item of list) {
      const entry = asGitHubContentItem(item);
      if (!entry) continue;
      if (entry.type === "dir") {
        queue.push(entry.path);
        continue;
      }
      if (entry.type !== "file") continue;

      files.push({
        repoPath: entry.path,
        downloadUrl: entry.download_url,
        apiUrl: entry.url ?? null,
      });
      if (files.length > GITHUB_MAX_SKILL_FILES) {
        return {
          ok: false,
          error: `Skill import aborted: too many files (${files.length}). Maximum allowed is ${GITHUB_MAX_SKILL_FILES}.`,
        };
      }
    }
  }

  return { ok: true, files };
}

function deriveRelativeSkillPath(repoPath: string, sourcePath: string): string | null {
  const normalizedRepoPath = normalizePosixPath(repoPath);
  const normalizedSourcePath = normalizePosixPath(sourcePath);

  if (!normalizedSourcePath) {
    return normalizedRepoPath;
  }
  if (normalizedRepoPath === normalizedSourcePath) {
    return path.posix.basename(normalizedRepoPath);
  }
  const prefix = `${normalizedSourcePath}/`;
  if (!normalizedRepoPath.startsWith(prefix)) {
    return null;
  }
  return normalizedRepoPath.slice(prefix.length);
}

async function downloadGitHubFile(
  file: GitHubFileDescriptor
): Promise<{ ok: true; content: Buffer } | { ok: false; error: string }> {
  const targetUrl = file.downloadUrl ?? file.apiUrl;
  if (!targetUrl) {
    return {
      ok: false,
      error: `Cannot download "${file.repoPath}": missing download URL.`,
    };
  }

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      headers: file.downloadUrl
        ? { "User-Agent": "eggent-skill-installer" }
        : githubApiHeaders("application/vnd.github.raw"),
    });
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? `Failed to download "${file.repoPath}": ${error.message}`
          : `Failed to download "${file.repoPath}".`,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      error: `Failed to download "${file.repoPath}" (status ${response.status}).`,
    };
  }

  const content = Buffer.from(await response.arrayBuffer());
  return { ok: true, content };
}

function sanitizeSkillNameCandidate(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function deriveSkillNameCandidate(repo: string, sourcePath: string): string {
  const normalizedSourcePath = normalizePosixPath(sourcePath);
  if (!normalizedSourcePath) return repo;

  const baseName = path.posix.basename(normalizedSourcePath);
  if (baseName.toLowerCase() !== "skill.md") {
    return baseName || repo;
  }

  const parent = path.posix.basename(path.posix.dirname(normalizedSourcePath));
  return parent || repo;
}

function upsertSkillFrontmatterName(raw: string, skillName: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.trimStart().startsWith("---")) {
    return normalized;
  }

  const match = normalized.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    return normalized;
  }
  const frontmatterBlock = match[1];
  const lines = frontmatterBlock.split("\n");
  let replaced = false;
  const nextLines = lines.map((line) => {
    if (/^name:\s*/i.test(line)) {
      replaced = true;
      return `name: ${skillName}`;
    }
    return line;
  });

  if (!replaced) {
    nextLines.unshift(`name: ${skillName}`);
  }

  return normalized.replace(
    /^---\n[\s\S]*?\n---/,
    `---\n${nextLines.join("\n")}\n---`
  );
}

export async function installSkillFromGitHub(
  projectId: string,
  params: { url: string; skill_name?: string }
): Promise<
  | {
      success: true;
      skillDir: string;
      skillName: string;
      filesCopied: number;
      sourceRef: string;
      sourcePath: string;
    }
  | { success: false; error: string }
> {
  const rawUrl = params.url?.trim() ?? "";
  if (!rawUrl) {
    return { success: false, error: "GitHub URL is required." };
  }

  const project = await getProject(projectId);
  if (!project) {
    return { success: false, error: "Project not found." };
  }

  const parsedUrl = parseGitHubSkillUrl(rawUrl);
  if (!parsedUrl.ok) {
    return { success: false, error: parsedUrl.error };
  }

  const { owner, repo, sourcePath } = parsedUrl.value;
  const resolvedRef = await resolveGitHubRef(owner, repo, parsedUrl.value.ref);
  if (!resolvedRef.ok) {
    return { success: false, error: resolvedRef.error };
  }

  const ref = resolvedRef.ref;
  const collected = await collectGitHubFiles(owner, repo, ref, sourcePath);
  if (!collected.ok) {
    return { success: false, error: collected.error };
  }

  if (collected.files.length === 0) {
    return {
      success: false,
      error: sourcePath
        ? `No files found at path "${sourcePath}" for ref "${ref}".`
        : "Repository contains no files.",
    };
  }

  const downloaded: DownloadedGitHubFile[] = [];
  let totalBytes = 0;

  for (const file of collected.files) {
    const relativePath = deriveRelativeSkillPath(file.repoPath, sourcePath);
    if (!relativePath) continue;
    const normalizedRelativePath = normalizePosixPath(relativePath);
    if (
      !normalizedRelativePath ||
      normalizedRelativePath === ".." ||
      normalizedRelativePath.startsWith("../") ||
      normalizedRelativePath.includes("/../")
    ) {
      return {
        success: false,
        error: `Invalid relative path detected in repository: "${relativePath}".`,
      };
    }

    const fetched = await downloadGitHubFile(file);
    if (!fetched.ok) {
      return { success: false, error: fetched.error };
    }

    totalBytes += fetched.content.byteLength;
    if (totalBytes > GITHUB_MAX_TOTAL_BYTES) {
      return {
        success: false,
        error: `Skill import aborted: total file size exceeds ${Math.round(GITHUB_MAX_TOTAL_BYTES / (1024 * 1024))} MB.`,
      };
    }

    downloaded.push({
      relativePath: normalizedRelativePath,
      content: fetched.content,
    });
  }

  const skillMdIndex = downloaded.findIndex(
    (file) => file.relativePath.toLowerCase() === SKILL_FILE.toLowerCase()
  );
  if (skillMdIndex < 0) {
    return {
      success: false,
      error: `Imported path must contain ${SKILL_FILE} at its root.`,
    };
  }

  const explicitName = params.skill_name?.trim().toLowerCase();
  let skillName = explicitName ?? "";
  if (!skillName) {
    const parsedSkill = parseFrontmatter(downloaded[skillMdIndex].content.toString("utf-8"));
    const frontmatterName = (parsedSkill.frontmatter.name ?? "").trim().toLowerCase();
    if (frontmatterName && validateSkillName(frontmatterName) === null) {
      skillName = frontmatterName;
    } else {
      const candidate = deriveSkillNameCandidate(repo, sourcePath);
      skillName = sanitizeSkillNameCandidate(candidate);
    }
  }

  const nameError = validateSkillName(skillName);
  if (nameError) {
    return {
      success: false,
      error: `Failed to derive valid skill name "${skillName}": ${nameError}`,
    };
  }

  const existingSkillDir = await findProjectSkillDir(projectId, skillName);
  if (existingSkillDir) {
    return {
      success: false,
      error: `Skill "${skillName}" already exists. Choose another name or remove the existing skill first.`,
    };
  }

  const updatedSkillMd = upsertSkillFrontmatterName(
    downloaded[skillMdIndex].content.toString("utf-8"),
    skillName
  );
  downloaded[skillMdIndex] = {
    ...downloaded[skillMdIndex],
    content: Buffer.from(updatedSkillMd, "utf-8"),
  };

  await migrateLegacySkillsDir(projectId);
  const baseDir = getProjectSkillsDir(projectId);
  await ensureDir(baseDir);
  const targetDir = path.join(baseDir, skillName);
  const targetRoot = path.resolve(targetDir);

  try {
    await fs.mkdir(targetDir, { recursive: false });

    for (const file of downloaded) {
      const localRelative = file.relativePath.split("/").join(path.sep);
      const targetPath = path.resolve(targetDir, localRelative);
      if (!targetPath.startsWith(targetRoot + path.sep) && targetPath !== targetRoot) {
        throw new Error(`Invalid write path "${file.relativePath}".`);
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, file.content);
    }
  } catch (error) {
    await fs.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    return {
      success: false,
      error:
        error instanceof Error
          ? `Failed to write imported skill files: ${error.message}`
          : "Failed to write imported skill files.",
    };
  }

  return {
    success: true,
    skillDir: targetDir,
    skillName,
    filesCopied: downloaded.length,
    sourceRef: ref,
    sourcePath,
  };
}

/**
 * Write an optional file under a skill (scripts/, references/, assets/ or other).
 * Skill must already exist (SKILL.md present). Cannot overwrite SKILL.md.
 */
export async function writeSkillFile(
  projectId: string,
  skillName: string,
  relativePath: string,
  content: string
): Promise<{ success: true; filePath: string } | { success: false; error: string }> {
  const skillDir = await findProjectSkillDir(projectId, skillName);
  if (!skillDir) {
    return { success: false, error: `Skill "${skillName}" not found. Create the skill first with create_skill.` };
  }
  const skillFilePath = path.join(skillDir, SKILL_FILE);

  try {
    await fs.access(skillFilePath);
  } catch {
    return { success: false, error: `Skill "${skillName}" not found. Create the skill first with create_skill.` };
  }
  if (await isCompanySkillDir(skillDir)) return { success: false, error: COMPANY_SKILL_REFUSAL };

  const normalized = path.normalize(relativePath).replace(/^[/\\]+/, "");
  if (normalized.includes("..")) {
    return { success: false, error: "Path must not contain '..'." };
  }
  const targetPath = path.join(skillDir, normalized);
  const skillDirReal = path.resolve(skillDir);
  const targetPathReal = path.resolve(targetPath);
  if (!targetPathReal.startsWith(skillDirReal + path.sep) && targetPathReal !== skillDirReal) {
    return { success: false, error: "Path must be inside the skill directory." };
  }
  if (path.resolve(skillDir, normalized) === path.resolve(skillDir, SKILL_FILE)) {
    return { success: false, error: "Cannot overwrite SKILL.md. Use create_skill or edit manually." };
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content, "utf-8");
  return { success: true, filePath: targetPath };
}

/**
 * Update an existing skill's SKILL.md frontmatter/body.
 * Unspecified fields keep previous values. Set compatibility/license to null to remove.
 */
export async function updateSkill(
  projectId: string,
  params: {
    skill_name: string;
    description?: string;
    body?: string;
    compatibility?: string | null;
    license?: string | null;
  }
): Promise<{ success: true; skillFilePath: string } | { success: false; error: string }> {
  const skillName = params.skill_name.trim().toLowerCase();
  if (!skillName) return { success: false, error: "Skill name is required." };

  if (
    params.description === undefined &&
    params.body === undefined &&
    params.compatibility === undefined &&
    params.license === undefined
  ) {
    return {
      success: false,
      error: "Provide at least one field to update: description, body, compatibility, or license.",
    };
  }

  const skillDir = await findProjectSkillDir(projectId, skillName);
  if (!skillDir) {
    return { success: false, error: `Skill "${skillName}" not found.` };
  }
  if (await isCompanySkillDir(skillDir)) return { success: false, error: COMPANY_SKILL_REFUSAL };

  const skillFilePath = path.join(skillDir, SKILL_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(skillFilePath, "utf-8");
  } catch {
    return { success: false, error: `Skill "${skillName}" not found.` };
  }

  const { frontmatter, body: existingBody } = parseFrontmatter(raw);
  const existingDescription = (frontmatter.description ?? "").trim().slice(0, 1024);
  const existingCompatibility = frontmatter.compatibility?.trim();
  const existingLicense = frontmatter.license?.trim();

  let nextDescription = existingDescription;
  if (params.description !== undefined) {
    nextDescription = params.description.trim().slice(0, 1024);
    if (!nextDescription) {
      return { success: false, error: "Description is required (1–1024 characters)." };
    }
  }
  if (!nextDescription) {
    return { success: false, error: "Description is required (1–1024 characters)." };
  }

  const nextBody = (params.body ?? existingBody).trim();

  const compatibilityInput =
    params.compatibility === undefined ? existingCompatibility : params.compatibility;
  const compatibility =
    typeof compatibilityInput === "string"
      ? compatibilityInput.trim().slice(0, 500)
      : "";

  const licenseInput = params.license === undefined ? existingLicense : params.license;
  const license = typeof licenseInput === "string" ? licenseInput.trim() : "";

  const nameLine = `name: ${skillName}`;
  const descriptionLine = `description: ${escapeYamlValue(nextDescription)}`;
  const licenseLine = license ? `license: ${escapeYamlValue(license)}` : "";
  const compatibilityLine = compatibility
    ? `compatibility: ${escapeYamlValue(compatibility)}`
    : "";

  // Anything else in the front matter is not ours to drop. `origin: learned`
  // is what marks a skill the agent wrote, and an edit from the settings page
  // used to take it off without anyone meaning to.
  const known = new Set(["name", "description", "license", "compatibility"]);
  const keptLines = Object.entries(frontmatter)
    .filter(([key, value]) => !known.has(key) && value.trim() !== "")
    .map(([key, value]) => `${key}: ${value.includes(":") || value.includes("#") ? JSON.stringify(value) : value}`);

  const frontmatterLines = [
    "---",
    nameLine,
    descriptionLine,
    ...(licenseLine ? [licenseLine] : []),
    ...(compatibilityLine ? [compatibilityLine] : []),
    ...keptLines,
    "---",
  ];
  const nextContent = nextBody
    ? `${frontmatterLines.join("\n")}\n\n${nextBody}`
    : `${frontmatterLines.join("\n")}\n`;

  await fs.writeFile(skillFilePath, nextContent, "utf-8");
  return { success: true, skillFilePath };
}

/**
 * The earlier versions of a skill that replacing it put aside: the entries of
 * `.replaced/` named `<skill>-<yyyymmdd>`, with a short counter when there were
 * several in a day. A longer tail is another skill's name, not a counter - a
 * skill called `notes-20261010` has backups of its own, and they are not these.
 */
async function removeReplacedVersions(skillsDir: string, skillName: string): Promise<number> {
  const folder = path.join(skillsDir, SKILL_REPLACED_DIRNAME);
  const pattern = new RegExp(`^${skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{8}(?:-\\d{1,3})?$`);
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !pattern.test(entry.name)) continue;
    await fs.rm(path.join(folder, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  // An empty folder is only clutter; rmdir refuses one that still holds another
  // skill's versions.
  if (removed > 0) await fs.rmdir(folder).catch(() => undefined);
  return removed;
}

/**
 * Delete a skill: its folder, wherever the workspace keeps it, and the earlier
 * versions an upload set aside when it replaced the skill.
 *
 * The name is checked before it is used for anything: it becomes a path, and
 * this used to accept `../notes` and remove whatever that was. Case is kept
 * as the listing shows it - a folder written by hand may have capitals, which
 * the list accepts - and only the shape is judged without it.
 */
export async function deleteSkill(
  projectId: string,
  skillName: string
): Promise<
  | { success: true; skillDir: string; versionsRemoved: number }
  | { success: false; error: string; code: "invalid-name" | "not-found" | "company" | "failed" }
> {
  const exact = skillName.trim();
  const lower = exact.toLowerCase();
  const nameError = validateSkillName(lower);
  if (nameError) return { success: false, error: nameError, code: "invalid-name" };

  const found: string[] = [];
  for (const baseDir of await getProjectSkillDirs(projectId)) {
    for (const candidate of new Set([exact, lower])) {
      const dir = path.join(baseDir, candidate);
      if (await dirExists(dir)) found.push(dir);
    }
  }
  if (found.length === 0) return { success: false, error: `Skill "${lower}" not found.`, code: "not-found" };
  for (const dir of found) {
    if (await isCompanySkillDir(dir)) return { success: false, error: COMPANY_SKILL_REFUSAL, code: "company" };
  }

  try {
    // `force` because on a filesystem that ignores case the two spellings are
    // one folder, and the second removal finds it already gone.
    for (const dir of found) await fs.rm(dir, { recursive: true, force: true });
    const versionsRemoved = await removeReplacedVersions(getProjectSkillsDir(projectId), lower);
    return { success: true, skillDir: found[0], versionsRemoved };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to delete skill.",
      code: "failed",
    };
  }
}

/**
 * Load full instructions for one skill (used when model activates a skill via load_skill tool).
 */
export async function loadSkillInstructions(
  projectId: string,
  skillName: string
): Promise<ProjectSkill | null> {
  const skillDir = await findProjectSkillDir(projectId, skillName);
  if (!skillDir) return null;
  const skillFilePath = path.join(skillDir, SKILL_FILE);
  try {
    const content = await fs.readFile(skillFilePath, "utf-8");
    const { frontmatter, body } = parseFrontmatter(content);
    const name = (frontmatter.name ?? skillName).trim().toLowerCase();
    const description = skillDescription(frontmatter);
    if (name !== skillName.toLowerCase()) return null;
    return {
      name: skillName,
      description,
      body: body.trim(),
      license: frontmatter.license?.trim() || undefined,
      compatibility: frontmatter.compatibility?.trim() || undefined,
      skillDir,
    };
  } catch {
    return null;
  }
}

/**
 * Load all skills (full body). Used when full list with bodies is needed.
 * For agent prompt prefer loadProjectSkillsMetadata + load_skill tool.
 */
export async function loadProjectSkills(
  projectId: string
): Promise<ProjectSkill[]> {
  const metaList = await loadProjectSkillsMetadata(projectId);
  const skills: ProjectSkill[] = [];
  for (const m of metaList) {
    const full = await loadSkillInstructions(projectId, m.name);
    if (full) skills.push(full);
  }
  return skills;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

async function writeTextFile(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, "utf-8");
}

/**
 * Put a file in place whole, so that nobody reads it half-written.
 *
 * A file written over is empty for a moment. Every chat that opens looks at its project's
 * .mcp.json, and one that looked in that moment took "empty" for "missing" and wrote an
 * empty list over the person's servers: saved, shown as saved, and gone at the next chat.
 * A file that already holds these words is left alone, and one that is replaced keeps
 * who may read it: this one can hold tokens.
 */
async function replaceTextFile(filePath: string, content: string): Promise<void> {
  if ((await readTextIfExists(filePath)) === content) return;
  await ensureDir(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    const mode = await fs.stat(filePath).then((stat) => stat.mode & 0o777, () => null);
    await fs.writeFile(temp, content, mode === null ? "utf-8" : { encoding: "utf-8", mode });
    // The mode a file is created with is cut by the umask.
    if (mode !== null) await fs.chmod(temp, mode);
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function defaultProjectMemory(projectName: string): string {
  return [`# ${projectName} memory`, "", "Persistent notes for this project/pi agent.", ""].join("\n");
}

function defaultOrchestratorContext(): string {
  return ["# Orchestrator", "", "Instructions and operating context for the orchestrator.", ""].join("\n");
}

function defaultOrchestratorMemory(): string {
  return ["# Orchestrator memory", "", "Persistent notes for the orchestrator.", ""].join("\n");
}

/**
 * Create the orchestrator's own files inside its working directory.
 *
 * Mirrors ensureProjectDiskLayout, minus model.json: the orchestrator answers on
 * the workspace default model, so it has nothing to override.
 */
export async function ensureOrchestratorDiskLayout(): Promise<void> {
  const scope = GLOBAL_PROJECT_ID;
  await ensureDir(getWorkDir(scope));
  await ensureDir(getProjectSkillsDir(scope));

  const mcpPath = getProjectMcpServersPath(scope);
  if ((await readTextIfExists(mcpPath)) === null) {
    await withMcpFile(scope, async () => {
      if ((await readTextIfExists(mcpPath)) !== null) return;
      await replaceTextFile(mcpPath, JSON.stringify({ mcpServers: {} }, null, 2));
    });
  }
  if ((await readTextIfExists(getProjectContextPath(scope))) === null) {
    await writeTextFile(getProjectContextPath(scope), defaultOrchestratorContext());
  }
  if ((await readTextIfExists(getProjectMemoryPath(scope))) === null) {
    await writeTextFile(getProjectMemoryPath(scope), defaultOrchestratorMemory());
  }
}

function defaultProjectModelFile(): string {
  return JSON.stringify({ inheritsGlobal: true }, null, 2);
}

async function ensureProjectDiskLayout(project: Project): Promise<Project> {
  const root = projectDir(project.id);
  await ensureDir(root);
  await ensureDir(getProjectSkillsDir(project.id));

  const legacyMcpPath = path.join(projectMetaDir(project.id), "mcp", "servers.json");
  const rootLegacyMcpPath = getLegacyProjectMcpServersPath(project.id);
  const mcpPath = getProjectMcpServersPath(project.id);
  // Missing, not merely empty: an empty one may be somebody's file in the middle of being written.
  if ((await readTextIfExists(mcpPath)) === null) {
    await withMcpFile(project.id, async () => {
      // Somebody may have saved one while this waited its turn.
      if ((await readTextIfExists(mcpPath)) !== null) return;
      const legacyMcp =
        (await readTextIfExists(rootLegacyMcpPath)) ??
        (await readTextIfExists(legacyMcpPath));
      await replaceTextFile(mcpPath, legacyMcp ?? JSON.stringify({ mcpServers: {} }, null, 2));
    });
  }

  const contextPath = getProjectContextPath(project.id);
  const context = await readTextIfExists(contextPath);
  if (context === null) {
    await writeTextFile(contextPath, project.instructions || `# ${project.name}\n\n`);
  }

  const memoryPath = getProjectMemoryPath(project.id);
  if ((await readTextIfExists(memoryPath)) === null) {
    await writeTextFile(memoryPath, defaultProjectMemory(project.name));
  }

  if ((await readTextIfExists(getProjectModelSettingsPath(project.id))) === null) {
    await writeTextFile(getProjectModelSettingsPath(project.id), defaultProjectModelFile());
  }

  const currentContext = await readTextIfExists(contextPath);
  return {
    ...project,
    instructions: currentContext ?? project.instructions ?? "",
  };
}

export async function readProjectContext(projectId: string): Promise<string> {
  // The orchestrator has no project.json, so its context.md is the only source.
  if (isOrchestratorScope(projectId)) {
    await ensureOrchestratorDiskLayout();
    return (await readTextIfExists(getProjectContextPath(GLOBAL_PROJECT_ID))) ?? defaultOrchestratorContext();
  }
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  return (await readTextIfExists(getProjectContextPath(projectId))) ?? project.instructions ?? "";
}

/** Save orchestrator context.md. Projects go through saveProjectContext. */
export async function saveOrchestratorContext(content: string): Promise<void> {
  await ensureOrchestratorDiskLayout();
  await writeTextFile(getProjectContextPath(GLOBAL_PROJECT_ID), content);
  publishUiSyncEvent({ topic: "projects", reason: "orchestrator_context_updated" });
}

export async function saveProjectContext(projectId: string, content: string): Promise<Project | null> {
  const existing = await getProject(projectId);
  if (!existing) return null;
  await writeTextFile(getProjectContextPath(projectId), content);
  return updateProject(projectId, { instructions: content });
}

export async function readProjectMemoryFile(projectId: string): Promise<string> {
  if (isOrchestratorScope(projectId)) {
    await ensureOrchestratorDiskLayout();
    return (await readTextIfExists(getProjectMemoryPath(GLOBAL_PROJECT_ID))) ?? defaultOrchestratorMemory();
  }
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  return (await readTextIfExists(getProjectMemoryPath(projectId))) ?? defaultProjectMemory(project.name);
}

export async function saveProjectMemoryFile(projectId: string, content: string): Promise<void> {
  await writeTextFile(getProjectMemoryPath(projectId), content);
  publishUiSyncEvent({ topic: "projects", projectId, reason: "project_memory_updated" });
}

export async function readProjectModelSettingsFile(projectId: string): Promise<string> {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  return (await readTextIfExists(getProjectModelSettingsPath(projectId))) ?? defaultProjectModelFile();
}

export async function saveProjectModelSettingsFile(projectId: string, content: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.trim() ? content : defaultProjectModelFile());
  } catch {
    throw new Error("model.json must be valid JSON.");
  }
  const normalized = JSON.stringify(parsed, null, 2);
  await writeTextFile(getProjectModelSettingsPath(projectId), normalized);
  publishUiSyncEvent({ topic: "projects", projectId, reason: "project_model_updated" });
  return normalized;
}

/**
 * Put every project whose model.json names a provider that `matches` back on
 * the workspace's model, and return their ids.
 *
 * The provider and model stay in the file beside `inheritsGlobal: true`, the
 * same way the settings form remembers a last pick, so choosing it again
 * starts from where it was. Files that cannot be read are left alone.
 */
export async function followWorkspaceModelWhere(matches: (provider: string) => boolean): Promise<string[]> {
  const released: string[] = [];
  for (const project of await getAllProjects()) {
    const filePath = getProjectModelSettingsPath(project.id);
    const content = await readTextIfExists(filePath);
    if (content === null) continue;
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      record = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const provider = typeof record.provider === "string" ? record.provider.trim() : "";
    if (record.inheritsGlobal === true || !provider || !matches(provider)) continue;
    await writeTextFile(filePath, JSON.stringify({ ...record, inheritsGlobal: true }, null, 2));
    publishUiSyncEvent({ topic: "projects", projectId: project.id, reason: "project_model_updated" });
    released.push(project.id);
  }
  return released;
}

export async function loadProjectModelSettings(projectId: string): Promise<Record<string, unknown> | null> {
  try {
    const content = await readProjectModelSettingsFile(projectId);
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function appendProjectMemory(projectId: string, text: string, area = "main"): Promise<void> {
  const existing = await readProjectMemoryFile(projectId);
  const entry = [
    "",
    `## ${area} — ${new Date().toISOString()}`,
    "",
    text.trim(),
    "",
  ].join("\n");
  await saveProjectMemoryFile(projectId, existing.replace(/\s*$/, "\n") + entry);
}

export async function searchProjectMemory(projectId: string, query: string, limit = 5): Promise<string> {
  const content = await readProjectMemoryFile(projectId);
  const q = query.trim().toLowerCase();
  if (!q) return content;
  const tokens = q.split(/\s+/).filter(Boolean);
  const blocks = content.split(/\n(?=##\s+)/g);
  const matches = blocks
    .map((block) => ({ block, score: tokens.reduce((n, t) => n + (block.toLowerCase().includes(t) ? 1 : 0), 0) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((item) => item.block.trim());
  return matches.length > 0 ? matches.join("\n\n---\n\n") : "No matching project memory entries.";
}

export async function deleteProjectMemoryMatches(projectId: string, query: string): Promise<string> {
  const content = await readProjectMemoryFile(projectId);
  const q = query.trim().toLowerCase();
  if (!q) return "Query is required.";
  const blocks = content.split(/\n(?=##\s+)/g);
  const kept = blocks.filter((block) => !block.toLowerCase().includes(q));
  const removed = blocks.length - kept.length;
  if (removed > 0) await saveProjectMemoryFile(projectId, kept.join("\n"));
  return `Removed ${removed} matching memory block(s).`;
}

export async function getAllProjects(): Promise<Project[]> {
  await ensureDir(PROJECTS_DIR);
  const entries = await fs.readdir(PROJECTS_DIR, { withFileTypes: true });
  const projects: Project[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const metaFile = projectMetaFile(entry.name);
      let content = await readTextIfExists(metaFile);
      if (content === null) {
        const legacyContent = await readTextIfExists(legacyProjectMetaFile(entry.name));
        if (legacyContent !== null) {
          content = legacyContent;
          await writeTextFile(metaFile, legacyContent);
        }
      }
      if (content === null) continue;
      projects.push(await ensureProjectDiskLayout(JSON.parse(content)));
    } catch {
      // skip projects without metadata
    }
  }

  return projects.sort(
    (a, b) =>
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

export async function getProject(projectId: string): Promise<Project | null> {
  try {
    let content = await readTextIfExists(projectMetaFile(projectId));
    if (content === null) {
      const legacyContent = await readTextIfExists(legacyProjectMetaFile(projectId));
      if (legacyContent !== null) {
        content = legacyContent;
        await writeTextFile(projectMetaFile(projectId), legacyContent);
      }
    }
    if (content === null) return null;
    return ensureProjectDiskLayout(JSON.parse(content));
  } catch {
    return null;
  }
}

export async function createProject(
  project: Omit<Project, "createdAt" | "updatedAt">
): Promise<Project> {
  const now = new Date().toISOString();
  const fullProject: Project = {
    ...project,
    createdAt: now,
    updatedAt: now,
  };

  if (isReservedProjectId(project.id)) {
    throw new Error(`Project id "${project.id}" is reserved for the orchestrator.`);
  }
  // Throws on ids that escape data/projects.
  const projectRoot = projectDir(project.id);
  await ensureDir(projectRoot);
  await ensureDir(getProjectSkillsDir(project.id));

  await writeTextFile(getProjectContextPath(project.id), project.instructions || `# ${project.name}\n\n`);
  await writeTextFile(getProjectMemoryPath(project.id), defaultProjectMemory(project.name));
  await writeTextFile(getProjectMcpServersPath(project.id), JSON.stringify({ mcpServers: {} }, null, 2));
  await writeTextFile(getProjectModelSettingsPath(project.id), defaultProjectModelFile());
  await writeTextFile(projectMetaFile(project.id), JSON.stringify(fullProject, null, 2));

  publishUiSyncEvent({
    topic: "projects",
    projectId: project.id,
    reason: "project_created",
  });

  return fullProject;
}

export async function updateProject(
  projectId: string,
  updates: Partial<Project>
): Promise<Project | null> {
  const existing = await getProject(projectId);
  if (!existing) return null;

  const updated: Project = {
    ...existing,
    ...updates,
    id: existing.id, // don't allow ID change
    updatedAt: new Date().toISOString(),
  };

  await writeTextFile(projectMetaFile(projectId), JSON.stringify(updated, null, 2));
  if (updates.instructions !== undefined) {
    await writeTextFile(getProjectContextPath(projectId), updates.instructions || "");
  }

  publishUiSyncEvent({
    topic: "projects",
    projectId,
    reason: "project_updated",
  });

  return updated;
}

/** Remove the table rows naming `projectId` (as `` `id` ``) from the orchestrator's context.md. */
async function dropProjectRoutingRow(projectId: string): Promise<void> {
  const contextPath = getProjectContextPath(GLOBAL_PROJECT_ID);
  const existing = await readTextIfExists(contextPath);
  if (!existing) return;
  const mark = `\`${projectId}\``;
  const lines = existing.split("\n");
  const kept = lines.filter((line) => !(line.trim().startsWith("|") && line.includes(mark)));
  if (kept.length !== lines.length) await fs.writeFile(contextPath, kept.join("\n"), "utf-8");
}

export async function deleteProject(projectId: string): Promise<boolean> {
  let targetDir: string;
  try {
    // projectDir() refuses the orchestrator id and anything resolving outside
    // data/projects. Without it this deleted whatever path the id pointed at,
    // including the orchestrator's own files and its sibling data directories.
    targetDir = projectDir(projectId);
  } catch {
    return false;
  }

  try {
    // Remove chats that belong to this project
    await deleteChatsByProjectId(projectId);
    // A program this computer was set to run the project on is no longer its business;
    // a new project that takes the same name must not start out on it. Loaded when
    // needed, since the engines read the agent folder through this module's neighbours.
    const { forgetEngineProject } = await import("@/lib/engines/store");
    await forgetEngineProject(projectId).catch(() => undefined);
    // Remove project's vector memory (dir and in-memory cache)
    const memoryDir = path.join(DATA_DIR, "memory", projectId);
    await fs.rm(memoryDir, { recursive: true, force: true });
    clearMemoryCache(projectId);
    // Remove project directory (config files, skills, user files, legacy .meta, etc.).
    // Retried: a page polling the project can write a file into it mid-removal,
    // which failed the delete with ENOTEMPTY after the chats were already gone.
    await fs.rm(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    // The orchestrator's routing table would keep sending work to a project
    // that is gone. Only its own row goes; the rest of context.md is untouched.
    await dropProjectRoutingRow(projectId).catch(() => undefined);
    publishUiSyncEvent({
      topic: "projects",
      projectId,
      reason: "project_deleted",
    });
    return true;
  } catch {
    return false;
  }
}

const HIDDEN_FILE_NAMES = new Set([
  ".meta",
  ".venv",
  "venv",
  "cron.json",
  PROJECT_METADATA_FILENAME,
  // File-sync bookkeeping, when this folder is synced to someone's computer.
  // `.stfolder` is the marker the sync tool refuses to work without, and it
  // will not recreate one it finds missing - deleting it from here silently
  // stops the folder syncing. `.stignore` is generated, and `.stversions`
  // holds superseded copies that are restored from the sync page, not by
  // digging through them.
  ".stfolder",
  ".stignore",
  ".stversions",
]);

/** Names the Files panel keeps out of sight: internal metadata, virtualenvs and sync bookkeeping. */
export function isHiddenFileName(name: string): boolean {
  return HIDDEN_FILE_NAMES.has(name);
}

export async function getProjectFiles(
  projectId: string,
  subPath: string = ""
): Promise<{ name: string; type: "file" | "directory"; size: number }[]> {
  const baseDir = getWorkDir(projectId);
  const targetDir = subPath
    ? path.join(baseDir, subPath)
    : baseDir;

  try {
    const entries = await fs.readdir(targetDir, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
      if (isHiddenFileName(entry.name)) continue; // hide internal metadata and virtualenvs
      const stat = await fs.stat(path.join(targetDir, entry.name));
      files.push({
        name: entry.name,
        type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
        size: stat.size,
      });
    }

    return files.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

export function getProjectWorkDir(projectId: string): string {
  return getWorkDir(projectId);
}

export { PROJECTS_DIR };
