/**
 * An MCP server's OAuth sign-in that comes back to the workspace by itself.
 *
 * pi-mcp-adapter sends the person, after they allow access, to
 * http://127.0.0.1:<port>/callback, where it listens on the machine it runs on.
 * That works on a laptop. In a hosted workspace the adapter runs in a container,
 * so the person's browser lands on its own 127.0.0.1, the page does not open,
 * and the person was asked to copy that dead address back into the chat.
 *
 * Where the workspace has a public https address, each HTTP server gets that
 * address as its redirect (the adapter's per-server `oauth.redirectUri`). The
 * provider then returns the person to /api/mcp/oauth/callback, which finishes
 * the sign-in in the session that started it and tells the chat.
 *
 * Only in the scope's own .mcp.json, which never leaves this machine (the file
 * sync and the desktop pairing both leave it out), so a computer paired with
 * the workspace keeps its loopback sign-in.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export const MCP_OAUTH_CALLBACK_PATH = "/api/mcp/oauth/callback";

/** Where a provider returns the person, or null to keep the adapter's loopback. */
export function mcpOAuthRedirectUri(): string | null {
  if (process.env.EGGENT_MCP_OAUTH_RETURN === "off") return null;
  const explicit = process.env.EGGENT_MCP_OAUTH_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  const base = process.env.APP_BASE_URL?.trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    // A provider sends a browser back only to https, or to a loopback the browser is on.
    if (url.protocol !== "https:") return null;
    return new URL(MCP_OAUTH_CALLBACK_PATH, url.origin).toString();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The name a provider shows for this workspace's sign-in, and that it signs the agent's work with.
 * The adapter would otherwise register as "Pi Coding Agent", the SDK it is built on.
 */
export const MCP_OAUTH_CLIENT_NAME = "Eggent";

/**
 * A server definition that signs in as Eggent and, where the workspace has a public address, comes
 * back to it. Left alone: a stdio server, one on a bearer token or with sign-in off, and one that
 * names its own registered client (a client id is the operator's, its name with it).
 */
export function withMcpOAuthReturnDefinition(definition: unknown, redirectUri = mcpOAuthRedirectUri()): unknown {
  if (!isRecord(definition) || typeof definition.url !== "string") return definition;
  if (definition.auth === "bearer" || definition.auth === false) return definition;
  if ("oauth" in definition && !isRecord(definition.oauth)) return definition;
  const oauth = isRecord(definition.oauth) ? definition.oauth : {};
  if (oauth.clientId) return definition;
  const next: Record<string, unknown> = { ...oauth };
  if (!next.clientName) next.clientName = MCP_OAUTH_CLIENT_NAME;
  if (redirectUri && !next.redirectUri) next.redirectUri = redirectUri;
  if (next.clientName === oauth.clientName && next.redirectUri === oauth.redirectUri) return definition;
  return { ...definition, oauth: next };
}

/** The text of a .mcp.json with every HTTP server given our name and redirect; unchanged when there is nothing to do. */
export function withMcpOAuthReturn(content: string, redirectUri = mcpOAuthRedirectUri()): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return content;
  let changed = false;
  const servers: Record<string, unknown> = {};
  for (const [id, definition] of Object.entries(parsed.mcpServers)) {
    const next = withMcpOAuthReturnDefinition(definition, redirectUri);
    if (next !== definition) changed = true;
    servers[id] = next;
  }
  return changed ? JSON.stringify({ ...parsed, mcpServers: servers }, null, 2) : content;
}

/** The `state` of an authorization link that returns to us, else null. */
export function returningState(authorizationUrl: string, redirectUri = mcpOAuthRedirectUri()): string | null {
  if (!redirectUri) return null;
  try {
    const url = new URL(authorizationUrl);
    if (url.searchParams.get("redirect_uri") !== redirectUri) return null;
    return url.searchParams.get("state") || null;
  } catch {
    return null;
  }
}

/** How long a started sign-in is waited for: the same as its session is kept. */
export const MCP_OAUTH_WAIT_MS = 15 * 60_000;

interface PendingSignIn {
  chatId: string;
  server: string;
  startedAt: number;
  /** The session that started it: the adapter in it holds what the code is exchanged with. */
  session?: WeakRef<AgentSession>;
}

type ReturnState = {
  pending: Map<string, PendingSignIn>;
  sessions: Map<string, WeakRef<AgentSession>>;
};

const STATE_KEY = "__EGGENT_MCP_OAUTH_RETURN__";

// Routes and the runner are compiled apart; one copy for the process.
function returnState(): ReturnState {
  const holder = globalThis as typeof globalThis & { [STATE_KEY]?: ReturnState };
  holder[STATE_KEY] ??= { pending: new Map(), sessions: new Map() };
  return holder[STATE_KEY];
}

function prune(now = Date.now()): void {
  for (const [state, entry] of returnState().pending) {
    if (now - entry.startedAt > MCP_OAUTH_WAIT_MS) returnState().pending.delete(state);
  }
}

export function rememberMcpSignIn(state: string, chatId: string, server: string, session?: AgentSession | null): void {
  prune();
  returnState().pending.set(state, {
    chatId,
    server,
    startedAt: Date.now(),
    ...(session ? { session: new WeakRef(session) } : {}),
  });
}

/**
 * Whether a sign-in this session started is still waited for. The adapter keeps
 * it in memory, so anything that rebuilds the session's extensions (a reload
 * after an MCP config change) loses it: "No pending OAuth flow".
 */
export function signInPendingIn(session: AgentSession): boolean {
  prune();
  for (const entry of returnState().pending.values()) {
    if (entry.session?.deref() === session) return true;
  }
  return false;
}

/**
 * The session to finish a sign-in in: the one that started it. Another session
 * of the same chat may have been built since (a later message, a look at the
 * chat) and its adapter knows nothing of this sign-in.
 */
export function sessionForSignIn(pending: PendingSignIn): AgentSession | null {
  return pending.session?.deref() ?? mcpSessionFor(pending.chatId);
}

/** Spends it: a state finishes one sign-in. */
export function takeMcpSignIn(state: string): PendingSignIn | null {
  prune();
  const entry = returnState().pending.get(state);
  if (!entry) return null;
  returnState().pending.delete(state);
  return entry;
}

/** The newest session of a chat, which is the one holding a sign-in it started. */
export function noteMcpSession(chatId: string, session: AgentSession): void {
  returnState().sessions.set(chatId, new WeakRef(session));
}

export function mcpSessionFor(chatId: string): AgentSession | null {
  return returnState().sessions.get(chatId)?.deref() ?? null;
}

/** What the agent is told instead of "paste the localhost address back". */
export function returningSignInText(server: string, authorizationUrl: string): string {
  return [
    `Sign-in for MCP server "${server}" is ready. Give the person this link as a markdown link, in one sentence:`,
    authorizationUrl,
    "After they allow access, their browser comes back to this workspace by itself and the sign-in finishes on its own; you will see a note in this chat when it has. Do not ask them to copy or paste any address, and do not call auth-complete yourself. End the turn after giving the link; when they write next, connect the server with mcp({ connect }) and carry on.",
  ].join("\n");
}
