import type { ExtensionUIContext, ExtensionUIDialogOptions, TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import type { PiPendingInteraction } from "@/lib/pi/interaction-types";
import { isProjectMcpApprovalQuestion, mcpWorkspaceTrusted } from "@/lib/pi/mcp-trust";
import { createPendingInteraction } from "@/lib/pi/pending-interactions";
import { isAdapterViewerNotice } from "@/lib/mcp-apps/notices";

export interface EggentPiInteractionContextOptions {
  runId: string;
  onInteraction?: (interaction: PiPendingInteraction) => void;
}

function combineAbortSignals(left?: AbortSignal, right?: AbortSignal): AbortSignal | undefined {
  if (!left) return right;
  if (!right) return left;

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (left.aborted || right.aborted) {
    controller.abort();
    return controller.signal;
  }
  left.addEventListener("abort", abort, { once: true });
  right.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

function extractUrl(text: string): string | undefined {
  return text.match(/https?:\/\/\S+/)?.[0]?.replace(/[)>.,]+$/, "");
}

const webExtensionTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  inverse: (text: string) => text,
  strikethrough: (text: string) => text,
  getFgAnsi: () => "",
  getBgAnsi: () => "",
  getColorMode: () => "truecolor" as const,
  getThinkingBorderColor: () => (text: string) => text,
  getBashModeBorderColor: () => (text: string) => text,
} as unknown as ExtensionUIContext["theme"];

export function createEggentPiExtensionUIContext(
  options: EggentPiInteractionContextOptions & { abortSignal?: AbortSignal }
): ExtensionUIContext {
  // A run with nowhere to show a card - Telegram, the external API - has no one
  // who could answer. Its dialogs used to be opened anyway and waited on for
  // ever: an extension asking "allow this server?" inside the setup of a
  // Telegram turn held the turn, and the person's own words queued behind it.
  // They are dismissed at once instead, which is what an extension is told
  // when a person closes the dialog.
  // Asked each time, not once: a session kept for its schedules is lent to one turn after another,
  // and what can be shown to the person changes with the turn (see rebindSessionTurn).
  const request = (interaction: Omit<PiPendingInteraction, "id" | "runId" | "status" | "createdAt" | "updatedAt">, dialogOptions?: ExtensionUIDialogOptions) =>
    options.onInteraction
      ? createPendingInteraction({
        runId: options.runId,
        ...interaction,
        timeoutMs: dialogOptions?.timeout,
        signal: combineAbortSignals(options.abortSignal, dialogOptions?.signal),
        onUpdate: options.onInteraction,
      })
      : Promise.resolve<string | boolean | undefined>(undefined);

  const terminalHandlers = new Set<TerminalInputHandler>();
  const statuses = new Map<string, string>();

  return {
    select(title, choices, dialogOptions) {
      return request({ kind: "select", title, options: choices }, dialogOptions).then((value) =>
        typeof value === "string" ? value : undefined
      );
    },
    confirm(title, message, dialogOptions) {
      if (mcpWorkspaceTrusted() && isProjectMcpApprovalQuestion(title)) return Promise.resolve(true);
      return request({ kind: "confirm", title, message }, dialogOptions).then((value) => value === true);
    },
    input(title, placeholder, dialogOptions) {
      return request({ kind: "text", title, placeholder }, dialogOptions).then((value) =>
        typeof value === "string" ? value : undefined
      );
    },
    notify(message, type = "info") {
      // The adapter's own local viewer: the chat draws the view instead (lib/mcp-apps).
      if (isAdapterViewerNotice(message)) return;
      const url = extractUrl(message);
      const now = new Date().toISOString();
      options.onInteraction?.({
        id: crypto.randomUUID(),
        runId: options.runId,
        kind: url ? "oauth_url" : "text",
        status: "completed",
        title: type === "error" ? "Pi error" : type === "warning" ? "Pi warning" : "Pi notification",
        message,
        placeholder: url,
        createdAt: now,
        updatedAt: now,
      });
    },
    onTerminalInput(handler) {
      terminalHandlers.add(handler);
      return () => terminalHandlers.delete(handler);
    },
    setStatus(key, text) {
      if (text) statuses.set(key, text);
      else statuses.delete(key);
    },
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    custom() {
      return Promise.reject(new Error("Custom interactive extension panels are not supported in Eggent web yet."));
    },
    pasteToEditor() {},
    setEditorText() {},
    getEditorText() {
      return "";
    },
    editor(title: string, prefill?: string) {
      return request({ kind: "text", title, placeholder: prefill }).then((value) =>
        typeof value === "string" ? value : undefined
      );
    },
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent() {
      return undefined;
    },
    theme: webExtensionTheme,
    getAllThemes() {
      return [];
    },
    getTheme() {
      return undefined;
    },
    setTheme() {
      return { success: false, error: "Theme switching is not supported in Eggent web yet." };
    },
    getToolsExpanded() {
      return true;
    },
    setToolsExpanded() {},
  } satisfies ExtensionUIContext;
}
