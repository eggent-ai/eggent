// ============================================================
// Core type definitions for Eggent
// ============================================================

import type { LearnedNotice } from "@/lib/learning/types";
import type { ProducedGroup } from "@/lib/files/produced";
import type { PiRuntimeStats, SubagentSnapshot } from "@/lib/pi/types";
import type { McpAppRef } from "@/lib/mcp-apps/types";
import type { ChatHome } from "@/lib/remote/types";
import type { MailReplyInfo } from "@/lib/mail/types";
import type { EmailLetterInfo, EmailReplyNotice } from "@/lib/email/types";

// --- Settings ---

export type ChatAuthMethod = "api_key" | "oauth";

export interface ModelConfig {
  provider:
    | "openai"
    | "anthropic"
    | "google"
    | "openrouter"
    | "ollama"
    | "custom"
    | "codex-cli"
    | "gemini-cli";
  model: string;
  apiKey?: string;
  authMethod?: ChatAuthMethod;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface AppSettings {
  chatModel: ModelConfig;
  utilityModel: ModelConfig;
  embeddingsModel: {
    provider: "openai" | "openrouter" | "google" | "ollama" | "custom" | "mock";
    model: string;
    apiKey?: string;
    baseUrl?: string;
    dimensions?: number;
  };
  codeExecution: {
    enabled: boolean;
    timeout: number; // seconds
    maxOutputLength: number; // characters
  };
  memory: {
    enabled: boolean;
    similarityThreshold: number; // 0-1
    maxResults: number;
    chunkSize: number; // characters per chunk for knowledge ingestion
  };
  search: {
    enabled: boolean;
    provider: "auto" | "duckduckgo" | "searxng" | "tavily" | "none";
    apiKey?: string;
    baseUrl?: string;
  };
  general: {
    darkMode: boolean;
    language: string;
  };
  /** Whether the agent keeps notes and skills from what it is told and does. On unless false. */
  learning?: {
    enabled: boolean;
  };
  /** Whether every change to a file in a project is kept as a version. On unless false. */
  fileHistory?: {
    enabled: boolean;
  };
  auth: {
    enabled: boolean;
    username: string;
    passwordHash: string;
    mustChangeCredentials: boolean;
    /** Seconds: a session issued earlier is refused (see lib/auth/session-floor.ts). */
    sessionsValidAfter?: number;
  };
}

// --- Chat ---

export type MessageRole = "user" | "assistant" | "system" | "tool";

export type ChatMessagePart =
  | { type: "text"; text: string }
  | {
      type: "tool";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      output?: unknown;
      status?: "running" | "completed" | "error";
      /** For an Agent call: the helper's progress as it last stood. */
      subagent?: SubagentSnapshot;
      /** For an MCP tool with an interactive view: the view the chat draws (lib/mcp-apps). */
      mcpApp?: McpAppRef;
    };

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  toolName?: string;
  toolCallId?: string;
  toolResult?: unknown;
  toolCalls?: Array<{
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
  }>;
  /** Ordered assistant timeline for web UI: text → tool → text. Plain content stays for API/Telegram. */
  parts?: ChatMessagePart[];
  attachments?: Attachment[];
  piRuntimeStats?: PiRuntimeStats;
  /** Written while the turn waits on a question; replaced when the turn ends. */
  inProgress?: boolean;
  /** A shared project's first message, put in before the guest wrote (lib/external/guest-turn.ts). */
  opening?: boolean;
  /** What the agent saved after this answer, once it had looked back over it. */
  learned?: LearnedNotice;
  /** The files this turn made, for the row under the answer: see files/produced.ts. */
  files?: ProducedGroup[];
  /** Said to a turn that was already working, rather than starting one: see lib/pi/steer.ts. */
  steer?: ChatSteerInfo;
  /** Replies that came to letters the agent sent from this chat: see lib/email/notice.ts. */
  emailReplies?: EmailReplyNotice[];
  /** A live voice call held in this chat, with what was said: see lib/voice. */
  voiceCall?: VoiceCallRecord;
}

/** A voice call with the agent, as it stands in the chat once it is over. */
export interface VoiceCallRecord {
  seconds: number;
  transcript: Array<{ role: "user" | "agent"; text: string }>;
  /** Tasks the call handed to the agent, in order. */
  delegated?: string[];
}

/**
 * Where a message said in the middle of a turn has got to.
 *
 * It is written down the moment it is sent, and moved to where the agent read
 * it once the agent has: between the part of the answer that came before and
 * the part that came after. One the turn never got to read stays where it was,
 * marked, with a way to send it again.
 */
export interface ChatSteerInfo {
  /** The turn it was said to. */
  runId: string;
  state: "queued" | "delivered" | "undelivered";
  deliveredAt?: string;
}

export interface Attachment {
  name: string;
  type: string;
  url?: string;
  path?: string;
}

/**
 * How much of the workspace a chat carries into every request.
 *
 * "full" is everything - tool schemas, skills, the runtime context, the
 * operator's deployment block - and costs about 12 000 tokens before the
 * person has typed anything. The two light modes replace all of it with a few
 * lines and either no tools at all or reading only, which is ~200 and ~650
 * tokens. Fixed when the chat starts: the mode decides the cached prefix, and
 * a history full of calls to tools that are no longer offered is not worth the
 * trouble it causes at the provider.
 */
export type ChatContextMode = "full" | "plain" | "files";

export interface Chat {
  id: string;
  title: string;
  projectId?: string;
  /** Absent on every chat made before light modes existed, and read as "full". */
  contextMode?: ChatContextMode;
  /** Set on a chat a scheduled task wrote its report into. */
  scheduledRun?: ScheduledRunInfo;
  /** Set on a chat a project was asked to work in, from another chat: see eggent_ask_project. */
  visit?: ProjectVisitInfo;
  /**
   * Where this chat runs when it should not simply run wherever it is typed in:
   * the workspace or one paired computer. Absent on every chat that has never
   * been switched, and then it runs where the message was written.
   */
  home?: ChatHome;
  /** Set on a chat opened to answer a colleague's message: see lib/mail. */
  mailReply?: MailReplyInfo;
  /** This chat deals with one letter from outside: see lib/email/letter-context.ts. */
  emailLetter?: EmailLetterInfo;
  /** This chat is a card on the task board, whose id it shares: see lib/board. */
  boardCard?: boolean;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Which scheduled task wrote a chat, and where that task was set up.
 *
 * Each run reports into a chat of its own - one per task and day - rather than
 * into the chat the task was created in, so answering a report continues that
 * report instead of a conversation from weeks ago.
 */
export interface ScheduledRunInfo {
  jobId?: string;
  jobName: string;
  ownerChatId: string;
  /** The UTC day the runs in this chat belong to, YYYY-MM-DD. */
  day: string;
}

/**
 * Where a visit to a project came from.
 *
 * Writing `@project do this` in one chat has that project do the work in a chat
 * of its own - one per conversation and project, so asking it again continues
 * what it did - and the answer comes back to where the question was asked.
 */
export interface ProjectVisitInfo {
  fromChatId: string;
  fromTitle?: string;
}

export interface ChatListItem {
  id: string;
  title: string;
  projectId?: string;
  contextMode?: ChatContextMode;
  /** The scheduled task that wrote this chat, when one did. */
  scheduledJob?: string;
  /** The title of the chat that asked this project, when this chat is a visit. */
  visitFrom?: string;
  /** Where the chat runs, when it has been switched to a place of its own. */
  home?: ChatHome;
  /** Who this chat answers, when it was opened to answer a colleague's message. */
  mailReplyTo?: string;
  /** The chat is a card on the task board. */
  boardCard?: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

/** File uploaded to a specific chat session */
export interface ChatFile {
  name: string;
  path: string;       // full absolute path
  size: number;
  type: string;       // MIME type or extension
  uploadedAt: string;
}

// --- Projects ---

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  memoryMode: "global" | "isolated";
  /**
   * false keeps the project to itself: its chats do not see the orchestrator's
   * instructions, skills or MCP servers beneath its own. Unset means they do.
   */
  inheritOrchestrator?: boolean;
  /** Set when the project is an AI employee hired from a bundled skill: the skill's employee id. */
  employee?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Project Skill (Agent Skills spec: https://agentskills.io/specification).
 * Each skill is a directory under data/projects/<projectId>/skills/<skill-name>/ with SKILL.md.
 */
export interface ProjectSkill {
  /** Matches directory name; lowercase, hyphens, 1–64 chars */
  name: string;
  /** What the skill does and when to use it; 1–1024 chars */
  description: string;
  /** Markdown body of SKILL.md (instructions) */
  body: string;
  /** Optional fields from frontmatter */
  license?: string;
  compatibility?: string;
  /** Path to skill directory (for references/scripts/assets) */
  skillDir: string;
}

/** Skill metadata only (for system prompt; full body loaded on activate). */
export interface ProjectSkillMetadata {
  name: string;
  description: string;
  skillDir: string;
  /** Written by the agent itself rather than installed or made by the person. */
  learned?: boolean;
  /** Given by the person's organization and kept in step by it: not theirs, or the agent's, to change. */
  company?: boolean;
}

// --- Memory ---

export interface MemoryEntry {
  id: string;
  text: string;
  area: "main" | "fragments" | "solutions" | "instruments";
  metadata: Record<string, unknown>;
  score?: number;
  createdAt: string;
}

export interface VectorDocument {
  id: string;
  text: string;
  embedding: number[];
  metadata: Record<string, unknown>;
}

// --- Knowledge ---

export interface KnowledgeFile {
  path: string;
  name: string;
  type: string;
  size: number;
  checksum: string;
  state: "new" | "original" | "changed" | "removed";
  documentIds: string[];
}

// --- Agent ---

export interface AgentConfig {
  chatModel: ModelConfig;
  utilityModel: ModelConfig;
  embeddingsModel: AppSettings["embeddingsModel"];
  memorySubdir: string;
  knowledgeSubdirs: string[];
  projectId?: string;
}

export interface ToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  success: boolean;
  output: string;
  breakLoop?: boolean;
}

// --- Code Execution ---

export interface ShellSession {
  id: number;
  pid?: number;
  isRunning: boolean;
  lastOutput: string;
}

export interface CodeExecutionResult {
  output: string;
  exitCode?: number;
  error?: string;
}

// --- MCP (Model Context Protocol) ---

/** Normalized project MCP config (after parsing). */
export interface ProjectMcpConfig {
  servers: McpServerConfig[];
}

export type McpServerConfig =
  | McpServerConfigStdio
  | McpServerConfigHttp;

export interface McpServerConfigStdio {
  id: string;
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpServerConfigHttp {
  id: string;
  transport: "http";
  url: string;
  headers?: Record<string, string>;
}

/**
 * Cursor-compatible format for data/projects/<projectId>/.mcp.json.
 * Key = server id; value with `command` = stdio, with `url` = http.
 * @see https://docs.cursor.com/context/model-context-protocol
 */
export interface McpServersFileCursor {
  mcpServers: Record<
    string,
    | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
    | { url: string; headers?: Record<string, string> }
  >;
}

// --- API ---

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}
