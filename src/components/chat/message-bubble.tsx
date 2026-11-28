"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Bot } from "lucide-react";
import { CodeBlock } from "./code-block";
import { ToolOutput } from "./tool-output";
import { ToolGroup } from "./tool-group";
import { SubagentGroup, type HelperItem } from "./subagent-group";
import { EngineFallbackButton } from "./engine-fallback";
import { StageBoard } from "@/components/employees/stage-board";
import { foldStages, STAGE_TOOL } from "@/lib/employees/stage";
import { isAgentToolName, isEngineToolName, isProjectToolName } from "@/lib/pi/subagent-format";
import type { SubagentSnapshot } from "@/lib/pi/types";
import { FileLink, FileMention } from "./file-mention";
import { StickyCopyButton, UserMessageFooter } from "./user-message-footer";
import { LearnedNote } from "./learned-note";
import { VoiceCallCard } from "./voice-call-card";
import type { VoiceCallRecord } from "@/lib/types";
import { EmailReplyNote } from "@/components/email/email-chat-notes";
import { EmailApprovalCard } from "@/components/email/email-approval-card";
import { emailApprovalFromToolOutput, type EmailApprovalCard as EmailApproval } from "@/lib/email/approval-card";
import type { EmailReplyNotice } from "@/lib/email/types";
import { FilesProduced } from "./files-produced";
import { TurnCost, turnStatsOf } from "./turn-cost";
import { McpAppCard } from "@/components/mcp-apps/mcp-app-card";
import type { McpAppRef } from "@/lib/mcp-apps/types";
import { GoogleConnectCard } from "@/components/google-connect-card";
import { connectUrlFromToolOutput, pickUrlFromToolOutput } from "@/lib/google/connect-link";
import { SendToContact, useMailReply } from "@/components/mail/mail-reply";
import { cleanProducedGroups, type ProducedGroup } from "@/lib/files/produced-shape";
import type { LearnedNotice } from "@/lib/learning/types";
import { embeddedAudioPath, embeddedImageUrl, fileMentionPath, linkedFile } from "@/lib/files/openable";
import { hashText, runnableCommand } from "@/lib/terminal/format";
import { resolveProjectMention } from "@/lib/pi/project-mention";
import { useAppStore } from "@/store/app-store";
import { useChatSurface } from "./chat-surface";
import { useI18n } from "@/i18n/provider";
import { useMemo, type ReactNode } from "react";
import type { UIMessage } from "ai";

interface MessageBubbleProps {
  message: UIMessage;
  /**
   * Names this message within its conversation, so a code block's run is still
   * the same run after the chat redraws. Absent where a message is shown out of
   * context and its blocks should not offer to run.
   */
  shellScope?: string;
}

/**
 * The person's own words, with a leading @project marked when it is understood
 * as one: the same reading the server makes, so a pill means the message was
 * handed to that project and a plain @word means it was not.
 */
function UserText({ text }: { text: string }) {
  const projects = useAppStore((state) => state.projects);
  const activeProjectId = useAppStore((state) => state.activeProjectId);
  // A guest's words name no project of the workspace they are drawn in.
  const { guest } = useChatSurface();
  const mention = useMemo(() => {
    if (guest || !text.startsWith("@")) return null;
    const resolution = resolveProjectMention(
      text,
      projects.map(({ id, name, description }) => ({ id, name, description })),
      activeProjectId
    );
    return resolution.kind === "project" ? resolution : null;
  }, [guest, text, projects, activeProjectId]);
  // Hiring an employee sends `/skill:employee-<id> <what it was given>`; the
  // person sees who they hired and what they gave it, not the command.
  const firstShift = /^\/skill:first-shift\s*([\s\S]*)$/.exec(text);
  if (firstShift) return <>{firstShift[1]}</>;
  const hire = /^\/skill:employee-[a-z0-9-]+\s*([\s\S]*)$/.exec(text);
  if (hire) {
    const role = projects.find((project) => project.id === activeProjectId)?.name;
    return (
      <>
        {role ? <span className="font-medium">{role}</span> : null}
        {role && hire[1] ? " · " : null}
        {hire[1]}
      </>
    );
  }
  if (!mention) return <>{text}</>;
  return (
    <>
      <span className="rounded bg-primary/10 px-1 font-medium text-primary" title={mention.project.name}>
        @{mention.handle}
      </span>
      {text.slice(1 + mention.handle.length)}
    </>
  );
}

function normalizeVisibleText(text: string): string {
  const noInvisible = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
  return noInvisible.trim();
}

function valueToText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return String(value ?? "");
  }
}

function toolPartInfo(part: UIMessage["parts"][number]): {
  toolName: string;
  toolCallId?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
} | null {
  if (part.type === "dynamic-tool") {
    return part as {
      toolName: string;
      toolCallId?: string;
      state?: string;
      input?: unknown;
      output?: unknown;
      errorText?: string;
    };
  }

  if (!part.type.startsWith("tool-")) return null;
  const typedPart = part as {
    type: string;
    toolCallId?: string;
    state?: string;
    input?: unknown;
    output?: unknown;
    errorText?: string;
  };
  return {
    toolName: typedPart.type.replace("tool-", ""),
    toolCallId: typedPart.toolCallId,
    state: typedPart.state,
    input: typedPart.input,
    output: typedPart.output,
    errorText: typedPart.errorText,
  };
}

function renderMarkdownBlock(content: string, key: string, scope?: string) {
  const visible = normalizeVisibleText(content);
  if (!visible) return null;
  return (
    <div
      key={key}
      className="message-content min-w-0 max-w-none text-inherit [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
    >
      <MarkdownContent content={visible} scope={scope} />
    </div>
  );
}

// The avatar is 32px and sits at the top of the row, so its centre line is 16px
// down. A line of text is 28px tall (leading-7) starting 2px down, so it centres
// at 16px too and the two agree without help. A tool card does not: its header is
// 36px inside a 1px border, centring 21px down. Nudge the avatar by the 5px
// difference rather than shrinking the card, and only when a card is what the
// message opens with.
const AVATAR_TOOL_CARD_OFFSET = "mt-[5px]";

/**
 * A question card that was answered, as the question and the answer in words:
 * what is left of it where tool rows are not drawn. Null for anything else.
 */
function answeredQuestionOf(tool: NonNullable<ReturnType<typeof toolPartInfo>>): { question: string; answer: string } | null {
  if (tool.toolName !== "eggent_ask_user" || tool.state !== "output-available") return null;
  const input = typeof tool.input === "object" && tool.input !== null ? (tool.input as Record<string, unknown>) : {};
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) return null;
  let answer = "";
  try {
    const parsed = JSON.parse(valueToText(tool.output)) as { answer?: unknown };
    if (typeof parsed.answer === "string") answer = parsed.answer.trim();
  } catch {
    // Not a result that names an answer: the question alone is still worth showing.
  }
  return { question, answer };
}

/**
 * The eggent_stage calls of one answer folded into a board, with where they
 * sit among the parts; null when the answer reports no stages.
 */
function stagesOf(parts: UIMessage["parts"]) {
  const calls: unknown[] = [];
  let lastIndex = -1;
  parts.forEach((part, index) => {
    const tool = toolPartInfo(part);
    if (!tool || tool.toolName !== STAGE_TOOL) return;
    lastIndex = index;
    const input = typeof tool.input === "object" && tool.input !== null ? (tool.input as Record<string, unknown>) : {};
    // The checked result once it is back (a picture that is not there is
    // dropped by the tool), what the model asked for while it runs.
    let checked: Record<string, unknown> | null = null;
    if (tool.state === "output-available") {
      try {
        const parsed = JSON.parse(valueToText(tool.output)) as { stage?: Record<string, unknown> };
        if (parsed.stage && typeof parsed.stage === "object") checked = parsed.stage;
      } catch {
        // Not the tool's own answer: keep what was asked.
      }
    }
    calls.push(checked ? { ...checked, plan: input.plan } : input);
  });
  if (lastIndex < 0) return null;
  const board = foldStages(calls);
  if (!board.stages.length) return null;
  // The work is still going while nothing has been said after the last stage.
  const running = !parts.slice(lastIndex + 1).some((part) => part.type === "text" && part.text.trim());
  return { board, lastIndex, running };
}

export function MessageBubble({ message, shellScope }: MessageBubbleProps) {
  const isUser = message.role === "user";
  // Before any return: a chat that answers a colleague's message offers to send each answer.
  const mailReply = useMailReply();
  const { hideTools } = useChatSurface();
  const { t } = useI18n();
  const stageProjectId = useAppStore((state) => state.activeProjectId) ?? "none";
  const stageWorkLabel = t("employees.board.work");

  if (isUser) {
    const visibleTextContent = normalizeVisibleText(
      message.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
    );

    if (!visibleTextContent) return null;
    // Taller than a screen or so: its copy button has to follow the reader down.
    const longMessage = visibleTextContent.length > 1200 || visibleTextContent.split("\n").length > 15;

    return (
      // The person's words sit in a grey box on the right and the answer runs
      // full width on the left, so who said what reads at a glance.
      <div className="group/user flex flex-col items-end py-2" data-message-role="user">
        <div
          className={`max-w-[90%] min-w-0 rounded-2xl bg-muted py-2 pl-4 text-[15px]/[26px] [overflow-wrap:anywhere] ${
            longMessage ? "pr-10" : "pr-4"
          }`}
        >
          {longMessage ? <StickyCopyButton text={visibleTextContent} /> : null}
          <p className="whitespace-pre-wrap"><UserText text={visibleTextContent} /></p>
        </div>
        <UserMessageFooter text={visibleTextContent} createdAt={messageCreatedAt(message)} />
      </div>
    );
  }

  // Consecutive tool calls are collected so they can be shown as one collapsed
  // row instead of a stack of boxes. Rendering of an individual call is
  // unchanged; only the grouping around it is new.
  let renderedParts: ReactNode[] = [];
  let pendingTools: { node: ReactNode; name: string; running: boolean }[] = [];
  // Helpers started with the Agent tool get their own group: each one is a whole
  // agent at work, and what it is doing is the thing to show while it runs.
  let pendingHelpers: HelperItem[] = [];
  const helperProgress = subagentSnapshots(message.parts);
  // Which of the two the avatar has to line up with; decided by the first block
  // that actually renders, since an empty text part draws nothing.
  let opensWithToolCard = false;
  let openingBlockDecided = false;
  const renderBlock = (content: string, key: string) => renderMarkdownBlock(content, key, shellScope);

  const noteOpeningBlock = (isToolCard: boolean) => {
    if (openingBlockDecided) return;
    openingBlockDecided = true;
    opensWithToolCard = isToolCard;
  };

  const flushHelpers = () => {
    if (!pendingHelpers.length) return;
    const group = pendingHelpers;
    pendingHelpers = [];
    noteOpeningBlock(true);
    renderedParts.push(
      <SubagentGroup
        key={`helpers-${group[0].toolCallId}`}
        items={group}
        renderMarkdown={renderBlock}
      />
    );
  };

  const flushTools = () => {
    flushHelpers();
    if (!pendingTools.length) return;
    const group = pendingTools;
    pendingTools = [];

    noteOpeningBlock(true);

    // A single call is not a fence; leave it as it was.
    if (group.length === 1) {
      renderedParts.push(group[0].node);
      return;
    }

    renderedParts.push(
      <ToolGroup
        key={`tools-${renderedParts.length}`}
        count={group.length}
        running={group.some((item) => item.running)}
        names={group.map((item) => item.name)}
      >
        {group.map((item) => item.node)}
      </ToolGroup>
    );
  };

  // An employee at work reports stages (eggent_stage). Those draw as one board;
  // every tool call and the narration before the last stage fold away under
  // it, and only the words after the last stage - the result - stay open.
  const stages = stagesOf(message.parts);

  message.parts.forEach((part, idx) => {
    if (stages && toolPartInfo(part)?.toolName === STAGE_TOOL) {
      noteOpeningBlock(true);
      return;
    }
    if (part.type === "text") {
      flushTools();
      const block = renderBlock(part.text, `text-${idx}`);
      if (block) {
        renderedParts.push(block);
        noteOpeningBlock(false);
      }
      return;
    }

    const tool = toolPartInfo(part);
    if (!tool) return;

    if (hideTools) {
      const asked = answeredQuestionOf(tool);
      if (asked) {
        flushTools();
        const block = renderBlock(asked.question, `asked-${tool.toolCallId || idx}`);
        if (block) {
          renderedParts.push(block);
          noteOpeningBlock(false);
        }
        if (asked.answer) {
          renderedParts.push(
            <div key={`answered-${tool.toolCallId || idx}`} className="flex justify-end">
              <p className="max-w-[90%] rounded-2xl bg-muted px-4 py-2 text-[15px]/[26px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                {asked.answer}
              </p>
            </div>
          );
        }
      }
      return;
    }

    const input =
      typeof tool.input === "object" && tool.input !== null
        ? (tool.input as Record<string, unknown>)
        : {};

    // A scheduled Agent call registers a job and returns; it is not a helper
    // at work in this message, so it stays an ordinary tool card.
    const projectCall = isProjectToolName(tool.toolName);
    const engineCall = isEngineToolName(tool.toolName);
    if (projectCall || engineCall || (isAgentToolName(tool.toolName) && !(typeof input.schedule === "string" && input.schedule.trim()))) {
      // At most one of the two groups is ever open: starting either closes the other.
      if (pendingTools.length) flushTools();
      pendingHelpers.push({
        toolCallId: tool.toolCallId || `agent-${idx}`,
        ...(projectCall ? { kind: "project" as const } : engineCall ? { kind: "engine" as const } : {}),
        input,
        toolState:
          tool.state === "output-available" ? "output" : tool.state === "output-error" ? "error" : "running",
        // A live failure carries its text in errorText; a stored one in output.
        output: tool.output ?? tool.errorText,
        snapshot: tool.toolCallId ? helperProgress.get(tool.toolCallId) : undefined,
      });
      return;
    }
    flushHelpers();

    if (tool.toolName === "response" && tool.state === "output-available") {
      flushTools();
      const block = renderBlock(valueToText(tool.output), `response-${tool.toolCallId || idx}`);
      if (block) {
        renderedParts.push(block);
        noteOpeningBlock(false);
      }
      return;
    }

    pendingTools.push({
      name: tool.toolName,
      running: tool.state !== "output-available" && tool.state !== "output-error",
      node: (
        <ToolOutput
          key={`tool-${tool.toolCallId || idx}-${idx}`}
          toolName={tool.toolName}
          args={
            typeof tool.input === "object" && tool.input !== null
              ? (tool.input as Record<string, unknown>)
              : {}
          }
          result={
            tool.state === "output-available"
              ? valueToText(tool.output)
              : tool.state === "output-error"
                ? valueToText(tool.output) || "Error occurred"
                : "Running..."
          }
        />
      ),
    });
  });
  flushTools();

  if (stages) {
    const isOpenText = (node: ReactNode) => {
      const key = (node as { key?: unknown } | null)?.key;
      const match = typeof key === "string" ? /^text-(\d+)$/.exec(key) : null;
      return Boolean(match && Number(match[1]) > stages.lastIndex);
    };
    const after = renderedParts.filter((node) => node && isOpenText(node));
    const work = renderedParts.filter((node) => node && !isOpenText(node));
    renderedParts = [
      <StageBoard key="stage-board" board={stages.board} running={stages.running} projectId={stageProjectId} />,
      ...(work.length
        ? [
            <details key="stage-work" className="group rounded-xl border px-3 py-2 text-sm text-muted-foreground">
              <summary className="cursor-pointer select-none">{stageWorkLabel}</summary>
              <div className="mt-3 flex flex-col gap-3 text-foreground">{work}</div>
            </details>,
          ]
        : []),
      ...after,
    ];
  }

  const voiceCall = voiceCallOf(message.parts);
  if (!renderedParts.some(Boolean) && !voiceCall && !mcpAppsOf(message.parts).length) return null;
  const learned = learnedNoticeOf(message.parts);
  const emailReplies = emailRepliesOf(message.parts);
  const emailApprovals = emailApprovalsOf(message.parts);
  const producedFiles = producedFilesOf(message.parts);
  const mcpApps = mcpAppsOf(message.parts);
  const googleConnect = googleLinkOf(message.parts, connectUrlFromToolOutput);
  const googlePick = googleLinkOf(message.parts, pickUrlFromToolOutput);
  // Only under a finished answer: the scope is withheld from the one still streaming.
  const turnStats = shellScope ? turnStatsOf(message.parts) : null;

  return (
    <div className="flex items-start gap-3 py-2" data-message-role="assistant">
      <div
        className={`flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background ${
          opensWithToolCard || voiceCall ? AVATAR_TOOL_CARD_OFFSET : ""
        }`}
      >
        <Bot className="size-4" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3 pt-0.5 text-[15px]/[26px]">
        {voiceCall ? <VoiceCallCard record={voiceCall} hasSummary={renderedParts.some(Boolean)} /> : null}
        {renderedParts}
        {mcpApps.map((app) => <McpAppCard key={app.viewId} app={app} />)}
        {producedFiles.length > 0 ? <FilesProduced groups={producedFiles} /> : null}
        {turnStats ? <TurnCost stats={turnStats} /> : null}
        {learned ? <LearnedNote notice={learned} /> : null}
        {emailApprovals.map((card) => <EmailApprovalCard key={card.url} card={card} />)}
        {emailReplies.length ? <EmailReplyNote replies={emailReplies} /> : null}
        {googleConnect || googlePick ? <GoogleConnectCard connectUrl={googleConnect ?? undefined} pickUrl={googlePick ?? undefined} /> : null}
        {/* A program that could not finish: carry on with a model instead. Only under a complete answer. */}
        {shellScope && [...helperProgress.values()].some((snapshot) => snapshot.kind === "engine" && snapshot.engineError) ? (
          <EngineFallbackButton messageId={message.id} />
        ) : null}
        {/* Only once the answer is complete: the scope is withheld from the one still streaming. */}
        {mailReply && shellScope ? (
          <SendToContact
            info={mailReply}
            answerKey={`${shellScope}:${message.id}`}
            text={finalAnswerText(message.parts)}
            produced={producedFiles}
          />
        ) : null}
      </div>
    </div>
  );
}

/** When the person sent it: stored chats carry it as metadata, a new message gets it at send time. */
function messageCreatedAt(message: UIMessage): string | undefined {
  const metadata = message.metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const value = (metadata as { createdAt?: unknown }).createdAt;
  return typeof value === "string" ? value : undefined;
}

/**
 * What an answer says once its work is done: the text after its last tool
 * call, or all of its text when it called none. What goes to a colleague is
 * the answer, not the narration on the way to it.
 */
function finalAnswerText(parts: UIMessage["parts"]): string {
  let lastTool = -1;
  parts.forEach((part, index) => {
    if (toolPartInfo(part)) lastTool = index;
  });
  const texts = parts
    .slice(lastTool + 1)
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean);
  if (texts.length) return texts.join("\n\n");
  return parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** The interactive views of this answer's MCP tools, one card each, in the order they came. */
function mcpAppsOf(parts: UIMessage["parts"]): McpAppRef[] {
  const apps = new Map<string, McpAppRef>();
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-mcpApp") continue;
    const data = candidate.data as McpAppRef | null | undefined;
    if (data && typeof data === "object" && typeof data.viewId === "string" && typeof data.server === "string") {
      apps.set(data.toolCallId || data.viewId, data);
    }
  }
  return [...apps.values()];
}

/** The files this answer made, when it made any: the row under it. */
function producedFilesOf(parts: UIMessage["parts"]): ProducedGroup[] {
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-eggentFiles") continue;
    const data = candidate.data;
    return cleanProducedGroups(data);
  }
  return [];
}

/** Where the agent asked the person to connect Google in this answer, the last time it did. */
function googleLinkOf(parts: UIMessage["parts"], read: (output: unknown) => string | null): string | null {
  let found: string | null = null;
  for (const part of parts) {
    const tool = toolPartInfo(part);
    if (!tool || tool.toolName !== "eggent_google" || tool.state !== "output-available") continue;
    found = read(tool.output) ?? found;
  }
  return found;
}

/** The voice call this message records, when it is one. */
function voiceCallOf(parts: UIMessage["parts"]): VoiceCallRecord | null {
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-eggentVoiceCall") continue;
    const data = candidate.data as VoiceCallRecord | null | undefined;
    if (data && typeof data === "object" && typeof data.seconds === "number") return data;
  }
  return null;
}

/** What the agent saved after this answer, when it saved anything. */
function learnedNoticeOf(parts: UIMessage["parts"]): LearnedNotice | null {
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-eggentLearned") continue;
    const data = candidate.data as LearnedNotice | null | undefined;
    if (data && typeof data === "object" && Array.isArray(data.items) && data.items.length > 0) return data;
  }
  return null;
}

/** Letters to somebody else this answer asked to send, each waiting for the person's yes. */
function emailApprovalsOf(parts: UIMessage["parts"]): EmailApproval[] {
  const cards = new Map<string, EmailApproval>();
  for (const part of parts) {
    const tool = toolPartInfo(part);
    if (!tool || tool.toolName !== "eggent_email" || tool.state !== "output-available") continue;
    const card = emailApprovalFromToolOutput(tool.output);
    if (card) cards.set(card.url, card);
  }
  return [...cards.values()];
}

/** Replies that came to letters the agent sent from this chat, when any did. */
function emailRepliesOf(parts: UIMessage["parts"]): EmailReplyNotice[] {
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-eggentEmailReplies" || !Array.isArray(candidate.data)) continue;
    return (candidate.data as EmailReplyNotice[]).filter((entry) => entry && Number.isInteger(entry.letterId));
  }
  return [];
}

/** The latest progress each helper reported, by the Agent call it belongs to. */
function subagentSnapshots(parts: UIMessage["parts"]): Map<string, SubagentSnapshot> {
  const snapshots = new Map<string, SubagentSnapshot>();
  for (const part of parts) {
    const candidate = part as { type?: string; data?: unknown };
    if (candidate.type !== "data-piSubagent") continue;
    const data = candidate.data as SubagentSnapshot | null | undefined;
    if (data && typeof data === "object" && typeof data.toolCallId === "string") {
      snapshots.set(data.toolCallId, data);
    }
  }
  return snapshots;
}

function MarkdownContent({ content, scope }: { content: string; scope?: string }) {
  // The orchestrator is a project like any other on the file API; the store
  // spells it null and the API spells it "none".
  const projectId = useAppStore((state) => state.activeProjectId) ?? "none";
  // Built once per project rather than on every render. react-markdown uses
  // these functions as component types, so a fresh object each time remounted
  // everything they drew - every file mention in the answer - whenever the chat
  // re-rendered, and the window regaining focus was enough. A link flashed back
  // to plain code; a recording stopped mid-play.
  const components = useMemo<Components>(() => ({
    h1({ children }) {
      return <h1 className="mt-7 mb-3 text-[22px]/[30px] font-semibold tracking-tight">{children}</h1>;
    },
    h2({ children }) {
      return <h2 className="mt-6 mb-2 text-xl/7 font-semibold tracking-tight">{children}</h2>;
    },
    h3({ children }) {
      return <h3 className="mt-5 mb-2 text-lg/6 font-semibold tracking-tight">{children}</h3>;
    },
    h4({ children }) {
      return <h4 className="mt-4 mb-2 text-base/6 font-semibold">{children}</h4>;
    },
    p({ children }) {
      return <p className="my-3">{children}</p>;
    },
    blockquote({ children }) {
      return <blockquote className="my-4 border-l border-input pl-4 text-muted-foreground">{children}</blockquote>;
    },
    hr() {
      return <hr className="my-6 border-border" />;
    },
    code({ className, children, ...props }) {
      const match = /language-(\w+)/.exec(className || "");
      const isInline = !match;
      if (isInline) {
        // `site/preview.html` in an answer is where the work landed, and it
        // was a piece of text: find the panel, expand the folder, click,
        // land in the editor, find Open. Five steps to see your own page.
        const mention =
          typeof children === "string" || (Array.isArray(children) && children.every((c) => typeof c === "string"))
            ? fileMentionPath(Array.isArray(children) ? children.join("") : children)
            : null;
        if (mention) {
          return (
            <FileMention projectId={projectId} path={mention}>
              {children}
            </FileMention>
          );
        }
        return (
          <code
            className="bg-muted px-1.5 py-0.5 rounded text-sm"
            {...props}
          >
            {children}
          </code>
        );
      }
      const code = String(children).replace(/\n$/, "");
      // A shell block in an answer can be run from here; anything else is
      // shown, not offered. The key is the block's own, within this message,
      // so the run is still there when the history sync redraws the chat.
      const command = scope ? runnableCommand(code, match[1]) : null;
      return (
        <CodeBlock
          code={code}
          language={match[1]}
          command={command}
          runKey={command && scope ? `blk:${scope}:${hashText(command)}` : undefined}
        />
      );
    },
    a({ href, children, ...props }) {
      // `[listen](tts/take-1.mp3)` is a recording in the project; left to
      // the browser it resolves against /dashboard/<chatId>, exactly like
      // an embedded image did.
      const audioPath = typeof href === "string" ? embeddedAudioPath(href) : null;
      if (audioPath) {
        return (
          <FileMention projectId={projectId} path={audioPath} fallback={<span>{children}</span>}>
            {children}
          </FileMention>
        );
      }
      const external = /^https?:\/\//i.test(href || "");
      // `[download it](work/start_samp.ps1)`: a file in the project, handed over. Left to the
      // browser it resolved against /dashboard/<chatId> and answered 404.
      const file = typeof href === "string" && !external ? linkedFile(href, projectId) : null;
      if (file) {
        return (
          <FileLink projectId={file.projectId} path={file.path}>
            {children}
          </FileLink>
        );
      }
      return (
        <a
          {...props}
          href={href}
          // Nothing marked links as links: they inherited body colour and
          // the theme has no accent to borrow. Weight and an underline do
          // the job in both themes. Long URLs wrap instead of overflowing
          // the bubble.
          className="break-words font-medium text-foreground underline decoration-foreground/40 underline-offset-2 transition-colors hover:decoration-foreground"
          // Anything off-site opens beside the chat, so following a link
          // never costs the conversation.
          {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        >
          {children}
        </a>
      );
    },
    ul({ children, ...props }) {
      return (
        <ul className="my-2 list-disc pl-6 space-y-1" {...props}>
          {children}
        </ul>
      );
    },
    ol({ children, ...props }) {
      return (
        <ol className="my-2 list-decimal pl-6 space-y-1" {...props}>
          {children}
        </ol>
      );
    },
    li({ children, ...props }) {
      return (
        <li className="marker:text-muted-foreground" {...props}>
          {children}
        </li>
      );
    },
    img({ src, alt, ...props }) {
      if (!src) return null;
      // `![take 1](tts/take-1.mp3)`: an embedded recording plays, the way
      // an embedded picture shows.
      const audioPath = typeof src === "string" ? embeddedAudioPath(src) : null;
      if (audioPath) {
        const label = alt || audioPath.split("/").pop() || audioPath;
        return (
          <FileMention projectId={projectId} path={audioPath} fallback={<span>{label}</span>}>
            {label}
          </FileMention>
        );
      }
      return (
        <img
          // A relative src is a file in the project the agent works in;
          // left to the browser it resolves against /dashboard/<chatId>.
          src={typeof src === "string" ? embeddedImageUrl(src, projectId) ?? src : src}
          alt={alt || ""}
          className="my-3 max-h-96 max-w-full rounded-lg border object-contain"
          loading="lazy"
          {...props}
        />
      );
    },
    table({ children, ...props }) {
      return (
        <div className="my-4 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-border">
          <table className="w-full min-w-[520px] border-collapse text-sm" {...props}>
            {children}
          </table>
        </div>
      );
    },
    thead({ children, ...props }) {
      return (
        <thead className="bg-muted/60" {...props}>
          {children}
        </thead>
      );
    },
    tbody({ children, ...props }) {
      return (
        <tbody className="[&_tr:last-child_td]:border-b-0" {...props}>
          {children}
        </tbody>
      );
    },
    tr({ children, ...props }) {
      return (
        <tr className="border-b border-border/70" {...props}>
          {children}
        </tr>
      );
    },
    th({ children, ...props }) {
      return (
        <th
          className="border-r border-border/70 px-3 py-2 text-left font-semibold text-foreground last:border-r-0"
          {...props}
        >
          {children}
        </th>
      );
    },
    td({ children, ...props }) {
      return (
        <td
          className="border-r border-border/70 px-3 py-2 align-top text-foreground/90 last:border-r-0"
          {...props}
        >
          {children}
        </td>
      );
    },
  }), [projectId, scope]);

  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {content}
    </ReactMarkdown>
  );
}
