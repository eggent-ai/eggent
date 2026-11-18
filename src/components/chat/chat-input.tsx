"use client";

import { useRef, useCallback, useState, useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatUploads } from "@/store/chat-uploads";
import { CornerDownLeft, Square, Plus, X, RotateCcw, FileIcon, FileText, ImageIcon, Sparkles, Check, Gauge, SquareTerminal, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ModelPicker } from "@/components/chat/model-picker";
import { DictationButton, DictationStatus, useDictation } from "@/components/chat/dictation";
import { VoiceCallControl, type VoiceCallBindings } from "@/components/chat/voice-call";
import { useI18n } from "@/i18n/provider";
import { formatUploadSize, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/files/upload-limits";
import type { MessageKey } from "@/i18n/messages";
import type { ChatContextMode, ChatFile } from "@/lib/types";
import type { PiRuntimeStats } from "@/lib/pi/types";
import type { PiPendingInteraction } from "@/lib/pi/interaction-types";
import { parseShellInput } from "@/lib/terminal/format";
import { mentionHandleFor, resolveProjectMention, suggestProjects, type MentionableProject } from "@/lib/pi/project-mention";
import { firstSecret, type SecretKind } from "@/lib/secrets/shapes";
import { SPOKEN_CREDENTIAL } from "@/lib/secrets/spoken";
import { SecretNotice } from "@/components/chat/secret-notice";
import { RunPlaceControl, type RunPlaceProps } from "@/components/chat/run-place";
import { choiceFor } from "@/lib/remote/client";
import { useAppStore } from "@/store/app-store";

function formatTokenCount(value?: number | null) {
  if (value === undefined || value === null) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatContextUsage(stats?: PiRuntimeStats | null) {
  const context = stats?.context;
  if (!context) return "ctx —";
  const tokens = context.tokens === null ? "—" : formatTokenCount(context.tokens);
  const window = formatTokenCount(context.contextWindow);
  const percent = context.percent === null ? "—" : `${Math.round(context.percent)}%`;
  return `ctx ${tokens}/${window} (${percent})`;
}

function extensionForMimeType(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/png") return "png";
  return "png";
}

function buildClipboardImageName(mimeType: string, index: number): string {
  const timestamp = new Date()
    .toISOString()
    .replaceAll(/[:.]/g, "-")
    .replace("T", "_")
    .replace("Z", "");
  const ext = extensionForMimeType(mimeType);
  return `clipboard-image-${timestamp}-${index + 1}.${ext}`;
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

function chatFileKey(file: Pick<ChatFile, "name" | "type" | "size">): string {
  return `${file.name}:${file.type}:${file.size}`;
}

function mergeUniqueChatFiles(current: ChatFile[], incoming: ChatFile[]): ChatFile[] {
  const seen = new Set(current.map(chatFileKey));
  const next = [...current];
  for (const file of incoming) {
    const key = chatFileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(file);
  }
  return next;
}

interface SlashCommand {
  name: string;
  title?: string;
  description?: string;
  argumentHint?: string;
  source: "skill" | "prompt" | string;
  location?: string;
  path?: string;
}

/**
 * The keys are written out rather than built from the mode, because the
 * translator's key type is a union of literals and a template would not compile.
 */
const CONTEXT_MODE_COPY: Record<ChatContextMode, { label: MessageKey; description: MessageKey }> = {
  full: { label: "chat.contextMode.fullLabel", description: "chat.contextMode.fullDescription" },
  plain: { label: "chat.contextMode.plainLabel", description: "chat.contextMode.plainDescription" },
  files: { label: "chat.contextMode.filesLabel", description: "chat.contextMode.filesDescription" },
};

const CONTEXT_MODE_ORDER: ChatContextMode[] = ["full", "plain", "files"];

/**
 * How much of the workspace this chat carries, in the line that already reports
 * the model and the token counts.
 *
 * Deliberately the quietest control on the screen: most chats want the full
 * workspace and never touch it. It is a menu only while the chat is empty -
 * after the first message the mode is the chat's for good - and it disappears
 * entirely from a full chat that can no longer be changed, so the line gains
 * nothing where there is nothing to say.
 */
function ContextModeControl({
  mode,
  locked,
  onChange,
}: {
  mode: ChatContextMode;
  locked: boolean;
  onChange?: (mode: ChatContextMode) => void;
}) {
  const { t } = useI18n();

  if (locked && mode === "full") return null;

  const label = t(CONTEXT_MODE_COPY[mode].label);

  if (locked) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="flex min-w-0 max-w-full cursor-default items-center gap-1">
            <Gauge className="size-3 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{label}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-72 text-xs leading-relaxed">
          {t(CONTEXT_MODE_COPY[mode].description)} {t("chat.contextMode.locked")}
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("chat.contextMode.trigger")}
              className="flex min-w-0 max-w-full items-center gap-1 rounded-sm underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <Gauge className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{label}</span>
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-80 text-xs leading-relaxed">
          {t("chat.contextMode.hint")}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" side="top" className="max-w-80">
        {CONTEXT_MODE_ORDER.map((option) => (
          <DropdownMenuItem
            key={option}
            onSelect={() => onChange?.(option)}
            className="flex-col items-start gap-0.5 py-2"
          >
            <span className="flex w-full items-center gap-2 font-medium">
              {t(CONTEXT_MODE_COPY[option].label)}
              {option === mode && <Check className="size-3.5" aria-hidden />}
            </span>
            <span className="text-xs leading-snug text-muted-foreground">
              {t(CONTEXT_MODE_COPY[option].description)}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface ChatInputProps {
  input: string;
  setInput: (input: string) => void;
  /** `files`: the chat's files sent while a turn works, named to it with the message (lib/pi/steer.ts). */
  onSubmit: (messageOverride?: string, extras?: { files?: string[] }) => void;
  onStop?: () => void;
  isLoading: boolean;
  pendingInteraction?: PiPendingInteraction | null;
  disabled?: boolean;
  chatId?: string;
  projectId?: string | null;
  currentPath?: string;
  onFilesUploaded?: (files: ChatFile[]) => void;
  focusSignal?: number;
  runtimeStats?: PiRuntimeStats | null;
  /** The program of this computer the chat runs on, when it runs on one: it replaces the line about tokens. */
  engineLabel?: string | null;
  contextMode?: ChatContextMode;
  onContextModeChange?: (mode: ChatContextMode) => void;
  contextModeLocked?: boolean;
  /** Where the chat runs, when this install can run it on the other side of a pair. */
  runPlace?: RunPlaceProps;
  /**
   * A guest is writing (a public link, a project of the company): the composer
   * asks and takes voice, and has nothing of the workspace's - no model, no
   * modes, no commands, no shell, no projects to name, no files. `note` stands
   * where the workspace's footer would.
   */
  guest?: { note?: string };
  /** A live voice call with the agent in this chat, where the deployment offers one. */
  voice?: VoiceCallBindings;
}

export function ChatInput({
  input,
  setInput,
  onSubmit,
  onStop,
  isLoading,
  pendingInteraction,
  disabled,
  chatId,
  projectId,
  currentPath,
  onFilesUploaded,
  focusSignal,
  runtimeStats,
  engineLabel,
  contextMode = "full",
  onContextModeChange,
  contextModeLocked = false,
  runPlace,
  guest,
  voice,
}: ChatInputProps) {
  const isGuest = Boolean(guest);
  const { t } = useI18n();
  // A chat that runs on the other side of the pair answers with the model chosen there:
  // this side's model, its context window and its tokens say nothing about it.
  const elsewhere = (() => {
    const status = runPlace?.status;
    if (!status?.enabled || !status.node) return null;
    const choice = choiceFor(status, runPlace?.home);
    if (!choice || choice.here) return null;
    return choice.label === "cloud"
      ? { text: t("chat.runPlace.modelInCloud"), hint: t("chat.runPlace.modelInCloudHint") }
      : {
          text: t("chat.runPlace.modelOnDevice", { place: choice.name || t("chat.runPlace.yourComputer") }),
          hint: t("chat.runPlace.modelOnDeviceHint", { place: choice.name || t("chat.runPlace.yourComputer") }),
        };
  })();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashCommandItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const latestInputRef = useRef(input);
  const [isDragging, setIsDragging] = useState(false);
  // Files still on their way here. They live in a store of their own, so
  // opening another chat neither stops them nor shows them under the wrong one.
  const uploadsHere = useChatUploads(useShallow((state) => (chatId ? state.uploads.filter((u) => u.chatId === chatId) : [])));
  const startUpload = useChatUploads((state) => state.start);
  const cancelUpload = useChatUploads((state) => state.cancel);
  const retryUpload = useChatUploads((state) => state.retry);
  const dismissUpload = useChatUploads((state) => state.dismiss);
  const [uploadedFiles, setUploadedFiles] = useState<ChatFile[]>([]);
  // Files attached while a question card is open: they are the answer, or part of it,
  // so a card can be sent with nothing typed once one has arrived.
  const [cardFileNames, setCardFileNames] = useState<string[]>([]);
  // Files sent while a turn works: the turn heard of the chat's files when it began,
  // so the message that goes with them names them (see lib/pi/steer.ts).
  const [turnFileNames, setTurnFileNames] = useState<string[]>([]);
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  // A turn that ended took nothing of them: the next turn hears of every file of the chat anyway.
  useEffect(() => {
    if (!isLoading) setTurnFileNames([]);
  }, [isLoading]);
  const pendingInteractionRef = useRef(pendingInteraction);
  pendingInteractionRef.current = pendingInteraction;
  const pendingInteractionId = pendingInteraction?.id;
  useEffect(() => {
    setCardFileNames([]);
  }, [pendingInteractionId]);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const mentionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
  const [mentionMenuDismissed, setMentionMenuDismissed] = useState(false);
  const allProjects = useAppStore((state) => state.projects);
  // The file open beside the chat goes with the message (see openFileForAgent); said here, so it is not a surprise.
  const filesPanelOpen = useAppStore((state) => state.filesPanelOpen);
  const filePreview = useAppStore((state) => state.filePreview);
  const filePreviewShared = useAppStore((state) => state.filePreviewShared);
  const filePreviewSelection = useAppStore((state) => state.filePreviewSelection);
  const setFilePreviewShared = useAppStore((state) => state.setFilePreviewShared);
  const sharedFileLine = useMemo(() => {
    if (isGuest || contextMode === "plain" || pendingInteraction || !filesPanelOpen || !filePreview || !filePreviewShared) return null;
    const name = filePreview.path.split("/").pop() || filePreview.path;
    if (!filePreviewSelection) return t("chat.openFile.sees", { name });
    return filePreviewSelection.startLine === filePreviewSelection.endLine
      ? t("chat.openFile.seesLine", { name, line: filePreviewSelection.startLine })
      : t("chat.openFile.seesLines", { name, from: filePreviewSelection.startLine, to: filePreviewSelection.endLine });
  }, [isGuest, contextMode, pendingInteraction, filesPanelOpen, filePreview, filePreviewShared, filePreviewSelection, t]);
  // What looks like a credential in the message about to be sent.
  const [secretWarning, setSecretWarning] = useState<{ kind: SecretKind; text: string } | null>(null);

  // Load chat files when chatId changes
  useEffect(() => {
    if (!chatId || isGuest) {
      setUploadedFiles([]);
      return;
    }

    let cancelled = false;

    fetch(`/api/chat/files?chatId=${encodeURIComponent(chatId)}`)
      .then((res) => {
        if (!res.ok) throw new Error("Failed to load files");
        return res.json();
      })
      .then((data: { files?: ChatFile[] }) => {
        if (cancelled) return;
        const files = data.files || [];
        setUploadedFiles(mergeUniqueChatFiles([], files));
      })
      .catch(() => {
        if (!cancelled) {
          setUploadedFiles([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [chatId, isGuest]);

  useEffect(() => {
    if (isGuest) return;
    let cancelled = false;
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (currentPath) params.set("currentPath", currentPath);
    setSlashCommandsLoading(true);
    fetch(`/api/pi-commands?${params.toString()}`, { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error("Failed to load commands");
        return res.json() as Promise<{ commands?: SlashCommand[] }>;
      })
      .then((data) => {
        if (!cancelled) setSlashCommands(Array.isArray(data.commands) ? data.commands : []);
      })
      .catch(() => {
        if (!cancelled) setSlashCommands([]);
      })
      .finally(() => {
        if (!cancelled) setSlashCommandsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isGuest, projectId, currentPath]);

  useEffect(() => {
    latestInputRef.current = input;
  }, [input]);

  const slashQuery = useMemo(() => {
    if (isGuest || !input.startsWith("/")) return null;
    if (input.includes("\n")) return null;
    const afterSlash = input.slice(1);
    if (/\s/.test(afterSlash)) return null;
    return afterSlash.toLowerCase();
  }, [input, isGuest]);

  const filteredSlashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const query = slashQuery;
    return slashCommands
      .filter((command) => {
        const haystack = [
          command.name,
          command.title,
          command.description,
          command.source,
        ].filter(Boolean).join(" ").toLowerCase();
        return !query || command.name.toLowerCase().startsWith(query) || haystack.includes(query);
      })
      .slice(0, 8);
  }, [slashCommands, slashQuery]);

  const showSlashMenu = !slashMenuDismissed && slashQuery !== null && (filteredSlashCommands.length > 0 || slashCommandsLoading);

  useEffect(() => {
    setSlashMenuDismissed(false);
    setSelectedCommandIndex(0);
  }, [slashQuery, filteredSlashCommands.length]);

  useEffect(() => {
    slashCommandItemRefs.current.length = filteredSlashCommands.length;
  }, [filteredSlashCommands.length]);

  useEffect(() => {
    if (!showSlashMenu) return;
    const selectedItem = slashCommandItemRefs.current[selectedCommandIndex];
    selectedItem?.scrollIntoView({ block: "nearest" });
  }, [showSlashMenu, selectedCommandIndex]);

  useEffect(() => {
    if (!showSlashMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (slashMenuRef.current?.contains(target)) return;
      setSlashMenuDismissed(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [showSlashMenu]);

  const applySlashCommand = useCallback((command: SlashCommand) => {
    const commandText = `/${command.name} `;
    setInput(commandText);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(commandText.length, commandText.length);
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
    });
  }, [setInput]);

  // `@` at the start offers the workspace's other projects: writing a project's
  // name hands it the task. A light chat has no tools to do that with, and a
  // question on screen is waiting for its own answer.
  const mentionable = useMemo<MentionableProject[]>(
    () => allProjects.map((project) => ({ id: project.id, name: project.name, description: project.description })),
    [allProjects]
  );
  const mentionQuery = useMemo(() => {
    if (isGuest || contextMode !== "full" || pendingInteraction) return null;
    const match = /^@([^\s]*)$/.exec(input);
    return match ? match[1] : null;
  }, [input, isGuest, contextMode, pendingInteraction]);
  const mentionOptions = useMemo(
    () => (mentionQuery === null ? [] : suggestProjects(mentionQuery, mentionable.filter((project) => project.id !== projectId))),
    [mentionQuery, mentionable, projectId]
  );
  const showMentionMenu = !mentionMenuDismissed && mentionQuery !== null && mentionOptions.length > 0;
  // Said above the field once the message reads as a task for a project, so
  // the person sees how it was understood before sending it.
  const mentionTarget = useMemo(() => {
    if (isGuest || contextMode !== "full" || pendingInteraction || !input.startsWith("@")) return null;
    const resolution = resolveProjectMention(input, mentionable, projectId);
    return resolution.kind === "project" ? resolution.project : null;
  }, [input, isGuest, contextMode, pendingInteraction, mentionable, projectId]);

  useEffect(() => {
    setMentionMenuDismissed(false);
    setSelectedMentionIndex(0);
  }, [mentionQuery, mentionOptions.length]);

  useEffect(() => {
    mentionItemRefs.current.length = mentionOptions.length;
  }, [mentionOptions.length]);

  useEffect(() => {
    if (!showMentionMenu) return;
    mentionItemRefs.current[selectedMentionIndex]?.scrollIntoView({ block: "nearest" });
  }, [showMentionMenu, selectedMentionIndex]);

  useEffect(() => {
    if (!showMentionMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (mentionMenuRef.current?.contains(target)) return;
      setMentionMenuDismissed(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [showMentionMenu]);

  const applyMention = useCallback((project: MentionableProject) => {
    const text = `@${mentionHandleFor(project, mentionable)} `;
    setInput(text);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(text.length, text.length);
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
    });
  }, [mentionable, setInput]);

  // `!command` runs in the shell and has nothing to do with the agent's turn,
  // so it may be sent while one is going.
  const shellMode = !isGuest && !pendingInteraction && parseShellInput(input)?.kind === "command";
  // A message sent while a file is still on its way goes without it: the agent
  // answered the words and never saw the picture they were about.
  const waitingForUpload = uploadsHere.some((u) => u.status === "uploading") && !shellMode;
  // While a turn works a message is added to it, and a file alone has to be one
  // sent during the turn: every earlier file of the chat the turn knows already.
  // A guest cannot say something to a turn at work: their next message waits for the answer.
  const canSubmit = !waitingForUpload && (pendingInteraction
    ? Boolean(input.trim()) || pendingInteraction.kind === "confirm" || cardFileNames.length > 0
    : isGuest
      ? !isLoading && Boolean(input.trim())
      : Boolean(input.trim()) || (isLoading ? turnFileNames.length > 0 : uploadedFiles.length > 0));
  // Empty composers show only voice input. Attachments and tool confirmations
  // retain the same submit path even when there are no typed words.
  const showSubmit = canSubmit || Boolean(input.trim());
  const sendTyped = useCallback((messageOverride?: string) => {
    const files = isLoading && turnFileNames.length > 0 ? turnFileNames : undefined;
    if (files) setTurnFileNames([]);
    onSubmit(messageOverride, files ? { files } : {});
  }, [isLoading, onSubmit, turnFileNames]);
  const submitCurrentMessage = useCallback(() => {
    if (!canSubmit) return;
    if (pendingInteraction) {
      onSubmit(input.trim() || cardFileNames.length === 0 ? undefined : t("chat.card.attachedOnly"));
      return;
    }
    // A credential is stored in the chat's history, so the person is asked once.
    // A command for the shell is theirs to write, and the answer to a question
    // card is meant for whoever asked.
    if (!shellMode) {
      const secret = firstSecret(input, { spoken: SPOKEN_CREDENTIAL });
      if (secret) {
        setSecretWarning({ kind: secret.kind, text: input });
        return;
      }
    }
    sendTyped(input.trim() ? undefined : t("chat.attachmentOnlyPrompt"));
  }, [canSubmit, cardFileNames.length, input, onSubmit, pendingInteraction, sendTyped, shellMode, t]);

  // Editing the message ends the warning about it.
  useEffect(() => {
    if (secretWarning && input !== secretWarning.text) setSecretWarning(null);
  }, [input, secretWarning]);

  const sendDespiteSecret = useCallback(() => {
    if (waitingForUpload) return;
    setSecretWarning(null);
    sendTyped(input.trim() ? undefined : t("chat.attachmentOnlyPrompt"));
  }, [input, sendTyped, t, waitingForUpload]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (showMentionMenu) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSelectedMentionIndex((index) => (index + 1) % mentionOptions.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSelectedMentionIndex((index) => (index - 1 + mentionOptions.length) % mentionOptions.length);
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
          e.preventDefault();
          applyMention(mentionOptions[selectedMentionIndex] || mentionOptions[0]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setMentionMenuDismissed(true);
          return;
        }
      }

      if (showSlashMenu && filteredSlashCommands.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSelectedCommandIndex((index) => (index + 1) % filteredSlashCommands.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSelectedCommandIndex((index) => (index - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
          e.preventDefault();
          applySlashCommand(filteredSlashCommands[selectedCommandIndex] || filteredSlashCommands[0]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setInput("");
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitCurrentMessage();
      }
    },
    [
      showMentionMenu,
      mentionOptions,
      selectedMentionIndex,
      applyMention,
      showSlashMenu,
      filteredSlashCommands,
      selectedCommandIndex,
      applySlashCommand,
      setInput,
      submitCurrentMessage,
    ]
  );

  const handleInput = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setInput(e.target.value);
      // Auto-resize
      const textarea = e.target;
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
    },
    [setInput]
  );

  const uploadFile = useCallback(
    async (file: File) => {
      if (!chatId) return;
      if (file.size > MAX_UPLOAD_BYTES) {
        // Said here rather than after a round trip: the request would be cut
        // short on the way in and fail as a malformed body.
        window.alert(`${file.name}: ${t("api.error.uploadTooLarge", { size: formatUploadSize(file.size), limit: MAX_UPLOAD_LABEL })}`);
        return;
      }

      await startUpload(chatId, file);
    },
    [chatId, startUpload, t]
  );

  // A finished upload is taken by its own chat whenever that chat is on screen.
  useEffect(() => {
    for (const upload of uploadsHere) {
      if (upload.status !== "done" || !upload.file) continue;
      const uploadedFile = upload.file;
      dismissUpload(upload.id);
      setUploadedFiles((prev) => mergeUniqueChatFiles(prev, [uploadedFile]));
      if (pendingInteractionRef.current) setCardFileNames((prev) => [...prev, uploadedFile.name]);
      else if (isLoadingRef.current) setTurnFileNames((prev) => (prev.includes(uploadedFile.name) ? prev : [...prev, uploadedFile.name]));
      onFilesUploaded?.([uploadedFile]);
    }
  }, [uploadsHere, dismissUpload, onFilesUploaded]);

  const handleFileSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;

      for (const file of Array.from(files)) {
        await uploadFile(file);
      }

      // Reset input
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [uploadFile]
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // A question card may be asking for exactly this picture, and a turn at work may want it too.
      if (disabled || !chatId || isGuest) return;

      const clipboardFiles = Array.from(e.clipboardData.files).filter(isImageFile);
      const itemFiles = Array.from(e.clipboardData.items)
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((file): file is File => Boolean(file));

      const seen = new Set<string>();
      const images = [...clipboardFiles, ...itemFiles].filter((file) => {
        const key = `${file.type}:${file.size}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      if (images.length === 0) return;
      e.preventDefault();

      for (let index = 0; index < images.length; index += 1) {
        const image = images[index];
        const name = image.name && image.name !== "image.png"
          ? image.name
          : buildClipboardImageName(image.type, index);
        const upload = new File([image], name, {
          type: image.type || "image/png",
          lastModified: Date.now(),
        });
        await uploadFile(upload);
      }
    },
    [chatId, disabled, isGuest, uploadFile]
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isGuest) setIsDragging(true);
  }, [isGuest]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);

      const files = e.dataTransfer.files;
      if (isGuest || !files || files.length === 0) return;

      for (const file of Array.from(files)) {
        await uploadFile(file);
      }
    },
    [isGuest, uploadFile]
  );

  const appendTranscriptToInput = useCallback((transcript: string) => {
    const current = latestInputRef.current.trim();
    const next = current ? `${current}\n\n${transcript}` : transcript;
    setInput(next);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
    });
  }, [setInput]);

  const dictation = useDictation(appendTranscriptToInput, disabled);

  const removeUploadedFile = useCallback(
    async (filename: string) => {
      if (!chatId) return;

      try {
        await fetch(
          `/api/chat/files?chatId=${encodeURIComponent(chatId)}&filename=${encodeURIComponent(filename)}`,
          { method: "DELETE" }
        );
        setUploadedFiles((prev) => prev.filter((f) => f.name !== filename));
      } catch (error) {
        console.error("Failed to delete file:", error);
      }
    },
    [chatId]
  );

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // A localized placeholder can wrap too. Measure it along with the message,
    // and repeat when the available width changes (including a docked panel).
    const resize = () => {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`;
    };
    resize();
    let previousWidth = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === previousWidth) return;
      previousWidth = entry.contentRect.width;
      resize();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [input, pendingInteraction, isDragging, isLoading, t]);

  useEffect(() => {
    if (!focusSignal) return;
    const textarea = textareaRef.current;
    if (!textarea || disabled) return;
    requestAnimationFrame(() => textarea.focus());
  }, [focusSignal, disabled]);

  return (
    <div
      className={`sticky bottom-0 z-20 shrink-0 bg-background/95 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur supports-[backdrop-filter]:bg-background/80 transition-colors ${isDragging ? "bg-primary/5" : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="mx-auto max-w-3xl">
        {/* Uploaded files preview */}
        {(uploadedFiles.length > 0 || uploadsHere.length > 0) && (
          <div className="mb-2 flex flex-wrap gap-2">
            {uploadedFiles.map((file) => (
              <div
                key={file.name}
                className="flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs"
              >
                {file.type.startsWith("image/") ? (
                  <ImageIcon className="size-3" />
                ) : (
                  <FileIcon className="size-3" />
                )}
                <span className="max-w-[100px] truncate">{file.name}</span>
                <button
                  type="button"
                  onClick={() => removeUploadedFile(file.name)}
                  className="hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
            {uploadsHere.filter((upload) => upload.status !== "done").map((upload) => {
              const percent = upload.size > 0 ? Math.round((upload.loaded / upload.size) * 100) : 0;
              const failed = upload.status === "failed";
              return (
                <div
                  key={upload.id}
                  data-upload-status={upload.status}
                  title={failed ? upload.error || t("chat.upload.failed") : `${formatUploadSize(upload.loaded)} / ${formatUploadSize(upload.size)}`}
                  className={`relative flex items-center gap-1 overflow-hidden rounded-md px-2 py-1 text-xs ${failed ? "border border-destructive bg-muted" : "bg-muted"}`}
                >
                  <FileIcon className={`size-3 ${failed ? "text-destructive" : ""}`} />
                  <span className="max-w-[100px] truncate">{upload.name}</span>
                  <span className={`tabular-nums ${failed ? "text-destructive" : "text-muted-foreground"}`}>
                    {failed ? t("chat.upload.failed") : `${percent}%`}
                  </span>
                  {failed && (
                    <button
                      type="button"
                      onClick={() => retryUpload(upload.id)}
                      className="hover:text-foreground"
                      aria-label={t("chat.upload.retry")}
                      title={t("chat.upload.retry")}
                    >
                      <RotateCcw className="size-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => (failed ? dismissUpload(upload.id) : cancelUpload(upload.id))}
                    className="hover:text-destructive"
                    aria-label={t(failed ? "chat.upload.dismiss" : "chat.upload.cancel")}
                    title={t(failed ? "chat.upload.dismiss" : "chat.upload.cancel")}
                  >
                    <X className="size-3" />
                  </button>
                  {!failed && (
                    <span
                      role="progressbar"
                      aria-label={upload.name}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      className="absolute inset-x-0 bottom-0 h-0.5 bg-primary transition-[width] duration-200 ease-out"
                      style={{ width: `${percent}%` }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Drag drop overlay hint */}
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/10">
            <p className="text-primary font-medium">{t("chat.dropFiles")}</p>
          </div>
        )}

        <div className="relative">
          {showMentionMenu && (
            <div
              ref={mentionMenuRef}
              className="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-xl"
            >
              <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                {t("chat.projects.mentionTitle")}
              </div>
              <div className="max-h-72 overflow-y-auto py-1" role="listbox" aria-label={t("chat.projects.mentionTitle")}>
                {mentionOptions.map((project, index) => {
                  const selected = index === selectedMentionIndex;
                  return (
                    <button
                      key={project.id}
                      ref={(node) => {
                        mentionItemRefs.current[index] = node;
                      }}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        applyMention(project);
                      }}
                      className={`flex w-full items-start gap-3 px-3 py-2 text-left text-sm transition-colors ${selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}
                    >
                      <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border bg-muted text-muted-foreground">
                        <FolderOpen className="size-3.5" aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{project.name}</span>
                        {project.description ? (
                          <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">{project.description}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">
                {t("chat.projects.mentionHelp")}
              </div>
            </div>
          )}
          {showSlashMenu && (
            <div
              ref={slashMenuRef}
              className="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-xl"
            >
              <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                {slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands")}
              </div>
              {filteredSlashCommands.length > 0 ? (
                <div className="max-h-72 overflow-y-auto py-1">
                  {filteredSlashCommands.map((command, index) => {
                    const selected = index === selectedCommandIndex;
                    const isSkill = command.source === "skill";
                    return (
                      <button
                        key={`${command.source}:${command.name}:${command.path || index}`}
                        ref={(node) => {
                          slashCommandItemRefs.current[index] = node;
                        }}
                        type="button"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          applySlashCommand(command);
                        }}
                        className={`flex w-full items-start gap-3 px-3 py-2 text-left text-sm transition-colors ${selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}
                      >
                        <span className={`mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border ${isSkill ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}>
                          <Sparkles className="size-3.5" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <code className="font-mono text-xs">/{command.name}</code>
                            {command.argumentHint && (
                              <span className="font-mono text-[11px] text-muted-foreground">{command.argumentHint}</span>
                            )}
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                              {isSkill ? t("chat.skill") : t("chat.prompt")}
                            </span>
                          </span>
                          {command.description && (
                            <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">
                              {command.description}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="px-3 py-3 text-sm text-muted-foreground">{t("chat.noMatchingCommands")}</div>
              )}
              <div className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">
                {t("chat.commandHelp")}
              </div>
            </div>
          )}

          {/* File upload button */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleFileSelect}
          />

          {/* The mode is announced the moment the first character makes it one:
              a message that is about to run in a shell must not look like one
              that is about to be sent to the agent. */}
          {secretWarning ? (
            <SecretNotice
              kind={secretWarning.kind}
              onSend={sendDespiteSecret}
              onEdit={() => {
                setSecretWarning(null);
                textareaRef.current?.focus();
              }}
            />
          ) : null}
          {mentionTarget && !showMentionMenu ? (
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-xs text-muted-foreground" role="status">
              <FolderOpen className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{t("chat.projects.willAsk", { project: mentionTarget.name })}</span>
            </div>
          ) : null}
          {sharedFileLine && !shellMode && !(mentionTarget && !showMentionMenu) ? (
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-xs text-muted-foreground" role="status">
              <FileText className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{sharedFileLine}</span>
              <button
                type="button"
                onClick={() => setFilePreviewShared(false)}
                className="-my-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={t("chat.openFile.stop")}
                title={t("chat.openFile.stop")}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          ) : null}
          {shellMode ? (
            <div
              className="mb-1.5 flex items-center gap-1.5 px-1 text-xs text-muted-foreground"
              role="status"
              title={t("terminal.shellMode.escape")}
            >
              <SquareTerminal className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{t("terminal.shellMode.hint")}</span>
            </div>
          ) : null}
          <div
            data-slot="chat-composer"
            className={`flex min-w-0 items-end gap-1 rounded-3xl border bg-card p-2 shadow-sm transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 sm:gap-2 ${
              shellMode
                ? "border-primary/50"
                : "border-border/80"
            }`}
          >
            {isGuest ? null : <Button
              variant="ghost"
              size="icon"
              data-composer-action="attach"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || !chatId}
              className="size-11 shrink-0 rounded-full text-foreground"
              title={chatId ? t("chat.attachFiles") : t("chat.attachFilesDisabled")}
              aria-label={chatId ? t("chat.attachFiles") : t("chat.attachFilesDisabled")}
            >
              <Plus className="size-5" strokeWidth={1.75} />
            </Button>}

            <div className="relative min-w-0 flex-1">
              <textarea
                ref={textareaRef}
                value={input}
                onChange={handleInput}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder={pendingInteraction
                  ? pendingInteraction.placeholder || (pendingInteraction.kind === "confirm" ? t("chat.confirmPlaceholder") : t("chat.waitingToolPlaceholder"))
                  : isDragging ? t("chat.dropFilesPlaceholder") : isLoading && !isGuest ? t("chat.placeholderWhileRunning") : t("chat.placeholder")}
                disabled={disabled}
                rows={1}
                className={`block min-h-11 max-h-[200px] w-full resize-none border-0 bg-transparent ${isGuest ? "px-3" : "px-1"} py-2.5 text-base leading-6 placeholder:text-muted-foreground focus:outline-none disabled:opacity-50 sm:text-[15px] ${shellMode ? "font-mono" : ""}`}
              />
            </div>

            {showSubmit ? (
              <Button
                variant="ghost"
                size="icon"
                data-composer-action="send"
                onClick={submitCurrentMessage}
                disabled={!canSubmit || disabled}
                aria-label={t(waitingForUpload ? "chat.waitForUpload" : pendingInteraction ? "chat.interaction.send" : isLoading ? "chat.steer.send" : "chat.sendMessage")}
                title={t(waitingForUpload ? "chat.waitForUpload" : pendingInteraction ? "chat.interaction.send" : isLoading ? "chat.steer.send" : "chat.sendMessage")}
                className="size-11 shrink-0 rounded-full text-foreground"
              >
                <CornerDownLeft className="size-5" strokeWidth={1.75} />
              </Button>
            ) : null}

            <DictationButton
              dictation={dictation}
              disabled={disabled || Boolean(pendingInteraction)}
              className="size-11 rounded-full"
            />

            {voice && !isGuest ? <VoiceCallControl bindings={voice} disabled={disabled} /> : null}

            {/* Stop stays available with an empty draft and while a tool waits. */}
            {isLoading ? (
              <Button
                variant="ghost"
                size="icon"
                data-composer-action="stop"
                onClick={onStop}
                aria-label={t("chat.stopTurn")}
                title={t("chat.stopTurn")}
                className="size-11 shrink-0 rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Square className="size-4 fill-current" />
              </Button>
            ) : null}
          </div>
        </div>
        <DictationStatus dictation={dictation} className="mt-2 text-left" />
        {isGuest ? (
          guest?.note ? <p data-slot="chat-composer-footer" className="mt-2 px-2 text-xs/5 text-muted-foreground">{guest.note}</p> : null
        ) : <div data-slot="chat-composer-footer" className="mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)_fit-content(50%)] items-baseline gap-x-3 gap-y-1 px-2 text-xs/5 text-muted-foreground">
          <div data-slot="chat-composer-context" className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-sans tabular-nums [@media(pointer:coarse)]:min-h-11">
            {runPlace ? <RunPlaceControl {...runPlace} /> : null}
            {/* A program does the work with its own tools: Eggent's light modes have nothing to switch. */}
            {elsewhere || engineLabel || runtimeStats?.engine ? null : (
              <ContextModeControl
                mode={contextMode}
                locked={contextModeLocked}
                onChange={onContextModeChange}
              />
            )}
            {elsewhere || engineLabel || runtimeStats?.engine ? null : (
              <>
                <span className="whitespace-nowrap">in {formatTokenCount(runtimeStats?.session?.input ?? runtimeStats?.lastTurn?.input)}</span>
                <span className="whitespace-nowrap">out {formatTokenCount(runtimeStats?.session?.output ?? runtimeStats?.lastTurn?.output)}</span>
                <span className="min-w-0 break-words">{formatContextUsage(runtimeStats)}</span>
              </>
            )}
          </div>
          <div data-slot="chat-composer-model" className="flex min-h-8 min-w-0 max-w-full items-center justify-self-end [@media(pointer:coarse)]:min-h-11">
            {elsewhere ? (
              <span
                className="inline-flex min-h-8 min-w-0 max-w-full cursor-default items-center px-2 text-xs/5"
                title={elsewhere.hint}
                data-testid="model-elsewhere"
              >
                <span className="min-w-0 truncate">{elsewhere.text}</span>
              </span>
            ) : (
              <ModelPicker
                projectId={projectId ?? null}
                triggerClassName="inline-flex min-h-8 min-w-0 max-w-[min(100%,20rem)] items-center justify-end gap-1.5 rounded-lg px-2 text-xs/5 text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
              />
            )}
          </div>
          {!elsewhere && engineLabel ? (
            <span data-slot="chat-composer-engine-note" className="col-span-2 min-w-0 max-w-full [overflow-wrap:anywhere]">
              {t("engines.chatNotice", { engine: engineLabel })}
            </span>
          ) : null}
        </div>}
      </div>
    </div>
  );
}
