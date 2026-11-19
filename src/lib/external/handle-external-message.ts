import { joinActiveRun, runPiAgentText } from "@/lib/pi/chat-runner";
import { withoutShareSheetCaption } from "@/lib/external/share-caption";
import { createChat, getChat, saveChat } from "@/lib/storage/chat-store";
import { saveChatFile } from "@/lib/storage/chat-files-store";
import { filesSentWith, steerModelText } from "@/lib/pi/steer";
import { getAllProjects, getProject } from "@/lib/storage/project-store";
import { transcribeVoiceNote } from "@/lib/speech/voice-note";
import {
  contextKey,
  getOrCreateExternalSession,
  saveExternalSession,
  mayUseChatForProject,
  sessionChatId,
  setSessionChatId,
  type ExternalSession,
} from "@/lib/storage/external-session-store";
import { getServerTranslator } from "@/i18n/server";
import { getActiveRun } from "@/lib/pi/active-runs";
import { getLiveRun } from "@/lib/pi/live-run";
import { isRemoteHome, localNode, remoteEnabled } from "@/lib/remote/config";
import { switchWaitMs } from "@/lib/remote/config";
import { waitForCover } from "@/lib/remote/head";
import { forgetHandOver, remoteChatState } from "@/lib/remote/proxy-turn";
import { stampAfter } from "@/lib/remote/stamp";
import type { MessageKey } from "@/i18n/messages";
import type { AgentProgressEvent } from "@/lib/pi/types";
import type { ChatContextMode } from "@/lib/types";
import type { ChatMessage } from "@/lib/types";
import {
  rememberTelegramDestinationFromRuntime,
  type TelegramDestinationKind,
} from "@/lib/telegram/outbound";
import {
  chatForTelegramMessage,
  fileForTelegramMessage,
  moveSessionToChat,
  RELAY_BOT_KEY,
} from "@/lib/telegram/conversation";
import { resetChatTurn } from "@/lib/pi/turn-control";
import { cleanProducedGroups, type ProducedGroup } from "@/lib/files/produced-shape";
import { sendWorkspaceFileToTelegram, sendWorkspaceFilesAsArchive } from "@/lib/files/telegram-send";
import {
  chatShortId,
  findChatByShortId,
  lastConversationLine,
  listChatSummaries,
} from "@/lib/storage/chat-browse";

export interface HandleExternalMessageInput {
  sessionId: string;
  message: string;
  projectId?: string;
  projectName?: string;
  chatId?: string;
  currentPath?: string;
  runtimeData?: Record<string, unknown>;
  toolRuntimeData?: Record<string, unknown>;
  publicMode?: boolean;
  /** Who owns the bot this message arrived through. Defaults to the relay. */
  telegramVia?: TelegramDestinationKind;
  /**
   * The Telegram message this one replies to. The reply goes to the chat that
   * message came from, whichever chat the conversation was in.
   */
  telegramReplyToMessageId?: number;
  /** Which bot numbered that message; the deployment's relay unless said. */
  telegramBotKey?: string;
  /**
   * The chat the conversation was in before this message, for a caller that
   * moved it first - so the answer can still say that it moved.
   */
  previousChatId?: string | null;
  /** Told about the answer while it is being written, for a surface that shows it. */
  onProgress?: (event: AgentProgressEvent) => void;
  /**
   * The chat's files that came with this message, by name. A turn already working
   * heard of the chat's files when it began, so a message added to it names these
   * with the path to read them by (lib/pi/steer.ts).
   */
  attachedFiles?: string[];
  /**
   * Only reach a turn that is already working: stop it, reset it, or add to it.
   * Never start one. A caller that queues the person's messages in order - the
   * deployment's bot does, one queue per person - sends a message that arrives
   * while a turn is running this way first, so "stop" is not stuck behind the
   * turn it is meant to stop. When there is nothing to reach the answer says
   * `handled: false` and the caller queues the message as usual.
   */
  controlOnly?: boolean;
}

export interface HandleExternalMediaMessageInput extends HandleExternalMessageInput {
  file: {
    buffer: Buffer;
    filename: string;
    mimeType?: string;
    kind?: "document" | "photo" | "audio" | "video" | "voice" | "file";
  };
}

interface SwitchProjectSignal {
  projectId: string | null;
  currentPath: string;
}

interface CreateProjectSignal {
  projectId: string;
}

interface SwitchChatSignal {
  chatId: string;
}

export interface ExternalMessageResult {
  success: true;
  sessionId: string;
  reply: string;
  /** False for a `controlOnly` message that found no turn to reach: nothing was done with it. */
  handled?: boolean;
  /**
   * The turn was stopped - by the person, or because it had gone quiet. With an
   * empty `reply` there is nothing to send: the person already has the answer
   * to their stop, and a "done" after it would read as if it had finished.
   */
  stopped?: boolean;
  context: {
    activeProjectId: string | null;
    activeProjectName: string | null;
    activeChatId: string;
    /** What the chat is called, for a surface that has to say where it is. */
    activeChatTitle: string | null;
    currentPath: string;
  };
  /**
   * The conversation is in a different chat from the one it was in before this
   * message: a reply reached back to an older one, or the agent moved it.
   * A messenger has no chat list, so the answer should say where it now is.
   */
  chatChanged: boolean;
  switchedProject: {
    toProjectId: string | null;
    toProjectName: string | null;
  } | null;
  createdProject: {
    id: string;
    name: string | null;
  } | null;
}

export class ExternalMessageError extends Error {
  status: number;
  payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(
      typeof payload.error === "string"
        ? payload.error
        : `External message failed with status ${status}`
    );
    this.status = status;
    this.payload = payload;
  }
}

/** The status and body the JSON routes answer a failed turn with. */
export function describeExternalError(
  error: unknown,
  fallback: string
): { status: number; payload: Record<string, unknown> } {
  if (error instanceof ExternalMessageError) {
    return { status: error.status, payload: error.payload };
  }
  return { status: 500, payload: { error: error instanceof Error ? error.message : fallback } };
}

function unwrapToolResultPayload(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (record.success !== undefined || record.action !== undefined) return value;
  if (Array.isArray(record.content)) {
    const texts: string[] = [];
    for (const part of record.content) {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const partRecord = part as Record<string, unknown>;
        if (partRecord.type === "text" && typeof partRecord.text === "string") {
          texts.push(partRecord.text);
        }
      }
    }
    return texts.length > 0 ? texts.join("\n") : undefined;
  }
  return value;
}

function parseSwitchProjectSignal(
  message: ChatMessage
): SwitchProjectSignal | null {
  if (message.role !== "tool" || message.toolName !== "switch_project") {
    return null;
  }

  let parsed: unknown = unwrapToolResultPayload(message.toolResult) ?? message.content;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.success !== true || record.action !== "switch_project") {
    return null;
  }

  const rawProjectId =
    typeof record.projectId === "string" ? record.projectId.trim() : "";
  if (!rawProjectId) return null;
  const projectId = rawProjectId === "none" ? null : rawProjectId;

  const currentPath =
    typeof record.currentPath === "string" ? record.currentPath : "";

  return { projectId, currentPath };
}

function parseCreateProjectSignal(
  message: ChatMessage
): CreateProjectSignal | null {
  if (message.role !== "tool" || message.toolName !== "create_project") {
    return null;
  }

  let parsed: unknown = unwrapToolResultPayload(message.toolResult) ?? message.content;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.success !== true || record.action !== "create_project") {
    return null;
  }

  const projectId =
    typeof record.projectId === "string" ? record.projectId.trim() : "";
  if (!projectId) return null;

  return { projectId };
}

function parseToolPayload(message: ChatMessage): Record<string, unknown> | null {
  let parsed: unknown = unwrapToolResultPayload(message.toolResult) ?? message.content;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
}

function parseSwitchChatSignal(message: ChatMessage): SwitchChatSignal | null {
  if (message.role !== "tool" || message.toolName !== "eggent_manage_chats") return null;
  const record = parseToolPayload(message);
  if (!record || record.success !== true || record.action !== "switch_chat") return null;
  const chatId = typeof record.chatId === "string" ? record.chatId.trim() : "";
  return chatId ? { chatId } : null;
}

function normalizeProjectLookup(value: string): string {
  return value.trim().toLowerCase();
}

function resolveProjectByIdOrName(
  projects: Awaited<ReturnType<typeof getAllProjects>>,
  value: string
) {
  const lookup = value.trim();
  if (!lookup) return { project: null, ambiguous: false };

  const byId = projects.find((project) => project.id === lookup);
  if (byId) return { project: byId, ambiguous: false };

  const normalized = normalizeProjectLookup(lookup);
  const byName = projects.filter(
    (project) => normalizeProjectLookup(project.name) === normalized
  );
  if (byName.length === 1) return { project: byName[0], ambiguous: false };
  if (byName.length > 1) return { project: null, ambiguous: true };

  return { project: null, ambiguous: false };
}

/**
 * The chat this session is talking in, whichever project it is working in.
 *
 * A session used to hold one chat per project, so moving into a project moved
 * the conversation with it and left the history behind. See ExternalSession.
 */
async function ensureSessionChat(
  session: ExternalSession,
  projectId: string | undefined,
  t: (key: MessageKey, values?: Record<string, string | number | boolean | null | undefined>) => string
): Promise<string> {
  const existingId = sessionChatId(session);
  if (existingId && (await getChat(existingId))) {
    setSessionChatId(session, existingId);
    return existingId;
  }

  const newChatId = crypto.randomUUID();
  const title = t("api.external.sessionTitle", { sessionId: session.id });
  await createChat(newChatId, title, projectId);
  setSessionChatId(session, newChatId);
  // Written now, not when the turn ends: a first message that takes minutes is
  // the case where the person's next words - /reset, "stop" - arrive while it
  // is still running, and they must find the chat that turn is running in.
  session.updatedAt = new Date().toISOString();
  await saveExternalSession(session);
  return newChatId;
}

interface ResolvedExternalMessageRunContext {
  session: ExternalSession;
  /** The chat the conversation was in when this message arrived. */
  previousChatId: string | null;
  resolvedProjectId?: string;
  currentPath: string;
  resolvedChatId: string;
  beforeCount: number;
  runtimeData?: Record<string, unknown>;
  /** Whatever the chat was opened with; absent means the full workspace. */
  chatContextMode?: ChatContextMode;
}

async function resolveExternalMessageRunContext(
  input: HandleExternalMessageInput
): Promise<ResolvedExternalMessageRunContext> {
  const t = await getServerTranslator();
  const sessionId = input.sessionId.trim();
  const explicitProjectId = input.projectId?.trim() ?? "";
  const explicitProjectName = input.projectName?.trim() ?? "";
  const explicitProjectRef = explicitProjectId || explicitProjectName;
  const explicitChatId = input.chatId?.trim() ?? "";
  const explicitCurrentPath =
    typeof input.currentPath === "string" && !input.publicMode ? input.currentPath : undefined;

  if (!sessionId) {
    throw new ExternalMessageError(400, { error: t("api.error.sessionIdRequired") });
  }

  const session = await getOrCreateExternalSession(sessionId);
  const previousChatId = input.previousChatId !== undefined ? input.previousChatId : sessionChatId(session);

  // A reply continues the chat the replied-to message came from - this
  // morning's report, or an answer from last week - and the conversation stays
  // there afterwards, together with that chat's project. Saved at once: a file
  // that arrives with the reply re-reads the session before it runs.
  if (!explicitChatId && input.telegramReplyToMessageId) {
    const telegramChatId = telegramChatIdOf(input.toolRuntimeData);
    const replyChatId = telegramChatId === null
      ? null
      : await chatForTelegramMessage({
          botKey: input.telegramBotKey || RELAY_BOT_KEY,
          telegramChatId,
          messageId: input.telegramReplyToMessageId,
        });
    const replyChat = replyChatId ? await getChat(replyChatId) : null;
    if (replyChat && replyChat.id !== sessionChatId(session)) {
      moveSessionToChat(session, replyChat);
      session.updatedAt = new Date().toISOString();
      await saveExternalSession(session);
    }
  }

  const projects = await getAllProjects();
  const projectById = new Map(projects.map((project) => [project.id, project]));
  if (session.activeProjectId && !projectById.has(session.activeProjectId)) {
    session.activeProjectId = null;
  }

  let resolvedProjectId: string | undefined;

  if (explicitProjectRef) {
    const resolvedProject = resolveProjectByIdOrName(projects, explicitProjectRef);
    if (resolvedProject.ambiguous) {
      throw new ExternalMessageError(409, {
        error: t("api.error.projectNameAmbiguous", { project: explicitProjectRef }),
        availableProjects: projects.map((project) => ({
          id: project.id,
          name: project.name,
        })),
      });
    }
    if (!resolvedProject.project) {
      throw new ExternalMessageError(404, {
        error: t("api.error.projectRefNotFound", { project: explicitProjectRef }),
        availableProjects: projects.map((project) => ({
          id: project.id,
          name: project.name,
        })),
      });
    }
    resolvedProjectId = resolvedProject.project.id;
    session.activeProjectId = resolvedProject.project.id;
  } else if (session.activeProjectId && projectById.has(session.activeProjectId)) {
    resolvedProjectId = session.activeProjectId;
  }

  const contextId = contextKey(resolvedProjectId);
  const currentPath = explicitCurrentPath ?? session.currentPaths[contextId] ?? "";

  let resolvedChatId: string;
  if (explicitChatId) {
    const explicitChat = await getChat(explicitChatId);
    if (!explicitChat) {
      throw new ExternalMessageError(404, { error: t("api.error.chatNotFound", { chatId: explicitChatId }) });
    }
    if (
      !mayUseChatForProject({
        session,
        chatId: explicitChatId,
        chatProjectId: explicitChat.projectId,
        requestedProjectId: resolvedProjectId,
      })
    ) {
      throw new ExternalMessageError(409, {
        error: t("api.error.chatProjectMismatch"),
      });
    }
    resolvedChatId = explicitChatId;
  } else {
    // No project check: the session's chat is the conversation, and the project
    // it happens to be filed under is not a reason to start a new one.
    resolvedChatId = await ensureSessionChat(session, resolvedProjectId, t);
  }

  const beforeChat = await getChat(resolvedChatId);
  const beforeCount = beforeChat?.messages.length ?? 0;

  const runtimeData = input.publicMode
    ? {
        ...(input.runtimeData || {}),
        publicMode: true,
        lockedProjectId: resolvedProjectId || null,
        instructions:
          t("api.external.publicModeInstructions"),
      }
    : await withRepliedToFile(input, resolvedChatId);

  return {
    session,
    previousChatId,
    resolvedProjectId,
    currentPath,
    resolvedChatId,
    beforeCount,
    runtimeData,
    chatContextMode: beforeChat?.contextMode,
  };
}

function telegramRuntimeOf(toolRuntimeData: Record<string, unknown> | undefined): { chatId: string | number; botToken?: string } | null {
  const chatId = telegramChatIdOf(toolRuntimeData);
  if (chatId === null) return null;
  const raw = toolRuntimeData?.telegram as Record<string, unknown>;
  const botToken = typeof raw.botToken === "string" && raw.botToken.trim() ? raw.botToken.trim() : undefined;
  return { chatId, ...(botToken ? { botToken } : {}) };
}

/**
 * A reply to a message that carried a file - a picture we sent, a photo the
 * person sent earlier - names that file for the agent. Telegram passes only the
 * caption, and "make it like this one" then had nothing to point at.
 */
async function withRepliedToFile(
  input: HandleExternalMessageInput,
  chatId: string
): Promise<Record<string, unknown> | undefined> {
  const runtimeData = input.runtimeData;
  const telegram = runtimeData?.telegram;
  if (!input.telegramReplyToMessageId || !telegram || typeof telegram !== "object" || Array.isArray(telegram)) {
    return runtimeData;
  }
  const telegramChatId = telegramChatIdOf(input.toolRuntimeData);
  if (telegramChatId === null) return runtimeData;
  const file = await fileForTelegramMessage({
    botKey: input.telegramBotKey || RELAY_BOT_KEY,
    telegramChatId,
    messageId: input.telegramReplyToMessageId,
    chatId,
  }).catch(() => null);
  if (!file) return runtimeData;
  return { ...runtimeData, telegram: { ...(telegram as Record<string, unknown>), inReplyToFile: file } };
}

function telegramChatIdOf(toolRuntimeData: Record<string, unknown> | undefined): string | number | null {
  const raw = toolRuntimeData?.telegram;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const chatId = (raw as Record<string, unknown>).chatId;
  return typeof chatId === "string" || typeof chatId === "number" ? chatId : null;
}

/** Whether this message came in through a Telegram bot, ours or the deployment's. */
function isTelegramMessage(input: HandleExternalMessageInput): boolean {
  return Boolean(input.telegramVia) || telegramChatIdOf(input.toolRuntimeData) !== null;
}

async function chatTitle(chatId: string): Promise<string | null> {
  return (await getChat(chatId))?.title ?? null;
}

type ChatCommand = { kind: "list" } | { kind: "open"; shortId: string };

/**
 * The two chat commands a messenger needs, since it has no chat list: /chats
 * shows the recent ones, each with a /c_<id> command that opens it.
 *
 * Answered here rather than by the model, for the same reasons the project
 * button is: instant, free, and not dependent on the model choosing a tool.
 */
export function isChatCommand(message: string): boolean {
  return parseChatCommand(message) !== null || isResetCommand(message) || isFilesCommand(message) || isHereCommand(message);
}

/**
 * `/here`: run this chat on the side that is reading it. A chat that was
 * switched to another side stops answering when that side goes away, and a
 * messenger has no switch to put it back with.
 */
export function isHereCommand(message: string): boolean {
  const first = message.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return first.split("@", 1)[0] === "/here";
}

/**
 * `/files`: the files the last answer made, sent to this chat. The answer says
 * which they are; asking for them is one word, instead of a request the model
 * has to understand and carry out.
 */
export function isFilesCommand(message: string): boolean {
  const first = message.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return first.split("@", 1)[0] === "/files";
}

/**
 * `/reset`: stop a turn that seems stuck and keep the conversation. A messenger
 * has no stop button, and behind a queue the word "stop" can sit waiting behind
 * the turn it is meant to stop; this is the way out that does not depend on the
 * model understanding it.
 *
 * It reaches a running turn wherever messages are handled side by side: through
 * the deployment's shared bot and through a webhook. A workspace's own bot in
 * polling mode - a self-hosted one - takes its messages one after another, so
 * anything sent during a turn is read when that turn ends; there the watchdog
 * (turn-watchdog.ts) is what ends a turn that has gone quiet.
 */
export function isResetCommand(message: string): boolean {
  const first = message.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return first.split("@", 1)[0] === "/reset";
}

function parseChatCommand(message: string): ChatCommand | null {
  const first = message.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const command = first.split("@", 1)[0];
  if (command === "/chats") return { kind: "list" };
  const open = /^\/c_([a-z0-9]{4,32})$/.exec(command);
  return open ? { kind: "open", shortId: open[1] } : null;
}

function formatAgo(
  iso: string,
  t: (key: MessageKey, values?: Record<string, string | number | boolean | null | undefined>) => string
): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return t("telegram.chats.justNow");
  if (minutes < 60) return t("telegram.chats.minutesAgo", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("telegram.chats.hoursAgo", { count: hours });
  return t("telegram.chats.daysAgo", { count: Math.round(hours / 24) });
}

async function answerChatCommand(
  command: ChatCommand,
  context: ResolvedExternalMessageRunContext
): Promise<ExternalMessageResult> {
  const t = await getServerTranslator();
  const { session } = context;
  let reply: string;
  let activeChatId = context.resolvedChatId;
  let activeProjectId = context.resolvedProjectId ?? null;

  if (command.kind === "list") {
    const chats = await listChatSummaries({ limit: 10 });
    reply = chats.length === 0
      ? t("telegram.chats.empty")
      : [
          t("telegram.chats.title"),
          "",
          ...chats.map((chat) => {
            const where = [chat.projectName, formatAgo(chat.updatedAt, t)].filter(Boolean).join(" · ");
            const title = chat.title.length > 60 ? `${chat.title.slice(0, 59)}…` : chat.title;
            const current = chat.id === context.resolvedChatId ? ` ${t("telegram.chats.current")}` : "";
            return `${chat.scheduledJob ? "🕒" : chat.visitFrom ? "↪️" : "💬"} ${title}${current}\n   ${where ? `${where} · ` : ""}/c_${chatShortId(chat.id)}`;
          }),
          "",
          t("telegram.chats.hint"),
        ].join("\n");
  } else {
    const chat = await findChatByShortId(command.shortId);
    if (!chat) {
      reply = t("telegram.chats.notFound");
    } else {
      moveSessionToChat(session, chat);
      activeChatId = chat.id;
      activeProjectId = chat.projectId ?? null;
      const last = lastConversationLine(chat);
      reply = [
        t("telegram.chats.opened", { title: chat.title }),
        last ? t("telegram.chats.lastMessage", { text: last }) : "",
      ].filter(Boolean).join("\n\n");
    }
  }

  session.updatedAt = new Date().toISOString();
  await saveExternalSession(session);
  const activeProject = activeProjectId ? await getProject(activeProjectId) : null;
  return {
    success: true,
    sessionId: session.id,
    reply,
    context: {
      activeProjectId,
      activeProjectName: activeProject?.name ?? null,
      activeChatId,
      activeChatTitle: await chatTitle(activeChatId),
      currentPath: session.currentPaths[contextKey(activeProjectId)] ?? "",
    },
    // The command's own answer already names the chat.
    chatChanged: false,
    switchedProject: null,
    createdProject: null,
  };
}

function sanitizeExternalFileName(value: string): string {
  const safe = value.trim().replace(/[\\/]+/g, "_");
  return safe || `telegram-file-${Date.now()}`;
}

/**
 * True when this message is the Telegram exit-project button, not typed prose.
 *
 * Matched on the label's fixed part so renaming a project cannot orphan the
 * button. Only for messages arriving through a bot: the same words sent to the
 * external API by a program should still reach the agent.
 */
async function isExitProjectMessage(message: string, via: string | undefined): Promise<boolean> {
  if (!via) return false;
  const t = await getServerTranslator();
  const prefix = t("telegram.bot.exitProject", { project: "" }).trim();
  if (!prefix) return false;
  return message.trim().toLowerCase().startsWith(prefix.toLowerCase());
}

async function answerHere(context: ResolvedExternalMessageRunContext): Promise<ExternalMessageResult> {
  const { session, previousChatId, resolvedProjectId, currentPath, resolvedChatId } = context;
  const t = await getServerTranslator();
  const here = remoteEnabled() ? localNode() : null;
  let reply = t("external.here.unavailable");
  if (here) {
    const chat = await getChat(resolvedChatId);
    if (chat && chat.home !== here) {
      // A turn that is working - here, or over there - is not moved from under itself.
      const other = isRemoteHome(chat.home) ? await remoteChatState(resolvedChatId, chat.home) : null;
      const working = Boolean(getActiveRun(resolvedChatId) || getLiveRun(resolvedChatId)) || other?.running === true;
      // ... and this side takes the chat over only once it holds what the other side wrote.
      const behind = !working && other !== null && (await waitForCover(resolvedChatId, other.head, { timeoutMs: switchWaitMs() })).length > 0;
      if (working) {
        reply = t("external.here.busy");
      } else if (behind) {
        reply = t("external.here.notSynced");
      } else {
        chat.home = here;
        // The newer copy wins when the two sides' files are joined.
        chat.updatedAt = stampAfter(chat.updatedAt);
        await saveChat(chat);
        forgetHandOver(resolvedChatId);
        reply = t("external.here.done");
      }
    } else {
      reply = t("external.here.already");
    }
  }
  return {
    success: true,
    sessionId: session.id,
    reply,
    context: {
      activeProjectId: resolvedProjectId || null,
      activeProjectName: null,
      activeChatId: resolvedChatId,
      activeChatTitle: await chatTitle(resolvedChatId),
      currentPath: currentPath || "",
    },
    chatChanged: Boolean(previousChatId) && resolvedChatId !== previousChatId,
    switchedProject: { toProjectId: null, toProjectName: null },
    createdProject: null,
  };
}

async function answerReset(context: ResolvedExternalMessageRunContext): Promise<ExternalMessageResult> {
  const { session, previousChatId, resolvedProjectId, currentPath, resolvedChatId } = context;
  const t = await getServerTranslator();
  const outcome = await resetChatTurn(resolvedChatId);
  const reply = !outcome.found
    ? t("external.run.resetIdle")
    : [
      outcome.hadQuestion ? t("external.run.resetQuestion") : t("external.run.reset"),
      outcome.abandoned ? t("external.run.resetFreed") : "",
    ].filter(Boolean).join("\n\n");
  return {
    success: true,
    sessionId: session.id,
    reply,
    context: {
      activeProjectId: resolvedProjectId || null,
      activeProjectName: null,
      activeChatId: resolvedChatId,
      activeChatTitle: await chatTitle(resolvedChatId),
      currentPath: currentPath || "",
    },
    chatChanged: Boolean(previousChatId) && resolvedChatId !== previousChatId,
    switchedProject: { toProjectId: null, toProjectName: null },
    createdProject: null,
  };
}

/** The newest answer in a chat that carries files, and what it carries. */
function lastFileGroups(chat: Awaited<ReturnType<typeof getChat>>): ProducedGroup[] {
  for (let index = (chat?.messages.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = chat!.messages[index];
    // Read back through the shape check: a chat is a file other computers write to as well.
    const files = message.role === "assistant" ? cleanProducedGroups(message.files) : [];
    if (files.length > 0) return files;
  }
  return [];
}

/** The files named in a short line: up to three names, then how many more. */
function fileNamesLine(groups: ProducedGroup[], moreWord: (count: number) => string): string {
  const names = groups.flatMap((group) => group.items.map((item) => item.path.split("/").pop() ?? item.path));
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  const shown = names.slice(0, 3).join(", ");
  return total > Math.min(3, names.length) ? `${shown} ${moreWord(total - Math.min(3, names.length))}` : shown;
}

async function answerFiles(
  context: ResolvedExternalMessageRunContext,
  input: HandleExternalMessageInput
): Promise<ExternalMessageResult> {
  const { session, previousChatId, resolvedProjectId, currentPath, resolvedChatId } = context;
  const t = await getServerTranslator();
  const groups = lastFileGroups(await getChat(resolvedChatId));
  const telegram = telegramRuntimeOf(input.toolRuntimeData);
  const run = telegram ? { chatId: telegram.chatId, botToken: telegram.botToken } : null;

  let reply: string;
  if (groups.length === 0) {
    reply = t("external.files.none");
  } else {
    const files = groups.flatMap((group) => group.items.map((item) => ({ project: group.project, path: item.path })));
    const names = fileNamesLine(groups, (count) => t("external.files.more", { count }));
    const failure = (outcome: { reason: string; error?: string }) =>
      outcome.reason === "too-large" ? t("external.files.tooLarge")
        : outcome.reason === "no-destination" ? t("api.error.telegramNoDestination")
          : outcome.reason === "not-found" ? t("external.files.gone")
            : outcome.error ?? t("api.error.telegramSendFailed");
    if (files.length <= 3) {
      let sent = 0;
      let problem: string | null = null;
      for (const file of files) {
        const outcome = await sendWorkspaceFileToTelegram({ ...file, chatId: resolvedChatId, run });
        if (outcome.ok) sent += 1;
        else problem = failure(outcome);
      }
      reply = sent > 0 ? [t("external.files.sent", { names }), problem].filter(Boolean).join("\n") : problem ?? t("external.files.gone");
    } else {
      // Several groups can only be one archive per folder; the common case is one.
      const outcomes: Awaited<ReturnType<typeof sendWorkspaceFilesAsArchive>>[] = [];
      for (const group of groups) {
        outcomes.push(await sendWorkspaceFilesAsArchive({
          project: group.project,
          paths: group.items.map((item) => item.path),
          chatId: resolvedChatId,
          run,
        }));
      }
      const bad = outcomes.find((outcome) => !outcome.ok);
      // What went is what the archives held: a message keeps its first few files and counts the rest.
      const delivered = groups.filter((_, index) => outcomes[index]?.ok);
      const sentCount = delivered.reduce((sum, group) => sum + group.items.length, 0);
      const totalCount = delivered.reduce((sum, group) => sum + group.total, 0);
      reply = delivered.length > 0
        ? totalCount > sentCount
          ? t("external.files.sentArchivePart", { count: sentCount, total: totalCount })
          : t("external.files.sentArchive", { count: sentCount })
        : bad && !bad.ok ? failure(bad) : t("external.files.gone");
    }
  }

  return {
    success: true,
    sessionId: session.id,
    reply,
    context: {
      activeProjectId: resolvedProjectId || null,
      activeProjectName: null,
      activeChatId: resolvedChatId,
      activeChatTitle: await chatTitle(resolvedChatId),
      currentPath: currentPath || "",
    },
    chatChanged: Boolean(previousChatId) && resolvedChatId !== previousChatId,
    switchedProject: { toProjectId: null, toProjectName: null },
    createdProject: null,
  };
}

/**
 * The chat a guest's session talks in, made on its first message: the same
 * session and chat the JSON route would use, so a conversation begun from a
 * screen that streams and one begun from an older caller are one conversation.
 */
export async function resolveGuestSessionChat(sessionId: string, projectId: string): Promise<{ chatId: string; projectId: string }> {
  const context = await resolveExternalMessageRunContext({ sessionId, message: "", projectId, publicMode: true });
  if (!context.resolvedProjectId) throw new ExternalMessageError(404, { error: "Project not found." });
  return { chatId: context.resolvedChatId, projectId: context.resolvedProjectId };
}

export async function handleExternalMessage(
  input: HandleExternalMessageInput
): Promise<ExternalMessageResult> {
  const message = input.message.trim();
  if (!message) {
    const t = await getServerTranslator();
    throw new ExternalMessageError(400, { error: t("api.error.messageRequired") });
  }

  const runContext = await resolveExternalMessageRunContext(input);
  const {
    session,
    previousChatId,
    resolvedProjectId,
    currentPath,
    resolvedChatId,
    beforeCount,
    runtimeData,
    chatContextMode,
  } = runContext;

  // Leaving a project is a state change in the interface, so it is answered
  // here rather than by running the model: it should be instant, it should not
  // cost a turn, and it should not depend on the model choosing to call the
  // tool. Handled at this level so both the workspace's own bot and the
  // deployment's shared one behave the same way.
  if (await isExitProjectMessage(message, input.telegramVia)) {
    session.activeProjectId = null;
    session.updatedAt = new Date().toISOString();
    await saveExternalSession(session);
    const t = await getServerTranslator();
    return {
      success: true,
      sessionId: session.id,
      reply: t("telegram.bot.leftProject"),
      context: {
        activeProjectId: null,
        activeProjectName: null,
        activeChatId: resolvedChatId,
        activeChatTitle: await chatTitle(resolvedChatId),
        currentPath: "",
      },
      chatChanged: false,
      switchedProject: { toProjectId: null, toProjectName: null },
      createdProject: null,
    };
  }

  // Remember where this came from, so a schedule or a later background run can
  // still reach the user once this request is over. A message forwarded by the
  // deployment's bot has to go back out through the relay, because its token
  // does not belong to this workspace. The session goes with it, so a delivery
  // knows which conversation to move.
  await rememberTelegramDestinationFromRuntime(
    input.toolRuntimeData,
    input.telegramVia ?? "relay",
    session.id
  );

  const chatCommand = isTelegramMessage(input) ? parseChatCommand(message) : null;
  if (chatCommand) return answerChatCommand(chatCommand, runContext);
  if (isTelegramMessage(input) && !input.publicMode && isResetCommand(message)) return answerReset(runContext);
  if (isTelegramMessage(input) && !input.publicMode && isFilesCommand(message)) return answerFiles(runContext, input);
  if (isTelegramMessage(input) && !input.publicMode && isHereCommand(message)) return answerHere(runContext);

  // A message sent while this chat is already working belongs to that run, not
  // to a second agent of its own. Over a messenger there is no stop button, so
  // the word is the only way to reach a turn in progress.
  const joinedFiles = await filesSentWith(resolvedChatId, input.attachedFiles);
  const joined = await joinActiveRun(resolvedChatId, message, {
    modelText: steerModelText(message, joinedFiles),
    ...(joinedFiles.length ? { files: joinedFiles.map((file) => file.name) } : {}),
  });
  if (joined) {
    const t = await getServerTranslator();
    return {
      success: true,
      sessionId: session.id,
      reply: joined === "stopped"
        ? t("external.run.stopped")
        : joined === "refused"
          ? t("external.run.commandWhileRunning")
          : t("external.run.steered"),
      context: {
        activeProjectId: resolvedProjectId || null,
        activeProjectName: null,
        activeChatId: resolvedChatId,
        activeChatTitle: await chatTitle(resolvedChatId),
        currentPath: currentPath || "",
      },
      chatChanged: Boolean(previousChatId) && resolvedChatId !== previousChatId,
      switchedProject: { toProjectId: null, toProjectName: null },
      createdProject: null,
    };
  }

  if (input.controlOnly) {
    return {
      success: true,
      sessionId: session.id,
      reply: "",
      handled: false,
      context: {
        activeProjectId: resolvedProjectId || null,
        activeProjectName: null,
        activeChatId: resolvedChatId,
        activeChatTitle: await chatTitle(resolvedChatId),
        currentPath: currentPath || "",
      },
      chatChanged: false,
      switchedProject: { toProjectId: null, toProjectName: null },
      createdProject: null,
    };
  }

  const outcome: { stopped?: boolean; files?: ProducedGroup[]; filesSent?: boolean; chatBefore?: number } = {};
  let reply = await runPiAgentText({
    outcome,
    chatId: resolvedChatId,
    userMessage: message,
    projectId: resolvedProjectId,
    // The mode belongs to the chat, not to the surface answering it: a light
    // chat opened in the web stays light when the next message arrives from
    // Telegram, instead of quietly costing forty times as much there.
    chatContextMode,
    cwd: currentPath || undefined,
    runtimeData,
    toolRuntimeData: input.toolRuntimeData,
    enableEggentTools: input.publicMode ? false : undefined,
    // A visitor of a public link may ask and be answered, and nothing else: no
    // shell, no writing, no web, nothing outside the project. See public-share.ts.
    publicShare: input.publicMode === true,
    onProgress: input.onProgress,
    // A chat that lives on the other side of a paired workspace and computer is
    // run there and read back here, the same as from the browser.
    allowHandover: input.publicMode !== true,
  });

  // A Telegram answer cannot carry a file the way the browser's does, so it says
  // there is one and how to get it - unless the agent already sent it.
  if (isTelegramMessage(input) && !input.publicMode && outcome.files?.length && !outcome.filesSent) {
    const t = await getServerTranslator();
    const names = fileNamesLine(outcome.files, (count) => t("external.files.more", { count }));
    reply = `${reply}\n\n${t("external.files.hint", { names })}`;
  }

  const afterChat = await getChat(resolvedChatId);
  // A turn that ran on the other side says where its own messages begin: this
  // side's copy of the chat may have been behind it, and counting from here took
  // what an earlier turn over there had written for what this one did.
  const newMessages = afterChat?.messages.slice(outcome.chatBefore ?? beforeCount) ?? [];

  let switchSignal: SwitchProjectSignal | null = null;
  let createSignal: CreateProjectSignal | null = null;
  let chatSignal: SwitchChatSignal | null = null;
  for (let i = newMessages.length - 1; !input.publicMode && i >= 0; i -= 1) {
    if (!chatSignal) {
      chatSignal = parseSwitchChatSignal(newMessages[i]);
    }
    if (!switchSignal) {
      const parsedSwitch = parseSwitchProjectSignal(newMessages[i]);
      if (parsedSwitch) {
        switchSignal = parsedSwitch;
      }
    }
    if (!createSignal) {
      const parsedCreate = parseCreateProjectSignal(newMessages[i]);
      if (parsedCreate) {
        createSignal = parsedCreate;
      }
    }
    if (switchSignal && createSignal) {
      break;
    }
  }

  const projectsAfter = await getAllProjects();
  const projectByIdAfter = new Map(
    projectsAfter.map((project) => [project.id, project])
  );

  let activeProjectId = resolvedProjectId ?? null;
  let activeChatId = resolvedChatId;
  let activeCurrentPath = currentPath;
  const contextId = contextKey(resolvedProjectId);
  // The agent moved the conversation to another chat: the person's next
  // message continues there, in that chat's project. It outranks a project
  // switch in the same turn, which a chat already implies.
  const switchedChat = chatSignal ? await getChat(chatSignal.chatId) : null;

  if (switchedChat) {
    session.currentPaths[contextId] = currentPath;
    moveSessionToChat(session, switchedChat);
    activeChatId = switchedChat.id;
    activeProjectId = switchedChat.projectId ?? null;
    activeCurrentPath = session.currentPaths[contextKey(activeProjectId)] ?? "";
  } else if (switchSignal && (switchSignal.projectId === null || projectByIdAfter.has(switchSignal.projectId))) {
    activeProjectId = switchSignal.projectId;
    session.activeProjectId = switchSignal.projectId;
    const switchedContextKey = contextKey(switchSignal.projectId);
    session.currentPaths[switchedContextKey] = switchSignal.currentPath ?? "";
    activeCurrentPath = switchSignal.currentPath ?? "";
    const t = await getServerTranslator();
    activeChatId = await ensureSessionChat(session, switchSignal.projectId ?? undefined, t);
  } else if (createSignal && projectByIdAfter.has(createSignal.projectId)) {
    activeProjectId = createSignal.projectId;
    session.activeProjectId = createSignal.projectId;
    const createdContextKey = contextKey(createSignal.projectId);
    session.currentPaths[createdContextKey] = "";
    activeCurrentPath = "";
    const t = await getServerTranslator();
    activeChatId = await ensureSessionChat(session, createSignal.projectId, t);
  } else {
    if (resolvedProjectId) {
      session.activeProjectId = resolvedProjectId;
    }
    session.currentPaths[contextId] = currentPath;
    setSessionChatId(session, resolvedChatId);
  }

  setSessionChatId(session, activeChatId);
  session.updatedAt = new Date().toISOString();
  await saveExternalSession(session);

  const activeProject = activeProjectId
    ? await getProject(activeProjectId)
    : null;

  return {
    success: true,
    sessionId: session.id,
    reply,
    ...(outcome.stopped ? { stopped: true } : {}),
    context: {
      activeProjectId,
      activeProjectName: activeProject?.name ?? null,
      activeChatId,
      activeChatTitle: await chatTitle(activeChatId),
      currentPath: activeCurrentPath,
    },
    chatChanged: Boolean(previousChatId) && activeChatId !== previousChatId,
    switchedProject:
      !switchedChat && switchSignal && (switchSignal.projectId === null || projectByIdAfter.has(switchSignal.projectId))
        ? {
            toProjectId: switchSignal.projectId,
            toProjectName: switchSignal.projectId
              ? projectByIdAfter.get(switchSignal.projectId)?.name ?? null
              : "Orchestrator",
          }
        : null,
    createdProject:
      !switchedChat && createSignal && projectByIdAfter.has(createSignal.projectId)
        ? {
            id: createSignal.projectId,
            name: projectByIdAfter.get(createSignal.projectId)?.name ?? null,
          }
        : null,
  };
}

export async function handleExternalMediaMessage(
  input: HandleExternalMediaMessageInput
): Promise<ExternalMessageResult> {
  const context = await resolveExternalMessageRunContext(input);
  const saved = await saveChatFile(
    context.resolvedChatId,
    input.file.buffer,
    sanitizeExternalFileName(input.file.filename)
  );

  const incomingMessage = withoutShareSheetCaption(input.message.trim(), input.file.filename);
  const isVoice = input.file.kind === "voice";
  let effectiveMessage = incomingMessage;

  if (isVoice) {
    const transcript = await transcribeVoiceNote({
      chatId: context.resolvedChatId,
      filePath: saved.path,
      savedName: saved.name,
      mimeType: input.file.mimeType,
    });
    const tVoice = await getServerTranslator();
    effectiveMessage = [
      incomingMessage ? tVoice("chat.voice.comment", { text: incomingMessage }) : "",
      tVoice("chat.voice.transcript", { text: transcript }),
    ].filter(Boolean).join("\n\n");
  }

  if (effectiveMessage) {
    return handleExternalMessage({
      ...input,
      attachedFiles: [saved.name],
      message: isVoice ? effectiveMessage : `${effectiveMessage}\n\n${(await getServerTranslator())("api.external.attachedFile", { name: saved.name })}`,
      projectId: context.resolvedProjectId,
      chatId: context.resolvedChatId,
      currentPath: context.currentPath,
      previousChatId: context.previousChatId,
    });
  }

  const activeProjectId = context.resolvedProjectId ?? null;
  const activeContextKey = contextKey(context.resolvedProjectId);
  setSessionChatId(context.session, context.resolvedChatId);
  context.session.currentPaths[activeContextKey] = context.currentPath;
  if (context.resolvedProjectId) context.session.activeProjectId = context.resolvedProjectId;
  context.session.updatedAt = new Date().toISOString();
  await saveExternalSession(context.session);

  const activeProject = activeProjectId ? await getProject(activeProjectId) : null;
  return {
    success: true,
    sessionId: context.session.id,
    reply: (await getServerTranslator())("api.external.fileSaved", { name: saved.name }),
    context: {
      activeProjectId,
      activeProjectName: activeProject?.name ?? null,
      activeChatId: context.resolvedChatId,
      activeChatTitle: await chatTitle(context.resolvedChatId),
      currentPath: context.currentPath,
    },
    chatChanged: Boolean(context.previousChatId) && context.resolvedChatId !== context.previousChatId,
    switchedProject: null,
    createdProject: null,
  };
}
