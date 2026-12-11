"use client";

import { useChatUploads } from "@/store/chat-uploads";
import { useBrowserPanel } from "@/components/browser-panel";
import { agentOpenedBrowser } from "@/lib/browser/opened-by-agent";
import { useChat } from "@ai-sdk/react";
import { Button } from "@/components/ui/button";
import { Minimize2 } from "lucide-react";
import { setFocusMode, useFocusMode } from "@/lib/focus-mode";
import { usePathname, useRouter } from "next/navigation";
import { DefaultChatTransport } from "ai";
import type { UIMessage } from "ai";
import { ChatMessages, type QuickSkillAction } from "./chat-messages";
import { MailReplyBanner, MailReplyProvider } from "@/components/mail/mail-reply";
import { CardChatBanner } from "@/components/board/card-chat-banner";
import type { MailReplyInfo } from "@/lib/mail/types";
import type { EmailLetterInfo } from "@/lib/email/types";
import { EmailLetterBanner } from "@/components/email/email-chat-notes";
import { ChatInput } from "./chat-input";
import { openFileForAgent, useAppStore } from "@/store/app-store";
import type { VoiceCallBindings } from "@/components/chat/voice-call";
import { describeTurn, voiceContextOf, type TurnMessage } from "@/lib/voice/tools";
import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import type { ChatContextMode, ChatMessage } from "@/lib/types";
import type { PiRuntimeStats } from "@/lib/pi/types";
import type { PiPendingInteraction } from "@/lib/pi/interaction-types";
import { useBackgroundSync } from "@/hooks/use-background-sync";
import { useActiveRuns } from "@/hooks/use-active-runs";
import { useRemoteStatus } from "@/hooks/use-remote-status";
import { canRunHereInstead, parseHandoverFailure, type HandoverFailure } from "@/lib/remote/client";
import { parseHome, type ChatHome } from "@/lib/remote/types";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n/messages";
import { DASHBOARD_CHAT_ROOT, chatPath } from "@/lib/dashboard-routes";
import { takeFirstTask } from "@/lib/first-task";
import { generateClientId } from "@/lib/utils";
import { parseShellInput } from "@/lib/terminal/format";
import { useShellRuns } from "@/store/shell-runs";
import { ShellActionsProvider, type ShellActions } from "@/components/chat/shell-actions";
import { EngineFallbackProvider, type EngineFallback } from "@/components/chat/engine-fallback";
import { saveEngineChoice } from "@/lib/engines/client";
import { readSteerDelivered, readSteerQueue, STEER_DELIVERED_PART, STEER_QUEUE_PART } from "@/lib/pi/steer-shape";
import { useMcpApps } from "@/store/mcp-apps";
import { steerRunOf, steerStateOf, type SteerView } from "@/components/chat/steer-bubble";
import { chatMessagesToUIMessages, getLatestPendingInteraction } from "@/lib/chat/ui-messages";
import { lastUserMessage } from "@/lib/chat/request-messages";

function isPiRuntimeStats(value: unknown): value is PiRuntimeStats {
  return typeof value === "object" && value !== null;
}

function getLatestPiRuntimeStats(messages: UIMessage[]): PiRuntimeStats | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j] as { type?: string; data?: unknown };
      if (part.type === "data-piStats" && isPiRuntimeStats(part.data)) {
        return part.data;
      }
    }
  }
  return null;
}

export interface PiCompactionStatus {
  state: "running" | "completed" | "failed";
  reason?: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  message: string;
  timestamp?: string;
}

function isPiCompactionStatus(value: unknown): value is PiCompactionStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.state === "running" || record.state === "completed" || record.state === "failed") &&
    typeof record.message === "string"
  );
}

function getLatestPiCompactionStatus(messages: UIMessage[]): PiCompactionStatus | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j] as { type?: string; data?: unknown };
      if (part.type === "data-piCompaction" && isPiCompactionStatus(part.data)) {
        return part.data;
      }
    }
  }
  return null;
}

export interface EggentActionNotice {
  level: "info" | "warning" | "critical";
  title: string;
  body: string;
  actionLabel?: string;
  actionUrl?: string;
  timestamp?: string;
}

function isEggentActionNotice(value: unknown): value is EggentActionNotice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.title === "string" || typeof record.body === "string";
}

/** Only surface a notice raised during the current turn, not stale ones from history. */
function getLatestEggentNotice(messages: UIMessage[]): EggentActionNotice | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "user") return null;
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j] as { type?: string; data?: unknown };
      if (part.type === "data-eggentNotice" && isEggentActionNotice(part.data)) {
        return part.data;
      }
    }
  }
  return null;
}

/**
 * What the turn still has to read, as it last said: the queue part of the
 * answer being written. Only the newest answer has one that matters.
 */
function getLatestSteerQueue(messages: UIMessage[]): Array<{ messageId: string; text: string }> {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return [];
  for (let j = last.parts.length - 1; j >= 0; j -= 1) {
    const part = last.parts[j] as { type?: string; data?: unknown };
    if (part.type === STEER_QUEUE_PART) return readSteerQueue(part.data);
  }
  return [];
}

/** The messages the turn has read, by id: drawn where they were read, no longer waiting. */
function deliveredSteerIds(messages: UIMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== STEER_DELIVERED_PART) continue;
      const said = readSteerDelivered((part as { data?: unknown }).data);
      if (said) ids.add(said.messageId);
    }
  }
  return ids;
}

/** A message the screen sent to a working turn, until the turn shows it read or the turn is over. */
interface SteerDraft {
  messageId: string;
  text: string;
  /** sending: on its way; queued: the turn has it; after-turn: the turn was ending, so it goes as a turn of its own. */
  state: "sending" | "queued" | "after-turn";
}

interface SwitchProjectResult {
  success?: boolean;
  action?: string;
  projectId?: string | null;
  currentPath?: string;
}

interface CreateProjectResult {
  success?: boolean;
  action?: string;
  projectId?: string;
}

function tryParseSwitchProjectResult(output: unknown): SwitchProjectResult | null {
  if (output == null) return null;

  let parsed: unknown = output;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.action !== "switch_project" || record.success !== true) {
    return null;
  }

  const rawProjectId = typeof record.projectId === "string" ? record.projectId.trim() : undefined;
  if (!rawProjectId) {
    return null;
  }
  const projectId = rawProjectId === "none" ? null : rawProjectId;

  return {
    success: true,
    action: "switch_project",
    projectId,
    currentPath:
      typeof record.currentPath === "string" ? record.currentPath : undefined,
  };
}

function tryParseCreateProjectResult(output: unknown): CreateProjectResult | null {
  if (output == null) return null;

  let parsed: unknown = output;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.action !== "create_project" || record.success !== true) {
    return null;
  }

  const projectId = typeof record.projectId === "string" ? record.projectId : undefined;
  if (!projectId?.trim()) {
    return null;
  }

  return {
    success: true,
    action: "create_project",
    projectId,
  };
}

function extractToolPartInfo(
  part: UIMessage["parts"][number],
  toolName: string
): { key: string; output: unknown } | null {
  if (part.type === "dynamic-tool") {
    const dynamicPart = part as {
      type: "dynamic-tool";
      toolName: string;
      toolCallId: string;
      state: string;
      output?: unknown;
    };
    if (
      dynamicPart.toolName !== toolName ||
      dynamicPart.state !== "output-available"
    ) {
      return null;
    }
    return {
      key: dynamicPart.toolCallId ? `${toolName}:${dynamicPart.toolCallId}` : "",
      output: dynamicPart.output,
    };
  }

  if (part.type === `tool-${toolName}`) {
    const toolPart = part as {
      type: string;
      toolCallId: string;
      state: string;
      output?: unknown;
    };
    if (toolPart.state !== "output-available") {
      return null;
    }
    return {
      key: toolPart.toolCallId ? `${toolName}:${toolPart.toolCallId}` : "",
      output: toolPart.output,
    };
  }

  return null;
}

function areUIMessagesEquivalentById(
  left: UIMessage[],
  right: UIMessage[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i].id !== right[i].id) return false;
    if (left[i].role !== right[i].role) return false;
  }
  return true;
}

function formatChatErrorMessage(error: unknown, t: (key: MessageKey) => string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) {
    return t("chat.errors.emptyFinal");
  }
  return compact.length > 280 ? `${compact.slice(0, 280)}...` : compact;
}

function normalizeVisibleText(text: string): string {
  return text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim();
}

function extractVisibleAssistantText(message: UIMessage): string {
  if (message.role !== "assistant") return "";

  const text = message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  const normalizedText = normalizeVisibleText(text);
  if (normalizedText) return normalizedText;

  const responseToolText = message.parts
    .map((part) => {
      if (part.type === "dynamic-tool") {
        const dp = part as {
          toolName?: string;
          state?: string;
          output?: unknown;
        };
        if (dp.toolName !== "response" || dp.state !== "output-available") return "";
        return typeof dp.output === "string" ? dp.output : JSON.stringify(dp.output ?? "");
      }

      if (!part.type.startsWith("tool-")) return "";
      const tp = part as {
        type: string;
        state?: string;
        output?: unknown;
      };
      const toolName = tp.type.replace("tool-", "");
      if (toolName !== "response" || tp.state !== "output-available") return "";
      return typeof tp.output === "string" ? tp.output : JSON.stringify(tp.output ?? "");
    })
    .filter(Boolean)
    .join("\n");

  return normalizeVisibleText(responseToolText);
}

function assistantMessageHasToolOutput(message: UIMessage): boolean {
  if (message.role !== "assistant") return false;
  return message.parts.some((part) => {
    if (part.type === "dynamic-tool") {
      const dp = part as { state?: string };
      return dp.state === "output-available" || dp.state === "output-error";
    }
    if (!part.type.startsWith("tool-")) return false;
    const tp = part as { state?: string };
    return tp.state === "output-available" || tp.state === "output-error";
  });
}

interface ChatPanelProps {
  initialQuickSkills?: QuickSkillAction[];
  /** A signup left an employee waiting to start (lib/employees/onboarding.ts). */
  onboardingPending?: boolean;
  /** Employee ids already hired here, known when the page is rendered. */
  hiredEmployees?: string[];
  /** The workspace has nothing in it yet: its first question stands on the new-chat screen. */
  welcome?: boolean;
  appsOffered?: boolean;
}

const WELCOME_SKIPPED_KEY = "eggent.welcomeSkipped";
/** Set when the first question was answered: the first time the agent opens its browser, the panel opens with it. */
const SHOW_BROWSER_KEY = "eggent.showBrowserOnce";

function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // The browser keeps nothing here: the question comes back on the next visit, nothing worse.
  }
}

function reportWelcomeStep(event: string, chatId?: string): void {
  void fetch("/api/employees/welcome", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event, ...(chatId ? { chatId } : {}) }),
  }).catch(() => {});
}

export function ChatPanel({ initialQuickSkills = [], onboardingPending = false, hiredEmployees = [], welcome = false, appsOffered = false }: ChatPanelProps) {
  const { t } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const noFinalResponseFallback = t("chat.errors.noFinalAfterTools");
  const {
    activeChatId,
    setActiveChatId,
    activeProjectId,
    currentPath,
    setCurrentPath,
    setActiveProjectId,
    setProjects,
    addChat,
    projects,
  } = useAppStore();
  const [input, setInput] = useState("");
  // Settled when the chat is opened and then fixed: the server stores it on the
  // chat and answers from there, so this is only what a not-yet-created chat
  // will be created with, plus what the footer shows for one that exists.
  const [contextMode, setContextMode] = useState<ChatContextMode>("full");
  // A chat opened to answer a colleague's message: which message, from the stored chat.
  const [mailReply, setMailReply] = useState<MailReplyInfo | null>(null);
  const [emailLetter, setEmailLetter] = useState<EmailLetterInfo | null>(null);
  // The chat is a card on the task board.
  const [boardCard, setBoardCard] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  // The last message could not be handed to the side the chat runs on; what the person can do about it.
  const [handoverFailure, setHandoverFailure] = useState<HandoverFailure | null>(null);
  // That message, since nothing else holds it: the side the chat runs on never
  // received it and this side does not write it down until it has run. Without
  // it the screen reloads the stored chat, the message is gone, and the buttons
  // that offer to send it again send whatever the chat ended on before.
  const lastSentRef = useRef<string | null>(null);
  const unsentRef = useRef<UIMessage | null>(null);
  const handoverFailureRef = useRef<HandoverFailure | null>(null);
  // Where the chat runs: what is stored on it, or - for a chat that does not
  // exist yet - what it will be started with. Null means wherever it is typed.
  const [chatHome, setChatHome] = useState<ChatHome | null>(null);
  const [inputFocusSignal, setInputFocusSignal] = useState(0);
  const [configuredRuntimeStats, setConfiguredRuntimeStats] = useState<PiRuntimeStats | null>(null);
  const [quickSkills, setQuickSkills] = useState<QuickSkillAction[]>(initialQuickSkills);
  const [launchingSkill, setLaunchingSkill] = useState<string | null>(null);
  // Which chat's stored messages are on screen. Attaching to a running turn has
  // to wait for this, or the answer arrives over an empty transcript. Cleared
  // whenever the open chat changes, so it always means "this visit", never "the
  // last time this chat happened to be open".
  const [loadedHistoryChatId, setLoadedHistoryChatId] = useState<string | null>(null);
  // The chat whose history could not be fetched. Kept apart from the marker
  // above on purpose: for the screen this settles the question - stop waiting
  // and show what we have - but for attaching to a running turn it settles
  // nothing, and attaching over a transcript we failed to load is the thing
  // that marker exists to prevent.
  const [historyFailedChatId, setHistoryFailedChatId] = useState<string | null>(null);
  // Set beside it: a conversation whose stored messages end on the person's own
  // message had something answering it. That is worth trying to attach to
  // without waiting to be told, because it is exactly the state a chat is in
  // while a turn is running - the question is stored when the turn starts, the
  // answer only when it ends.
  const historyEndsOnUserRef = useRef(false);
  // A turn waiting on a question is written down as it stops to ask, so the
  // stored chat ends on that half of the answer instead (see turn-checkpoint.ts).
  // Attaching replays the whole turn from its start, so the stored half is
  // taken off the screen first or it would show twice.
  const historyCheckpointIdRef = useRef<string | null>(null);
  // Set from the moment stop is pressed until the server says the turn is over
  // and written down. Reloading the conversation inside that window reads the
  // chat before the half-written answer has landed in it, and the person who
  // just chose to keep that answer watches it disappear instead. State rather
  // than a ref, so clearing it is what asks for the reload.
  const [stopSettling, setStopSettling] = useState(false);
  const stopSettlingRef = useRef(false);
  stopSettlingRef.current = stopSettling;
  // Messages sent to the turn that is working, until it shows them read (see steer.ts).
  const [steerDrafts, setSteerDrafts] = useState<SteerDraft[]>([]);
  // A message a turn ended without reading, sent again as a turn of its own: the
  // next request says so once, so the chat keeps one copy of it.
  const resendOfRef = useRef<string | null>(null);

  // Internal chatId that stays stable during a message send.
  // Pre-generate a UUID so useChat always has a consistent id.
  const [internalChatId, setInternalChatId] = useState(
    () => activeChatId || generateClientId()
  );
  const syncTick = useBackgroundSync({
    topics: ["chat", "global", "projects"],
    projectId: activeProjectId ?? null,
    chatId: activeChatId ?? undefined,
  });
  const remote = useRemoteStatus(syncTick);
  const internalChatIdRef = useRef(internalChatId);
  internalChatIdRef.current = internalChatId;
  /** A stream that ended with an error, held until the run list says whether its turn lives on. */
  const brokenStreamRef = useRef<{ message: string; chatId: string; afterVersion: number } | null>(null);
  const refreshActiveRunsRef = useRef<() => void>(() => {});
  const activeRunsVersionRef = useRef(0);

  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;

  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  const contextModeRef = useRef(contextMode);
  contextModeRef.current = contextMode;

  const chatHomeRef = useRef(chatHome);
  chatHomeRef.current = chatHome;

  // Track the last activeChatId we've seen to detect external navigation
  const prevActiveChatId = useRef(activeChatId);

  // Assigned during render, so it always closes over the chat being left rather
  // than the one being opened.
  const stopStreamRef = useRef<() => void>(() => {});

  // Sync internalChatId when user navigates to a different chat via sidebar
  useEffect(() => {
    if (activeChatId !== prevActiveChatId.current) {
      prevActiveChatId.current = activeChatId;
      setChatError(null);
      // Leaving a conversation ends this view of it and not the turn: the run
      // carries on server-side and we attach to it again on the way back. What
      // this panel was tracking belongs to the chat being left, so it stops
      // being tracked here - otherwise a turn interrupted by navigation reads
      // as one that failed to answer.
      pendingProjectSwitchRef.current = false;
      submissionStartCountRef.current = null;
      stopStreamRef.current();
      // Both belong to the conversation being left. Keeping the attach attempt
      // was the bug this comment exists for: coming back to a chat that was
      // still working showed the opening message and nothing else, because the
      // attempt had already been spent on the previous visit and only a refresh
      // of the run list - a window focus, or the 30s poll - would mint a new
      // one. Keeping the loaded-history marker is the other half: it would let
      // the next attach run against the previous visit's transcript.
      resumeAttemptRef.current = null;
      setLoadedHistoryChatId(null);
      setHistoryFailedChatId(null);
      if (activeChatId !== null) {
        setInternalChatId(activeChatId);
      } else {
        // "New chat" clicked — generate fresh id
        setInternalChatId(generateClientId());
        // A light chat is a deliberate choice for one conversation, so the next
        // one starts full again rather than inheriting it.
        setContextMode("full");
        setChatHome(null);
      }
      setHandoverFailure(null);
      handoverFailureRef.current = null;
      unsentRef.current = null;
      // Said to the turn of the chat being left: that chat keeps them, this one does not show them.
      setSteerDrafts([]);
    }
  }, [activeChatId]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/skills", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(t("chat.errors.loadBundledSkills"));
        return response.json() as Promise<QuickSkillAction[]>;
      })
      .then((skills) => {
        if (!cancelled) setQuickSkills(Array.isArray(skills) ? skills : []);
      })
      .catch(() => {
        if (!cancelled) setQuickSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);


  useEffect(() => {
    const focusIfRequested = () => {
      if (typeof window === "undefined") return;
      if (window.sessionStorage.getItem("eggent-focus-chat-input") !== "1") return;
      window.sessionStorage.removeItem("eggent-focus-chat-input");
      setInputFocusSignal((value) => value + 1);
    };

    focusIfRequested();
    const listener = () => setInputFocusSignal((value) => value + 1);
    window.addEventListener("eggent:focus-chat-input", listener);
    return () => window.removeEventListener("eggent:focus-chat-input", listener);
  }, []);

  // Stable transport — body is a function so it always reads current refs.
  // /api/chat uses the Eggent agent backend by default; override only for experiments.
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: process.env.NEXT_PUBLIC_EGGENT_CHAT_API || "/api/chat",
        body: () => {
          // The file open beside the chat, so "here" means something to the agent.
          const openFile = contextModeRef.current === "plain" ? null : openFileForAgent(useAppStore.getState());
          const resendOf = resendOfRef.current;
          resendOfRef.current = null;
          return {
            ...(resendOf ? { resendOf } : {}),
            chatId: internalChatIdRef.current,
            projectId: activeProjectIdRef.current,
            contextMode: contextModeRef.current,
            currentPath: currentPathRef.current,
            // Read by the server only for a chat it has not got yet.
            ...(chatHomeRef.current ? { home: chatHomeRef.current } : {}),
            ...(openFile ? { openFile } : {}),
          };
        },
        // The server keeps the conversation and reads only the newest message
        // the person wrote. Sending the whole history with every message made a
        // long chat's request hundreds of kilobytes (750 KB for a working day
        // of screenshots and tables), which a slow link took over a minute to
        // upload, and the proxy gave up at sixty seconds.
        prepareSendMessagesRequest: ({ id, messages, trigger, messageId, body }) => ({
          body: { ...body, id, trigger, messageId, messages: lastUserMessage(messages) },
        }),
      }),
    []
  );

  const { messages, sendMessage, status, stop, setMessages, resumeStream } = useChat({
    id: internalChatId,
    transport,
    onError: (error) => {
      console.error("Chat error:", error);
      // A message that could not be handed to the side the chat runs on comes back as a reason, not a failure.
      const refusal = parseHandoverFailure(error);
      setHandoverFailure(refusal);
      handoverFailureRef.current = refusal;
      // The message that was refused stays on the screen, as the last thing said.
      unsentRef.current = refusal ? ([...messagesRef.current].reverse().find((message) => message.role === "user") ?? null) : null;
      if (refusal || stopRequestedRef.current) {
        setChatError(refusal ? refusal.message : formatChatErrorMessage(error, t));
        return;
      }
      // The stream this tab was reading ended, which says nothing about the turn:
      // a phone that dimmed its screen or a network that blinked drops the
      // connection while the agent works on. Ask whether the turn is still
      // running before saying anything - if it is, the panel attaches again and
      // the person never sees an error that was not one.
      brokenStreamRef.current = {
        message: formatChatErrorMessage(error, t),
        chatId: internalChatIdRef.current,
        afterVersion: activeRunsVersionRef.current,
      };
      refreshActiveRunsRef.current();
    },
  });
  stopStreamRef.current = stop;

  const activeRuns = useActiveRuns();
  const activeRunForChat = activeRuns.byChat.get(internalChatId);
  const refreshActiveRuns = activeRuns.refresh;
  refreshActiveRunsRef.current = refreshActiveRuns;
  activeRunsVersionRef.current = activeRuns.version;

  // Whatever starts next - a message, or attaching to the turn again - is its own stream.
  useEffect(() => {
    if (status === "submitted") brokenStreamRef.current = null;
  }, [status]);

  // A stream that broke is settled by the next look at the run list: a turn
  // still running is attached to again (the effect below does that), and only
  // a turn that is over without an answer stored is reported as the failure.
  useEffect(() => {
    const broken = brokenStreamRef.current;
    if (!broken || activeRuns.version <= broken.afterVersion) return;
    brokenStreamRef.current = null;
    if (broken.chatId !== internalChatId) return;
    if (activeRuns.byChat.has(broken.chatId)) return;
    let cancelled = false;
    void fetch(`/api/chat/history?id=${encodeURIComponent(broken.chatId)}`, { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<{ messages?: ChatMessage[] }>) : null))
      .catch(() => null)
      .then((chat) => {
        if (cancelled) return;
        const last = chat?.messages?.[chat.messages.length - 1];
        const answered = last?.role === "assistant" && !last.inProgress && Boolean(last.content?.trim());
        if (!answered) setChatError(broken.message);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRuns.byChat, activeRuns.version, internalChatId]);

  const runtimeStats = useMemo(() => getLatestPiRuntimeStats(messages), [messages]);
  const compactionStatus = useMemo(() => getLatestPiCompactionStatus(messages), [messages]);
  const actionNotice = useMemo(() => getLatestEggentNotice(messages), [messages]);
  const pendingInteraction = useMemo(() => getLatestPendingInteraction(messages), [messages]);
  const displayRuntimeStats = useMemo(() => {
    if (!runtimeStats) return configuredRuntimeStats;
    if (runtimeStats.model || !configuredRuntimeStats?.model) return runtimeStats;
    return {
      ...runtimeStats,
      model: configuredRuntimeStats.model,
      context: runtimeStats.context ?? configuredRuntimeStats.context,
    };
  }, [configuredRuntimeStats, runtimeStats]);

  useEffect(() => {
    let cancelled = false;
    const params = activeProjectId ? `?projectId=${encodeURIComponent(activeProjectId)}` : "";
    fetch(`/api/pi-chat/model${params}`, { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error("Failed to load configured model");
        return response.json() as Promise<unknown>;
      })
      .then((data) => {
        if (!cancelled && isPiRuntimeStats(data)) {
          setConfiguredRuntimeStats(data);
        }
      })
      .catch(() => {
        if (!cancelled) setConfiguredRuntimeStats(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, syncTick]);

  // Don't overwrite messages while a request is in flight (avoids "blink" on new chat)
  const statusRef = useRef(status);
  statusRef.current = status;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const pendingProjectSwitchRef = useRef(false);
  const submissionStartCountRef = useRef<number | null>(null);
  const handledSwitchToolCallsRef = useRef<Set<string>>(new Set());
  const queuedSwitchResultRef = useRef<SwitchProjectResult | null>(null);
  const shouldRefreshProjectsRef = useRef(false);
  const switchInFlightRef = useRef(false);
  const stopRequestedRef = useRef(false);
  /** The last attach this panel asked for; cleared when the open chat changes. */
  const resumeAttemptRef = useRef<string | null>(null);

  // Reset local messages when switching to "new chat" mode.
  useEffect(() => {
    if (activeChatId === null) {
      setMessages([]);
    }
  }, [activeChatId, setMessages]);

  // Another chat's message must not be shown over this one while its own loads.
  useEffect(() => {
    setMailReply(null);
    setEmailLetter(null);
    setBoardCard(false);
  }, [activeChatId]);

  // What the stored chat does not have yet because the message was refused: it
  // goes back at the end of what is shown, until the person does something about it.
  const keepUnsent = useCallback((stored: UIMessage[]): UIMessage[] => {
    const unsent = unsentRef.current;
    if (!unsent || !handoverFailureRef.current) return stored;
    return stored.some((message) => message.id === unsent.id) ? stored : [...stored, unsent];
  }, []);

  // Keep active chat history synced with background updates.
  useEffect(() => {
    if (activeChatId === null) return;
    if (status === "submitted" || status === "streaming") return;
    if (stopSettling) return;

    let cancelled = false;
    fetch(`/api/chat/history?id=${encodeURIComponent(activeChatId)}`)
      .then((r) => {
        if (r.status === 404) {
          return null;
        }
        if (!r.ok) throw new Error("Failed to load chat");
        return r.json() as Promise<{ messages?: ChatMessage[]; contextMode?: ChatContextMode; home?: string; mailReply?: MailReplyInfo; emailLetter?: EmailLetterInfo; boardCard?: boolean }>;
      })
      .then((chat) => {
        if (cancelled) return;
        // Don't overwrite while user is sending or stream is in progress
        if (statusRef.current === "submitted" || statusRef.current === "streaming") {
          return;
        }
        if (stopSettlingRef.current) return;

        setContextMode(chat?.contextMode ?? "full");
        // Only a chat that exists says where it lives: for one that does not yet,
        // the choice made on this screen is all there is.
        if (chat?.messages) setChatHome(parseHome(chat.home) ?? null);
        setMailReply(chat?.mailReply ?? null);
        setEmailLetter(chat?.emailLetter ?? null);
        setBoardCard(chat?.boardCard === true);

        if (!chat?.messages) {
          setMessages(keepUnsent([]));
          historyEndsOnUserRef.current = false;
          historyCheckpointIdRef.current = null;
          setLoadedHistoryChatId(activeChatId);
          return;
        }

        const nextMessages = chatMessagesToUIMessages(chat.messages);
        const shown = keepUnsent(nextMessages);
        if (!areUIMessagesEquivalentById(messagesRef.current, shown)) {
          setMessages(shown);
        }
        // A message a turn ended without reading is not one waiting for an answer.
        const lastShown = nextMessages[nextMessages.length - 1];
        historyEndsOnUserRef.current = lastShown?.role === "user" && steerStateOf(lastShown) !== "undelivered";
        // The turn so far, written down while it works: its first answer is the
        // one the rest of it (the parts after a message said to it) hangs off.
        const lastAnswer = [...chat.messages].reverse().find((message) => message.role === "assistant");
        historyCheckpointIdRef.current = lastAnswer?.inProgress ? lastAnswer.id.split(":seg:")[0] : null;
        setLoadedHistoryChatId(activeChatId);
      })
      .catch(() => {
        // Keep last known messages on transient polling/network errors, but
        // stop waiting: a loading shape that never resolves is worse than the
        // empty screen it replaced. The next sync tick tries again.
        if (!cancelled) setHistoryFailedChatId(activeChatId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChatId, keepUnsent, setMessages, status, stopSettling, syncTick]);

  // Nothing about clicking a chat produces an event, so the run list can be
  // seconds stale exactly when it is being read. Ask on arrival: it decides
  // whether to attach, and it puts the mark on the row. Unconditional on
  // purpose - the answer is a few bytes, and gating it on the status would skip
  // the arrival that matters, the one that interrupted a stream.
  useEffect(() => {
    refreshActiveRuns();
  }, [internalChatId, refreshActiveRuns]);

  // Coming back to a chat that is still working.
  //
  // The stored chat holds the opening message and nothing else until the turn
  // ends, so without this the screen is a question with no answer under it -
  // for as long as the work takes. Attaching to the run replays everything the
  // agent has produced since and then follows it live, which is what the tab
  // that started it has been seeing all along.
  //
  // One attempt per reason to attach, and leaving the chat forgets them all, so
  // arriving is always a fresh reason. It used to be one attempt per run per
  // refresh of the list and nothing else, which meant the second visit to a
  // working chat was silently skipped - the attempt had been spent on the first
  // - until something happened to bump the list. Focusing the window did it,
  // which is why the screen came back to life when the person clicked away and
  // back rather than when they opened the chat.
  useEffect(() => {
    if (status === "submitted" || status === "streaming") return;
    // Only for the conversation the panel has settled on. Mid-switch these two
    // disagree for one render, and attaching then would open a stream for the
    // chat being left.
    if (!internalChatId || activeChatId !== internalChatId) return;
    // Stored messages first, always. The turn in flight is only the tail of the
    // conversation, and attaching before the rest of it has loaded put the
    // answer on screen without the question that asked for it - and then the
    // history load, which refuses to write over a running stream, never got
    // another chance until the turn ended.
    if (loadedHistoryChatId !== internalChatId) return;

    // Two reasons to attach, and the run list is only one of them. A
    // conversation that ends on the person's own message is one somebody was
    // answering, and that is worth acting on without waiting to be told -
    // otherwise a stale list means the turn stays invisible. A turn waiting on a
    // question is the exception: it is stored as it stops to ask, so its chat
    // no longer ends on the person's message and only the run list attaches it.
    const attempt = activeRunForChat
      ? `${internalChatId}:${activeRunForChat.runId}:${activeRuns.version}`
      : historyEndsOnUserRef.current
        ? `${internalChatId}:unanswered`
        : null;
    if (!attempt || resumeAttemptRef.current === attempt) return;
    resumeAttemptRef.current = attempt;
    // Only when the server says the run is alive: a checkpoint left by a run
    // that is gone is the only copy of that turn, and taking it off the screen
    // for an attach that finds nothing would hide the question it ends on.
    const checkpointId = historyCheckpointIdRef.current;
    if (activeRunForChat && checkpointId) {
      historyCheckpointIdRef.current = null;
      // The whole turn so far: every part of its answer, and the messages said to it, which the
      // replay draws again where they were read.
      const runId = activeRunForChat.runId;
      setMessages((current) =>
        current.filter(
          (message) =>
            message.id !== checkpointId &&
            !message.id.startsWith(`${checkpointId}:`) &&
            steerRunOf(message) !== runId
        )
      );
    }
    void resumeStream();
  }, [
    activeChatId,
    activeRunForChat,
    activeRuns.version,
    internalChatId,
    loadedHistoryChatId,
    resumeStream,
    setMessages,
    status,
  ]);

  const refreshProjects = useCallback(async () => {
    try {
      const response = await fetch("/api/projects");
      const data = await response.json();
      if (Array.isArray(data)) {
        setProjects(data);
      }
    } catch {
      // ignore project list refresh failures
    }
  }, [setProjects]);

  const applySwitchResult = useCallback(
    (result: SwitchProjectResult) => {
      if (switchInFlightRef.current) return;
      const nextProjectId = typeof result.projectId === "string" ? result.projectId.trim() : null;

      switchInFlightRef.current = true;
      try {
        if (activeProjectIdRef.current === nextProjectId) {
          setCurrentPath(result.currentPath ?? "");
          return;
        }
        // The agent moved to get the work done; the person did not ask to go
        // anywhere. Keep them in the conversation they are having - the runtime
        // resumes the session by chat id, so it carries into the new project
        // intact, and only the project indicator follows the agent.
        setActiveProjectId(nextProjectId, { keepActiveChat: true });
        setCurrentPath(result.currentPath ?? "");
      } finally {
        switchInFlightRef.current = false;
      }
    },
    [setActiveProjectId, setCurrentPath]
  );

  useEffect(() => {
    if (!pendingProjectSwitchRef.current) return;

    if (status === "submitted") return;

    const startIndex = submissionStartCountRef.current ?? messages.length;
    const recentMessages = messages.slice(startIndex);
    const latestAssistant = [...recentMessages]
      .reverse()
      .find((m) => m.role === "assistant");
    const assistantMessages = recentMessages.filter(
      (m): m is UIMessage => m.role === "assistant"
    );
    const hasToolOutput = assistantMessages.some((m) =>
      assistantMessageHasToolOutput(m)
    );
    const hasVisibleAssistantAnswer = assistantMessages.some((m) =>
      Boolean(extractVisibleAssistantText(m))
    );

    if (latestAssistant) {
      for (let idx = 0; idx < latestAssistant.parts.length; idx++) {
        const part = latestAssistant.parts[idx];
        const switchInfo = extractToolPartInfo(part, "switch_project");
        if (switchInfo) {
          const key = switchInfo.key || `${latestAssistant.id}-${idx}-switch`;
          if (!handledSwitchToolCallsRef.current.has(key)) {
            handledSwitchToolCallsRef.current.add(key);
            const parsedSwitch = tryParseSwitchProjectResult(switchInfo.output);
            if (parsedSwitch) {
              queuedSwitchResultRef.current = parsedSwitch;
              shouldRefreshProjectsRef.current = true;
            }
          }
        }

        const createInfo = extractToolPartInfo(part, "create_project");
        if (createInfo) {
          const key = createInfo.key || `${latestAssistant.id}-${idx}-create`;
          if (!handledSwitchToolCallsRef.current.has(key)) {
            handledSwitchToolCallsRef.current.add(key);
            const parsedCreate = tryParseCreateProjectResult(createInfo.output);
            if (parsedCreate) {
              shouldRefreshProjectsRef.current = true;
            }
          }
        }
      }
    }

    if (status === "ready" || status === "error") {
      const wasStoppedByUser = stopRequestedRef.current;
      // A broken stream is not a turn that ended without an answer: the run list
      // decides that, above, and the stored chat carries whatever the turn said.
      const streamBroke = status === "error" && brokenStreamRef.current !== null;
      if (!wasStoppedByUser && !streamBroke && hasToolOutput && !hasVisibleAssistantAnswer) {
        const alreadyPresent = assistantMessages.some(
          (m) => extractVisibleAssistantText(m) === noFinalResponseFallback
        );
        setChatError(noFinalResponseFallback);
        if (!alreadyPresent) {
          setMessages((prev) => [
            ...prev,
            {
              id: generateClientId(),
              role: "assistant",
              parts: [{ type: "text", text: noFinalResponseFallback }],
            },
          ]);
        }
      }

      const queued = queuedSwitchResultRef.current;
      const shouldRefresh = shouldRefreshProjectsRef.current || Boolean(queued);
      pendingProjectSwitchRef.current = false;
      submissionStartCountRef.current = null;
      handledSwitchToolCallsRef.current.clear();
      queuedSwitchResultRef.current = null;
      shouldRefreshProjectsRef.current = false;
      stopRequestedRef.current = false;

      void (async () => {
        if (shouldRefresh) {
          await refreshProjects();
        }
        if (queued) {
          applySwitchResult(queued);
        }
      })();
    }
  }, [messages, status, applySwitchResult, refreshProjects, setMessages]);

  const isLoading = status === "submitted" || status === "streaming";

  // Between opening a conversation and its messages arriving there is nothing
  // to show, and what used to fill it was the new-chat screen - asking what to
  // start, on top of something already started. It is only a question for a
  // chat that does not exist yet.
  //
  // The address decides, not the store. The store learns which conversation is
  // open one tick after the page does, and on a first load it starts out empty:
  // that put the new-chat screen into the server-rendered html of every
  // conversation opened from a link, before the client had even asked for the
  // messages.
  const addressNamesAChat = pathname !== DASHBOARD_CHAT_ROOT;
  const historySettled =
    activeChatId !== null &&
    (loadedHistoryChatId === activeChatId || historyFailedChatId === activeChatId);
  const awaitingHistory = addressNamesAChat && !historySettled;

  const registerOutgoingChat = useCallback((messageText: string, projectId: string | null | undefined) => {
    if (!activeChatId) {
      prevActiveChatId.current = internalChatId;
      setActiveChatId(internalChatId);
      addChat({
        id: internalChatId,
        title: (() => {
          const said = messageText.replace(/^\/skill:first-shift\s*/, "") || messageText;
          return said.slice(0, 60) + (said.length > 60 ? "..." : "");
        })(),
        projectId: projectId || undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 1,
      });
      // The conversation exists from this message on, so give it its address.
      // Replace rather than push: the empty composer it is replacing is not
      // somewhere to go back to, and Back should reach whatever was open
      // before. Both addresses share one layout, so the turn that is already
      // being sent is not interrupted by the change.
      router.replace(chatPath(internalChatId));
    }
  }, [activeChatId, internalChatId, setActiveChatId, addChat, router]);

  const respondToInteraction = useCallback(async (interaction: PiPendingInteraction, value: string | boolean | null, cancel = false) => {
    try {
      setChatError(null);
      const response = await fetch(
        `/api/pi-runs/${encodeURIComponent(interaction.runId)}/interactions/${encodeURIComponent(interaction.id)}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value, cancel }),
        }
      );
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) {
        throw new Error(payload?.error || t("chat.errors.sendResponse"));
      }
      setInput("");
    } catch (error) {
      setChatError(error instanceof Error ? error.message : t("chat.errors.sendResponse"));
    }
  }, []);

  // Send one message to the agent: the same steps whoever asks, the person's
  // composer or a button that sends the message again. `resendOf` names a
  // message a turn ended without reading, which this one takes the place of.
  const dispatchMessage = useCallback((messageText: string, options: { resendOf?: string } = {}) => {
    setChatError(null);
    if (options.resendOf) {
      const old = options.resendOf;
      resendOfRef.current = old;
      setMessages((current) => current.filter((message) => message.id !== old));
    }
    // A message refused earlier and left on the screen is let go of: this one replaces it.
    const refused = unsentRef.current;
    unsentRef.current = null;
    handoverFailureRef.current = null;
    setHandoverFailure(null);
    if (refused) setMessages((current) => current.filter((message) => message.id !== refused.id));
    stopRequestedRef.current = false;

    pendingProjectSwitchRef.current = true;
    submissionStartCountRef.current = messagesRef.current.length;
    handledSwitchToolCallsRef.current.clear();
    queuedSwitchResultRef.current = null;
    shouldRefreshProjectsRef.current = false;

    registerOutgoingChat(messageText, activeProjectId);

    lastSentRef.current = messageText;
    sendMessage({ text: messageText, metadata: { createdAt: new Date().toISOString() } });
  }, [activeProjectId, registerOutgoingChat, sendMessage, setMessages]);

  // A message for the turn that is working: handed to it, drawn under the answer
  // as waiting until the turn shows where its agent read it. The old way was
  // Stop, which threw the answer in progress away.
  const steerMessage = useCallback(async (messageText: string, options: { files?: string[]; messageId?: string } = {}) => {
    const messageId = options.messageId ?? generateClientId();
    setChatError(null);
    setSteerDrafts((drafts) => [...drafts.filter((draft) => draft.messageId !== messageId), { messageId, text: messageText, state: "sending" }]);
    const settle = (next: SteerDraft["state"] | null) =>
      setSteerDrafts((drafts) =>
        next === null
          ? drafts.filter((draft) => draft.messageId !== messageId)
          : drafts.map((draft) => (draft.messageId === messageId ? { ...draft, state: next } : draft))
      );
    try {
      const response = await fetch(`/api/chat/${encodeURIComponent(internalChatIdRef.current)}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: messageText, messageId, ...(options.files?.length ? { files: options.files } : {}) }),
      });
      const payload = (await response.json().catch(() => null)) as { status?: string } | null;
      if (!response.ok || !payload?.status) throw new Error(`steer ${response.status}`);
      if (payload.status === "steered") {
        settle("queued");
      } else if (payload.status === "not-running") {
        // The turn was ending: the message goes as a turn of its own once it has.
        settle("after-turn");
      } else if (payload.status === "refused") {
        settle(null);
        setInput((current) => current || messageText);
        setChatError(t("chat.steer.command"));
      } else {
        // A stop word: the turn is stopping, and says so itself.
        settle(null);
      }
    } catch {
      settle(null);
      setInput((current) => current || messageText);
      setChatError(t("chat.steer.failed"));
    }
  }, [t]);

  // A message the turn has read is drawn where it was read, not under the answer any more.
  useEffect(() => {
    if (steerDrafts.length === 0) return;
    const read = deliveredSteerIds(messages);
    if (steerDrafts.some((draft) => read.has(draft.messageId))) {
      setSteerDrafts((drafts) => drafts.filter((draft) => !read.has(draft.messageId)));
    }
  }, [messages, steerDrafts]);

  // Defined further down, with what they need: onSubmit only ever calls them later.
  const startFirstShiftRef = useRef<(text: string) => void>(() => {});
  const launchBundledSkillRef = useRef<(skillName: string, brief?: string) => Promise<void>>(async () => {});
  const onSubmit = useCallback((messageOverride?: string, extras: { files?: string[] } = {}) => {
    const typed = messageOverride ?? input;
    if (pendingInteraction) {
      const trimmed = typed.trim();
      if (!trimmed && pendingInteraction.kind !== "confirm") return;
      void respondToInteraction(pendingInteraction, trimmed);
      return;
    }

    // A message that starts with `!` is for the shell, not the agent: it runs
    // here, in the folder the agent works in, and the result stands in the
    // conversation as a card. Only what was typed counts - text handed in by a
    // button ("show to the agent") is a message whatever it starts with - and
    // it works while a turn is running, because it has nothing to do with one.
    const shellInput = messageOverride === undefined ? parseShellInput(typed) : null;
    if (shellInput?.kind === "command") {
      if (!shellInput.command) return;
      useShellRuns.getState().addCard({
        chatId: activeChatId || internalChatId,
        anchorId: messagesRef.current[messagesRef.current.length - 1]?.id ?? null,
        command: shellInput.command,
        projectId: activeProjectId,
        cwd: currentPath,
      });
      setInput("");
      return;
    }
    // `!!hello` is a message that really starts with an exclamation mark.
    const messageText = shellInput?.kind === "literal" ? shellInput.text : typed;

    if (!messageText.trim()) return;
    if (welcomeOpenRef.current && !isLoading && !activeChatId && !activeProjectId) {
      // The answer to the first question, in the person's own words: the agent
      // reads it, whatever it is, and leads the first job from there.
      startFirstShiftRef.current(messageText);
      setInput("");
      return;
    }
    if (isLoading) {
      // The agent is working: the message is added to what it is doing.
      void steerMessage(messageText, { files: extras.files });
      setInput("");
      return;
    }
    dispatchMessage(messageText);
    setInput("");
  }, [
    input,
    pendingInteraction,
    respondToInteraction,
    isLoading,
    activeChatId,
    internalChatId,
    activeProjectId,
    currentPath,
    dispatchMessage,
    steerMessage,
  ]);

  // A file dropped on an empty chat: it goes into the chat's files the way an
  // attachment does, then the message about it is sent as if typed.
  const startFromFile = useCallback(async (file: File, prompt: string) => {
    const stored = await useChatUploads.getState().start(activeChatId || internalChatId, file);
    if (!stored) return;
    onSubmitRef.current(prompt);
  }, [activeChatId, internalChatId]);

  // A live voice call in this chat: its tasks go through the same path a typed
  // message does - a turn of its own, or added to the one working.
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;
  const pendingInteractionRef = useRef(pendingInteraction);
  pendingInteractionRef.current = pendingInteraction;
  // A message from an interactive view goes the way a typed one does: added to the
  // working turn, or a turn of its own. Never as the answer to a question on screen.
  useEffect(() => {
    useMcpApps.getState().setSender(async (text: string) => {
      if (pendingInteractionRef.current) throw new Error(t("mcpApp.message.question"));
      onSubmitRef.current(text);
    });
    return () => useMcpApps.getState().setSender(null);
  }, [t]);

  const voiceBindings = useMemo<VoiceCallBindings>(() => ({
    chatId: activeChatId || internalChatId,
    projectId: activeProjectId,
    projectName: activeProjectId ? projects.find((project) => project.id === activeProjectId)?.name ?? null : null,
    chatHref: chatPath(activeChatId || internalChatId),
    onChatPage: pathname === chatPath(activeChatId || internalChatId),
    recent: () => voiceContextOf(messagesRef.current as unknown as TurnMessage[]),
    delegate: (task: string) => {
      // The same path as typing: an answer to the card on screen, a message for the working turn, or a turn of its own.
      const how = pendingInteractionRef.current ? "answered" : isLoadingRef.current ? "added" : "started";
      onSubmitRef.current(task);
      return how;
    },
    turn: () => describeTurn(messagesRef.current as unknown as TurnMessage[], isLoadingRef.current, pendingInteractionRef.current),
    // A call in a chat nothing was written in yet made the chat: open it, so its card is read.
    onRecorded: (recordedChatId: string) => {
      if (!activeChatIdRef.current) router.replace(chatPath(recordedChatId));
    },
    running: isLoading,
    question: pendingInteraction,
  }), [activeChatId, internalChatId, activeProjectId, projects, pathname, router, isLoading, pendingInteraction]);

  // The turn is over. What it read is in the stored chat now, where it was read,
  // and what it did not is there marked; the history reload shows both. A
  // message that missed the turn by a moment goes now, as a turn of its own.
  useEffect(() => {
    if (isLoading || steerDrafts.length === 0) return;
    const late = steerDrafts.filter((draft) => draft.state === "after-turn");
    if (steerDrafts.some((draft) => draft.state === "sending")) {
      // Still on its way: its answer decides.
      if (late.length === 0) return;
    }
    setSteerDrafts((drafts) => drafts.filter((draft) => draft.state === "sending"));
    if (late.length > 0) dispatchMessage(late.map((draft) => draft.text).join("\n\n"));
  }, [dispatchMessage, isLoading, steerDrafts]);

  // A message a turn ended without reading, sent again: added to the turn that is
  // working now, or as a turn of its own. Either way under the id it is stored
  // under, so the chat keeps one copy.
  const resendSteer = useCallback((view: SteerView) => {
    if (isLoading) {
      setMessages((current) => current.filter((message) => message.id !== view.messageId));
      void steerMessage(view.text, { messageId: view.messageId });
      return;
    }
    dispatchMessage(view.text, { resendOf: view.messageId });
  }, [dispatchMessage, isLoading, setMessages, steerMessage]);

  // What a command card may ask of the conversation around it.
  const shellActions = useMemo<ShellActions>(
    () => ({
      chatId: activeChatId || internalChatId,
      canAsk: !isLoading && !pendingInteraction,
      ask: (text: string) => onSubmit(text),
    }),
    [activeChatId, internalChatId, isLoading, pendingInteraction, onSubmit]
  );

  // A chat the server has already prepared - a skill installed, maybe a project
  // made for it - begins here: follow it into its project and say its first words.
  const startPreparedChat = useCallback(async (projectId: string | null, messageText: string) => {
    stopRequestedRef.current = false;
    submissionStartCountRef.current = messagesRef.current.length;
    handledSwitchToolCallsRef.current.clear();
    queuedSwitchResultRef.current = null;

    // Installing into a project means running there; the orchestrator scope
    // is where the chat already is, so nothing needs to switch.
    if (projectId) {
      await refreshProjects();
      activeProjectIdRef.current = projectId;
      currentPathRef.current = "";
      setActiveProjectId(projectId);
      setCurrentPath("");
      pendingProjectSwitchRef.current = true;
      shouldRefreshProjectsRef.current = true;
    }

    registerOutgoingChat(messageText, projectId);
    lastSentRef.current = messageText;
    sendMessage({ text: messageText, metadata: { createdAt: new Date().toISOString() } });
  }, [refreshProjects, registerOutgoingChat, sendMessage, setActiveProjectId, setCurrentPath]);

  const [welcomeOpen, setWelcomeOpen] = useState(welcome);
  const welcomeOpenRef = useRef(welcomeOpen);
  welcomeOpenRef.current = welcomeOpen;
  useEffect(() => {
    if (readLocal(WELCOME_SKIPPED_KEY)) setWelcomeOpen(false);
  }, []);
  const skipWelcome = useCallback(() => {
    writeLocal(WELCOME_SKIPPED_KEY, "1");
    setWelcomeOpen(false);
    reportWelcomeStep("skipped");
  }, []);
  const startFirstShift = useCallback((text: string) => {
    setWelcomeOpen(false);
    writeLocal(SHOW_BROWSER_KEY, "1");
    // The chat these words start is this workspace's first job.
    reportWelcomeStep("typed", internalChatId);
    void launchBundledSkillRef.current("first-shift", text);
  }, [internalChatId]);
  startFirstShiftRef.current = startFirstShift;

  // No target is sent on purpose: the server gives the skill its home, and the
  // response says which one so the chat can follow it there.
  const launchBundledSkill = useCallback(async (skillName: string, brief?: string) => {
    if (isLoading || launchingSkill) return;
    try {
      setLaunchingSkill(skillName);
      setChatError(null);
      const response = await fetch("/api/skills/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skillName }),
      });
      const payload = await response.json().catch(() => null) as {
        error?: string;
        projectId?: string | null;
        initialMessage?: string;
      } | null;
      if (!response.ok || !payload?.initialMessage) {
        throw new Error(payload?.error || t("chat.errors.launchSkill"));
      }

      const projectId = payload.projectId ?? null;
      // What the person already said about the task goes after the command,
      // where the runtime hands it to the skill as its first instruction.
      const messageText = brief?.trim() ? `${payload.initialMessage} ${brief.trim()}` : payload.initialMessage;
      await startPreparedChat(projectId, messageText);
    } catch (error) {
      setChatError(error instanceof Error ? error.message : t("chat.errors.launchSkill"));
    } finally {
      setLaunchingSkill(null);
    }
  }, [isLoading, launchingSkill, startPreparedChat]);
  launchBundledSkillRef.current = launchBundledSkill;

  // Watching it work is the point of a first job, so the first time the agent
  // opens its browser the panel opens with it - once, on a screen with room for
  // both, and without being remembered as the person's own choice.
  useEffect(() => {
    if (!readLocal(SHOW_BROWSER_KEY)) return;
    const last = messages[messages.length - 1];
    if (last?.role !== "assistant" || !agentOpenedBrowser(last.parts)) return;
    writeLocal(SHOW_BROWSER_KEY, null);
    if (window.matchMedia("(min-width: 1024px)").matches) useBrowserPanel.setState({ open: true });
  }, [messages]);

  // A first task chosen at signup (lib/first-task.ts) starts once, the way its
  // quick-start card would, with what the person wrote as the first thing said
  // to the skill. Only on the new-chat screen: anywhere else it would take over
  // a conversation the person deliberately opened.
  const firstTaskCheckedRef = useRef(false);
  useEffect(() => {
    if (firstTaskCheckedRef.current) return;
    if (activeChatId !== null || activeProjectId) return;
    firstTaskCheckedRef.current = true;
    // An employee the signup left waiting comes first: the person chose it
    // and gave it what it asked for before they ever saw this screen.
    if (onboardingPending) {
      void (async () => {
        try {
          setLaunchingSkill("onboarding");
          const response = await fetch("/api/employees/onboarding", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          const payload = await response.json().catch(() => null) as { chatId?: string } | null;
          // The first job is already running on the server: open its chat with
          // a fresh page, which attaches to the turn in flight.
          if (response.ok && payload?.chatId) window.location.assign(`/dashboard/${encodeURIComponent(payload.chatId)}`);
          else setLaunchingSkill(null);
        } catch {
          setLaunchingSkill(null);
        }
      })();
      return;
    }
    const task = takeFirstTask();
    if (task) void launchBundledSkill(task.skill, task.brief);
  }, [activeChatId, activeProjectId, launchBundledSkill, onboardingPending]);

  // A card is an offer to start something, so it starts it. Asking which
  // project to install into put a decision in front of people who had nothing
  // to base it on yet, one screen before they had seen the skill work at all;
  // the server now picks the home - a new project for a piece of work, the
  // orchestrator for the skills that describe the workspace itself.
  const requestSkillLaunch = useCallback((skillName: string) => {
    if (isLoading || launchingSkill) return;
    setChatError(null);
    void launchBundledSkill(skillName);
  }, [isLoading, launchingSkill, launchBundledSkill]);

  const handleStop = useCallback(() => {
    const snapshot = messagesRef.current;
    stopRequestedRef.current = true;
    setStopSettling(true);
    stopSettlingRef.current = true;
    stop();
    // Dropping the connection is no longer what stops a turn - that is the whole
    // point of the run outliving the tab - so the intent has to be sent. It
    // reaches the run wherever it was started from, including Telegram, and it
    // answers once the half-written turn has been stored.
    void fetch(`/api/chat/${encodeURIComponent(internalChatIdRef.current)}/stop`, {
      method: "POST",
    })
      .catch(() => {
        // Nothing useful to say here: the turn either stopped or is about to
        // finish on its own, and the history sync shows whichever happened.
      })
      .finally(() => {
        // Clearing this is what asks for the reload, and by now the stored copy
        // is the one that answers it.
        stopSettlingRef.current = false;
        setStopSettling(false);
      });
    // The AI SDK clears the in-flight assistant message on client abort. Put the
    // last streamed snapshot back immediately; the server persists the same
    // partial turn and the normal history sync will reconcile it afterwards.
    queueMicrotask(() => setMessages(snapshot));
    setTimeout(() => setMessages(snapshot), 0);
  }, [setMessages, stop]);

  // Choosing where the chat runs. For a chat that is stored this is a write the
  // server may refuse (the computer is gone, the chat is working); for one that
  // is not stored yet it is only what the first message will carry.
  const selectHome = useCallback(async (target: ChatHome): Promise<boolean> => {
    setChatError(null);
    setHandoverFailure(null);
    handoverFailureRef.current = null;
    if (activeChatId === null) {
      chatHomeRef.current = target;
      setChatHome(target);
      return true;
    }
    try {
      const response = await fetch("/api/chat/home", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: internalChatIdRef.current, home: target }),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setChatError(t("chat.runPlace.switchFailed", { reason: payload?.error || response.statusText }));
        void remote.refresh();
        return false;
      }
      // Set at once, not on the next render: a message re-sent straight after reads it from here.
      chatHomeRef.current = target;
      setChatHome(target);
      return true;
    } catch (error) {
      setChatError(t("chat.runPlace.switchFailed", { reason: error instanceof Error ? error.message : String(error) }));
      return false;
    }
  }, [activeChatId, remote, t]);

  // The message that was refused is sent again - not the last one the chat
  // shows, which is the one before it: this side never wrote the refused one down.
  const sendRefusedMessageAgain = useCallback(() => {
    const text = lastSentRef.current;
    if (!text) return;
    dispatchMessage(text);
  }, [dispatchMessage]);

  const retryHandedOverMessage = useCallback(() => {
    sendRefusedMessageAgain();
  }, [sendRefusedMessageAgain]);

  const runHereInstead = useCallback(async () => {
    const here = remote.status?.node;
    if (!here) return;
    // Choosing a place clears the refusal along with its message; keep the text for the send that follows.
    const text = lastSentRef.current;
    if (await selectHome(here) && text) dispatchMessage(text);
  }, [dispatchMessage, remote.status?.node, selectHome]);

  // The program this project runs on could not finish: put the project back on
  // a model and say the same words to it. Offered under the newest answer only.
  const [engineFallbackBusy, setEngineFallbackBusy] = useState(false);
  const continueWithModel = useCallback(async () => {
    if (engineFallbackBusy) return;
    const lastUser = [...messagesRef.current].reverse().find((message) => message.role === "user");
    const text = lastUser
      ? lastUser.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim()
      : "";
    setEngineFallbackBusy(true);
    const saved = await saveEngineChoice(activeProjectId ?? null, { engine: null });
    setEngineFallbackBusy(false);
    if (saved.ok && text) dispatchMessage(text);
  }, [activeProjectId, dispatchMessage, engineFallbackBusy]);
  // Named from what the project is configured to run on, not from a turn's own stats: the note must be
  // there before anything is sent, and the stats of a turn name the stand-in model the program is behind.
  const engineLabel = configuredRuntimeStats?.engine ? configuredRuntimeStats.model?.provider ?? null : null;
  const engineFallback = useMemo<EngineFallback>(() => ({
    // Offered only while the project is still on the program: once it is back on a model there is nothing to carry on from.
    lastAssistantId: engineLabel ? [...messages].reverse().find((message) => message.role === "assistant")?.id ?? null : null,
    busy: engineFallbackBusy,
    run: () => void continueWithModel(),
  }), [continueWithModel, engineFallbackBusy, engineLabel, messages]);

  const errorActions = useMemo(() => {
    if (!handoverFailure) return undefined;
    const actions: Array<{ label: string; onClick: () => void }> = [];
    if (canRunHereInstead(handoverFailure) && remote.status?.enabled) {
      actions.push({ label: t("chat.runPlace.runHere"), onClick: () => void runHereInstead() });
    }
    actions.push({ label: t("chat.runPlace.tryAgain"), onClick: retryHandedOverMessage });
    return actions;
  }, [handoverFailure, remote.status?.enabled, retryHandedOverMessage, runHereInstead, t]);

  // Under the answer being written: what the turn has to read yet, as it last
  // said, and what this screen sent that it has not said anything about yet.
  const steerQueue = useMemo<SteerView[]>(() => {
    if (!isLoading && steerDrafts.length === 0) return [];
    const read = deliveredSteerIds(messages);
    const views: SteerView[] = [];
    const seen = new Set<string>();
    for (const item of isLoading ? getLatestSteerQueue(messages) : []) {
      if (read.has(item.messageId) || seen.has(item.messageId)) continue;
      seen.add(item.messageId);
      views.push({ messageId: item.messageId, text: item.text, state: "queued" });
    }
    for (const draft of steerDrafts) {
      if (read.has(draft.messageId) || seen.has(draft.messageId)) continue;
      seen.add(draft.messageId);
      views.push({ messageId: draft.messageId, text: draft.text, state: draft.state });
    }
    return views;
  }, [isLoading, messages, steerDrafts]);

  const showQuickSkills = !activeProjectId && activeChatId === null && messages.length === 0 ? quickSkills : [];

  // Focus mode (lib/focus-mode.ts): the sidebar and header step aside; the
  // composer stays. Leaving the chat screen takes the mark off the page.
  const focus = useFocusMode();
  useEffect(() => {
    document.documentElement.toggleAttribute("data-eggent-focus", focus);
  }, [focus]);
  useEffect(() => () => document.documentElement.removeAttribute("data-eggent-focus"), []);

  return (
    <ShellActionsProvider value={shellActions}>
    <EngineFallbackProvider value={engineFallback}>
    <MailReplyProvider value={activeChatId && mailReply ? mailReply : null}>
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {activeChatId && mailReply ? <MailReplyBanner info={mailReply} /> : null}
      {activeChatId && emailLetter ? <EmailLetterBanner info={emailLetter} /> : null}
      {activeChatId && boardCard ? <CardChatBanner chatId={activeChatId} /> : null}
      <ChatMessages
        messages={messages}
        isLoading={isLoading}
        errorMessage={chatError}
        errorActions={errorActions}
        compactionStatus={compactionStatus}
        actionNotice={actionNotice}
        pendingInteraction={pendingInteraction}
        onRespondToInteraction={(value, cancel) => pendingInteraction ? respondToInteraction(pendingInteraction, value, cancel) : undefined}
        quickSkills={showQuickSkills}
        hiredEmployees={hiredEmployees}
        welcome={welcomeOpen && !activeProjectId && activeChatId === null ? {
          appsOffered,
          onAsk: startFirstShift,
          onSkip: skipWelcome,
          onStep: (event) => {
            if (event.startsWith("button:")) writeLocal(SHOW_BROWSER_KEY, "1");
            reportWelcomeStep(event);
          },
        } : undefined}
        fileStart={activeProjectId ? undefined : { onFile: startFromFile, disabled: isLoading }}
        onLaunchSkill={requestSkillLaunch}
        launchingSkill={launchingSkill}
        awaitingHistory={awaitingHistory}
        steerQueue={steerQueue}
        onResendSteer={resendSteer}
      />
      {focus ? (
        // The header with its own toggle is hidden in focus: the way back sits
        // where that toggle was, in the top right corner.
        <Button
          variant="outline"
          size="icon"
          className="fixed right-3 top-3 z-40 size-8 bg-background/90 backdrop-blur"
          onClick={() => setFocusMode(false)}
          aria-label={t("chat.focus.leave")}
          title={t("chat.focus.leave")}
        >
          <Minimize2 className="size-4" />
        </Button>
      ) : null}
      <ChatInput
        input={input}
        setInput={setInput}
        onSubmit={onSubmit}
        onStop={handleStop}
        isLoading={isLoading}
        pendingInteraction={pendingInteraction}
        chatId={activeChatId || internalChatId}
        projectId={activeProjectId}
        currentPath={currentPath}
        focusSignal={inputFocusSignal}
        runtimeStats={displayRuntimeStats}
        engineLabel={engineLabel}
        contextMode={contextMode}
        onContextModeChange={setContextMode}
        // The first message fixes it. The prompt prefix is cached per shape,
        // and a history of calls to tools that are no longer offered is not
        // worth what it costs at the provider.
        contextModeLocked={messages.length > 0 || isLoading}
        voice={voiceBindings}
        runPlace={{
          status: remote.status,
          home: chatHome,
          busy: isLoading,
          onSelect: (home) => void selectHome(home),
          onOpen: () => void remote.refresh(),
        }}
      />
    </div>
    </MailReplyProvider>
    </EngineFallbackProvider>
    </ShellActionsProvider>
  );
}
