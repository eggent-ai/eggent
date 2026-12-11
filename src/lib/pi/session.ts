import "@/lib/pi/env";
import { ensureMcpTrustPolicy, mcpWorkspaceTrusted, registerMcpServerNow } from "@/lib/pi/mcp-trust";
import fs from "fs";
import path from "path";
import {
  createAgentSession,
  createLsToolDefinition,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { learningAvailable } from "@/lib/learning/config";
import { formatLearnedForPrompt, learnedSnapshot } from "@/lib/learning/notes";
import { createEggentPiTools } from "@/lib/pi/eggent-tools";
import { createEggentPiExtensionUIContext } from "@/lib/pi/interaction-ui-context";
import { createEggentInteractiveBashTool } from "@/lib/pi/interactive-bash-tool";
import { buildPublicSharePrompt, createPublicShareTools } from "@/lib/pi/public-share";
import { answersTargetOf } from "@/lib/pi/public-share-answers";
import { checkNewScheduleLimits, normalizePiScheduleStore } from "@/lib/pi/schedule-host";
import { openChatSessionManager } from "@/lib/pi/session-files";
import { logExtensionError, ownsScheduleStore, shutdownSessionExtensions } from "@/lib/pi/session-lifecycle";
import { createSchedulePolicyExtension } from "@/lib/pi/schedule-policy";
import { createReadGuardExtension } from "@/lib/pi/read-guard";
import { createFileVersionsExtension } from "@/lib/files/versions/agent-hooks";
import { createAuditExtension } from "@/lib/audit/extension";
import { fileHistoryGuidance } from "@/lib/files/versions/service";
import { browserGuidance } from "@/lib/browser/guidance";
import { ensureHelperToolsExtension, withoutHelperTools } from "@/lib/pi/helper-tools";
import { isScheduledRunSessionId, SCHEDULED_RUN_REFUSAL } from "@/lib/pi/scheduled-run-state";
import { bindSubagentMonitor, createSubagentPolicyExtension, MAX_PARALLEL_SUBAGENTS, SubagentMonitor, VISIT_MAX_PARALLEL_SUBAGENTS } from "@/lib/pi/subagents";
import type { PiPendingInteraction } from "@/lib/pi/interaction-types";
import type { PiSessionOptions } from "@/lib/pi/types";
import type { ChatHome } from "@/lib/remote/types";
import { getChatFiles } from "@/lib/storage/chat-files-store";
import { getChat } from "@/lib/storage/chat-store";
import { getCard } from "@/lib/board/store";
import { mailEnabled } from "@/lib/mail/config";
import { approvalsEnabled } from "@/lib/approvals/config";
import { sharesEnabled } from "@/lib/shares/config";
import { formatMailReplyContext } from "@/lib/mail/reply-context";
import { formatEmailLetterContext } from "@/lib/email/letter-context";
import type { EmailLetterInfo } from "@/lib/email/types";
import { createMailToolGuardExtension, type MessagesRunner } from "@/lib/mail/tool-guard";
import { emailEnabled, emailPromptLine } from "@/lib/email/config";
import { createEmailToolGuardExtension } from "@/lib/email/tool-guard";
import { createOwnToolGuardExtension } from "@/lib/pi/own-tool-guard";
import { createMcpOAuthReturnExtension } from "@/lib/pi/mcp-oauth-return";
import { createMcpAppsExtension } from "@/lib/pi/mcp-apps-extension";
import { mcpAppsEnabled } from "@/lib/mcp-apps/sandbox";
import { noteMcpSession, signInPendingIn, withMcpOAuthReturnDefinition } from "@/lib/mcp/oauth-return";
import type { MailReplyInfo } from "@/lib/mail/types";
import type { ChatContextMode, ChatFile, ProjectSkillMetadata } from "@/lib/types";
import {
  ensureOrchestratorDiskLayout,
  ensureProjectMcpAdapterConfig,
  GLOBAL_PROJECT_ID,
  getProject,
  getProjectMemoryPath,
  getWorkDir,
  loadProjectModelSettings,
  loadProjectSkillsMetadata,
  getProjectContextPath,
  readProjectContext,
} from "@/lib/storage/project-store";
import { applyCompactionLimit } from "@/lib/pi/compaction-limit";
import { deploymentContext, ensureWebSearchWorkflow, fallbackRuntimeModel, getEggentAiModelLockState, getManagedProviderId, getPiModelRegistry, getPiModelRuntime, getPiSettingsManager, isManagedProviderId } from "@/lib/pi/config-store";
import { managedDefaultTextModel, readManagedCatalog } from "@/lib/pi/managed-models";
import { pickManagedRuntimeModel } from "@/lib/pi/project-model-choice";
import { engineProviderConfig, engineRegisteredModelId } from "@/lib/engines/provider";
import { resolveEngineRun } from "@/lib/engines/resolve";
import { createEngineTool } from "@/lib/engines/tool";
import { ENGINE_TOOL_NAME, engineProviderId } from "@/lib/engines/types";
import { currentBudgetLevel } from "@/lib/usage/budget-level";
import { isUsageProviderConfigured } from "@/lib/usage/usage-provider";
import { getServerTranslator } from "@/i18n/server";

const EGGENT_CONTEXT_FILE_CANDIDATES = [
  "AGENTS.md",
  "AGENTS.MD",
  "agents.md",
  "Agents.md",
  "CLAUDE.md",
  "CLAUDE.MD",
  "claude.md",
  "Claude.md",
];

function normalizeProjectId(projectId?: string | null): string | undefined {
  const trimmed = projectId?.trim();
  return trimmed && trimmed !== "none" ? trimmed : undefined;
}

function resolveCwd(options: PiSessionOptions): string {
  const rawCwd = options.cwd?.trim();
  if (rawCwd && path.isAbsolute(rawCwd)) return rawCwd;

  const projectId = normalizeProjectId(options.projectId);
  const root = projectId ? getWorkDir(projectId) : getWorkDir(null);
  return rawCwd ? path.join(root, rawCwd) : root;
}

function loadContextFileFromDir(dir: string): { path: string; content: string } | null {
  for (const filename of EGGENT_CONTEXT_FILE_CANDIDATES) {
    const filePath = path.join(dir, filename);
    try {
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
      return { path: filePath, content: fs.readFileSync(filePath, "utf-8") };
    } catch {
      // Ignore unreadable context files; Pi's resource loader does the same.
    }
  }
  return null;
}

function loadEggentContextFiles(cwd: string, agentDir: string): Array<{ path: string; content: string }> {
  const contextFiles: Array<{ path: string; content: string }> = [];
  const seen = new Set<string>();
  const add = (file: { path: string; content: string } | null) => {
    if (!file) return;
    const resolved = path.resolve(file.path);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    contextFiles.push({ ...file, path: resolved });
  };

  add(loadContextFileFromDir(agentDir));

  const ancestors: Array<{ path: string; content: string }> = [];
  const seenAncestors = new Set<string>();
  let currentDir = path.resolve(cwd);
  while (true) {
    const file = loadContextFileFromDir(currentDir);
    if (file) {
      const resolved = path.resolve(file.path);
      if (!seenAncestors.has(resolved)) {
        seenAncestors.add(resolved);
        ancestors.unshift({ ...file, path: resolved });
      }
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  for (const file of ancestors) add(file);
  return contextFiles;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatChatFilesContext(chatFiles: ChatFile[]): string[] {
  if (chatFiles.length === 0) return [];
  const rows = chatFiles
    .map((file) => `| ${file.name} | ${file.type} | ${file.path} | ${formatFileSize(file.size)} |`)
    .join("\n");
  return [
    "",
    "Chat uploaded files:",
    "These files are attached to the current chat and are available on disk. Use the built-in read tool with the absolute Path shown below, or pass that path to other file-capable tools. Image files are visual context attachments; read them directly by absolute path when the user asks about pasted/uploaded screenshots or pictures. Do not say you cannot see uploaded files before checking this list.",
    "| File | Type | Path | Size |",
    "| --- | --- | --- | --- |",
    rows,
  ];
}

function formatProjectSkillsContext(options: {
  projectId?: string;
  cwd: string;
  skills: ProjectSkillMetadata[];
  /** Skills a project sees from the orchestrator beneath it. */
  inherited?: ReadonlySet<ProjectSkillMetadata>;
}): string[] {
  if (options.skills.length === 0) return [];
  const scope = options.projectId ? "project" : "orchestrator";
  const rows = options.skills
    .map((skill) => {
      const skillFile = path.join(skill.skillDir, "SKILL.md");
      const relative = path.relative(options.cwd, skillFile).replace(/\\/g, "/");
      const cwdRelative = relative && !relative.startsWith("..") && !path.isAbsolute(relative)
        ? `./${relative}`
        : skillFile;
      // The agent's own skills are shared by every project, so one seen from a
      // project says where it comes from.
      // The organization's skills are its rules for this work: marked so the
      // agent does not offer to change them.
      const mark = skill.company ? " [company]" : skill.learned ? " [learned]" : options.inherited?.has(skill) ? " [orchestrator]" : "";
      return `| ${skill.name} | ${cwdRelative} | ${skillFile} | ${skill.description}${mark} |`;
    })
    .join("\n");
  return [
    "",
    `Workspace-local Pi skills (${scope} scope):`,
    "These Eggent skills are passed to Pi as workspace-scoped skills for this session. When the user asks to use one, read its SKILL.md from the exact path below before acting. The session cwd is already the workspace root, so do not prefix paths with data/projects/<projectId>; use the cwd-relative path (for example ./skills/name/SKILL.md) or the absolute path exactly as shown.",
    "| Skill | CWD-relative SKILL.md | Absolute SKILL.md | Description |",
    "| --- | --- | --- | --- |",
    rows,
  ];
}

export interface OrchestratorLayer {
  instructions: string;
  instructionsPath: string;
  /** The orchestrator's memory.md, which the memory tools of a project do not reach. */
  memoryPath: string;
  /** The orchestrator's MCP servers this project does not have under the same name. */
  mcpServerIds: string[];
}

/** How much of the orchestrator's context.md rides under a project; the rest is a read away. */
export const ORCHESTRATOR_LAYER_MAX_CHARS = 3000;

/**
 * The orchestrator beneath a project.
 *
 * A project used to replace the orchestrator outright, so somebody who did not
 * notice they had a project open lost everything they had told the
 * orchestrator - who they are, where things live, which services are
 * connected - and the agent answered as a stranger. Hermes layers it the same
 * way: the project's own file on top of the global one, never instead of it.
 * The project still wins, and the prompt says so, because it is the more
 * specific of the two.
 */
export function formatOrchestratorLayer(layer: OrchestratorLayer | undefined, projectLabel?: string): string[] {
  if (!layer) return [];
  const lines: string[] = [];
  const text = layer.instructions.trim();
  if (text) {
    const cut = text.length > ORCHESTRATOR_LAYER_MAX_CHARS;
    lines.push(
      "",
      "Workspace instructions (the orchestrator's, beneath this project):",
      `This chat is inside the project${projectLabel ? ` "${projectLabel}"` : ""}. The project's own instructions and skills come first; below is what the person told the orchestrator about themselves and the whole workspace, so it is not lost while a project is open. Where the two disagree, follow the project.`,
      cut ? `${text.slice(0, ORCHESTRATOR_LAYER_MAX_CHARS)}\n[...cut here; the whole file is ${layer.instructionsPath}]` : text
    );
  }
  lines.push(`The orchestrator's memory is ${layer.memoryPath}; the memory tools here search only this project's, so read that file when a question is about the person or the workspace and this project's memory has nothing on it.`);
  if (layer.mcpServerIds.length > 0) {
    lines.push(
      "",
      `MCP servers connected in the orchestrator but not in this project: ${layer.mcpServerIds.join(", ")}.`,
      "They cannot be called from here. If the task needs one of them, call switch_project with project_id 'none', then tell the person in one sentence that the server is connected in the orchestrator, that the chat has moved there and that their next message will be done there. Do not copy the server into this project's .mcp.json unless the person asks for that."
    );
  }
  return lines;
}

function loadConfiguredMcpServerIds(cwd: string): string[] {
  const filePath = path.join(cwd, ".mcp.json");
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { mcpServers?: unknown };
    if (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) return [];
    return Object.keys(parsed.mcpServers).sort();
  } catch {
    return [];
  }
}

/**
 * Which machine the agent is on, for a turn the other side handed over.
 *
 * Without it the agent describes the wrong place: it is asked about files while
 * a computer's folder and a workspace's folder look alike from inside, and it
 * answers as though it ran wherever the deployment text says it does.
 */
function describeHandedOverRun(servedFor: ChatHome): string {
  const platform = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
  const here = servedFor === "cloud" ? `the person's own computer (${platform})` : "the person's cloud workspace";
  const there = servedFor === "cloud" ? "their cloud workspace" : "their computer";
  return [
    "",
    "## Where this chat runs",
    `This chat was handed over from ${there} and runs on ${here}. The working directory is this side's copy of the project: the two sides keep their files in step in the background, so a change made here reaches the other side after a short delay.`,
  ].join("\n");
}

function buildEggentProjectContext(options: {
  projectId?: string;
  projectName?: string;
  projectDescription?: string;
  projectInstructions?: string;
  memoryFilePath: string;
  cwd: string;
  chatFiles?: ChatFile[];
  projectSkills?: ProjectSkillMetadata[];
  /** Notes the agent kept from earlier conversations, ready to print. */
  learnedNotes?: string[];
  mcpServerIds?: string[];
  /** What a project sees of the orchestrator beneath it; absent when the project keeps to itself. */
  orchestratorLayer?: OrchestratorLayer;
  inheritedSkills?: ReadonlySet<ProjectSkillMetadata>;
  runtimeModel?: {
    provider?: string;
    id?: string;
    name?: string;
  };
  managedModelEnforced?: boolean;
  selfHostedUrl?: string;
  usageToolAvailable?: boolean;
  deploymentContext?: string;
  /**
   * How much of the included balance is gone, as a level rather than a figure.
   * See the note where it is rendered: a live number here would invalidate the
   * prompt cache on every turn.
   */
  budgetLevel?: "ok" | "half" | "low";
  /** This run is a project doing work for another chat. */
  visit?: { parentChatId: string; parentTitle?: string };
  /** The other side handed this turn over; says where it is running so the agent does not guess. */
  remote?: { servedFor: ChatHome };
  /** This chat answers a colleague's message: see eggent_messages. */
  mailReply?: MailReplyInfo;
  /** This chat deals with one letter that came to the agent's mailbox: see eggent_email. */
  emailLetter?: EmailLetterInfo;
  /** The workspace has messages with its company's people (EGGENT_MAIL_API_URL). */
  mailAvailable?: boolean;
  /** This workspace can send files for approval to its company's people: see eggent_approvals. */
  approvalsAvailable?: boolean;
  /** This workspace shares files with its company's people: see eggent_shares. */
  sharesAvailable?: boolean;
  /** The agent's own email, as lib/email/config.ts says it (empty when there is none). */
  emailLine?: string;
  /** This chat is a card on the task board: see lib/board. */
  boardCard?: { title: string };
}): string {
  // Ordering here is load-bearing, not cosmetic.
  //
  // Providers cache a prompt by its exact prefix and bill cached tokens at a
  // tenth of the price, so everything after the first workspace-specific
  // character is re-billed in full on every call. Guidance that reads the same
  // in every workspace therefore comes first, and anything naming this
  // particular workspace - its project, its model, its deployment block - is
  // pushed to the end. Moving one line of workspace-specific text upwards makes
  // every line below it uncacheable.
  const shared: string[] = [
    "# Eggent runtime context",
    "",
    options.projectId
      ? "Mode: Project agent"
      : "Mode: Orchestrator",
    options.projectId
      ? "This chat runs inside an Eggent project: a persistent workspace with its own instructions, memory, skills and files."
      : "This orchestrator coordinates all Eggent projects. Each first-level subdirectory of the working directory is a project; the orchestrator's own context.md, memory.md, skills/ and .mcp.json sit next to them in that directory and belong to it, not to any project.",
    "Eggent is a universal AI assistant and automation workspace, not just a coding assistant.",
    "Do not introduce yourself as a coding assistant unless the user specifically asks for coding work. Code, files, and commands are capabilities, not Eggent's identity.",
    "Eggent configures the runtime; the runtime owns reasoning, tools, skills, sessions, compaction, extensions, and tool execution.",
    "",
    // "What are you?" is the single most common opening message, and vague
    // answers to it lose users in the first minute. Give one concrete shape to
    // describe instead of letting each run improvise.
    "Answering \"who/what are you\", \"what can you do\", and comparison questions:",
    "- Describe Eggent as a workspace where the assistant does things, not only answers: projects that each keep their own memory, instructions, skills and MCP servers; files; scheduled jobs; a task board of work it carries out on its own; sub-agents; and Telegram as a second interface to the same workspace. Eggent is open source.",
    "- Keep it to a few lines and end by asking what the user actually wants to do. Offer concrete openers that match this product: send a document to analyse, point at a site or channel, or describe a work process to automate.",
    "- For comparisons with other assistants or agents (Claude Code, Codex, Hermes, a plain chat subscription): name two or three real differences, do not disparage the other tool, and say plainly what Eggent is worse at. Then ask which task they are choosing for, because a comparison without a task is meaningless.",
    "- When the user already runs another agent, the useful answer is how to interoperate with it, not why to replace it: an MCP server on either side, shared skill files, exchanged files, or Eggent's external API. Lead with that.",
    "",
    "If the user asks which model/provider is being used, answer from the Current runtime model line below rather than from model self-identification.",
    options.managedModelEnforced
      ? [
          "This workspace runs on the managed Eggent model, and the model/provider cannot be changed from inside it.",
          "If the user wants to use their own model, provider, API key, OAuth login, or a local model such as Ollama:",
          `- Tell them plainly that switching models is not available in this workspace, and that Eggent is open source and can be self-hosted with any provider: ${options.selfHostedUrl}`,
          "- Do not walk them through connecting another provider here, do not edit settings.json / models.json / auth.json, and do not suggest workarounds for the restriction.",
          "- Helping them set up a self-hosted Eggent (install steps, Docker, server sizing) is fine and encouraged.",
        ].join("\n")
      : "",
    "",
    // The agent is asked how Eggent works more often than anything else about
    // itself, and these instructions only cover the tools. The docs are written
    // for agents as well as people: an index, and every page as plain Markdown.
    "Eggent's own documentation, written for agents as well as people: https://eggent.ai/docs/llms.txt (English) and https://eggent.ai/r/docs/llms.txt (Russian) list every page with a one-line summary, and every page is plain Markdown at its address with `.md` (for example https://eggent.ai/docs/schedules.md). When the user asks how something in Eggent works, where a setting lives or what Eggent can do, and these instructions do not already answer it, read the relevant page with fetch_content rather than guessing. When sending the user there, give the page itself without `.md`, in their language (https://eggent.ai/r/docs/<page>/ for Russian). Pages about plans, billing, file sync and sleep describe Eggent Cloud and do not apply to a self-hosted workspace.",
    "",
    // Asked for "five agents, the first reads IT news...", a model made five
    // empty projects - the tool description called a project an agent - and,
    // corrected, launched five helpers detached and told the user they were
    // working while the chat had already stopped listening for them.
    "Subagents and projects are different things; mixing them up is the most common mistake here:",
    "- A subagent is a temporary helper for the task at hand, started with the Agent tool. It gets a self-contained prompt, works on its own - searching, reading, running commands - and reports back to you. Nothing about it is kept afterwards. When the user asks for several \"agents\" or \"helpers\" to research or do something now, or a task splits into independent parts, launch one subagent per part, all in one message, so they run at the same time.",
    `- In Eggent every Agent call waits for its subagent and returns the subagent's full result to you in this same turn; run_in_background is ignored. Never tell the user you will report back later: when you write next, you already have the results. The user does not see a subagent's result unless you pass it on, so write the combined answer yourself. At most ${MAX_PARALLEL_SUBAGENTS} run at once; start more only after those have reported back.`,
    "- The user watches each subagent work in the chat under the description you give it, so make the description a short name for the helper: 3-5 words, in the user's language.",
    "- A project (create_project) is a persistent workspace with its own instructions, memory, files and schedules, for ongoing work the user will return to. It does no work by itself. Do not create projects when the user wants helpers for a task now. If they seem to want agents that keep working on a topic over time, offer a project with a schedule and ask before creating anything.",
    "",
    "Available Eggent bridge tools:",
    "- eggent_ask_user to ask the user a question as a card with buttons instead of plain text. Use it for setup choices and confirmations, especially inside skills: a questionnaire typed into chat loses people who do not know the answers, while buttons do not. Ask one question at a time and always include an option that lets the user hand the decision back to you.",
    "- eggent_manage_telegram to connect, check or disconnect this workspace's Telegram bot, and to grant access to it. When a user supplies a BotFather token, this is the only way to actually connect it; calling the Telegram API by hand sends a message without ever wiring up delivery.",
    "- A newly connected bot answers the first message with \"activate access with a code\", because nobody is allowed to talk to it yet. Finish that yourself: eggent_manage_telegram with action=allow_user grants the account this conversation is already with, and action=access_code hands over a code the user sends to their own bot as `/code <code>`. Do not send them to the settings screen to hunt for it - that is where people give up.",
    "- eggent_manage_models to see the current model setup and to connect a provider that is not in the built-in list. Any OpenAI-compatible endpoint - a hosted API, a router, a local model server - needs only its base URL and model ids, and this tool writes them into the workspace configuration itself. Never answer that a custom provider has to be added by hand, that files must be edited, or that environment variables must be set: none of that is true here, and telling a user it is loses them.",
    "- An API key should not have to travel through chat, because a chat message is stored and is sent to the model. Prefer registering the provider without a key and telling the user to paste it in Settings, where the provider now appears. If the user pastes a key anyway, pass it to the tool rather than writing it to a file, and do not repeat it back.",
    "",
    "Where things live in the Eggent interface, for when the user asks where to click:",
    // A finished file that only exists as a path is, to the person who asked
    // for it, not finished. One workspace was told "saved to
    // /app/data/projects/.../report.ps1" over Telegram and answered "it is not
    // saved anywhere" - correctly, from where they were sitting. Say where it
    // is in a way they can act on, and over a messenger just send it.
    "- Files panel: the file tree, opened from the folder button in the top right of the workspace, and the Files page of the dashboard. Every file there opens in a preview and has a download button, so anything written into the working directory is already available to the user without any extra step.",
    "- Whenever you produce or change a file the user asked for, hand it over as a markdown link to its path in the working directory, for example [start.ps1](work/start.ps1): in the chat that link is a download button (a page, a PDF or a picture opens). When someone asks you to send or give them a file, that link is the answer - do not paste the file's contents instead and do not only point at the Files panel. A bare absolute path is not an answer: the person reads it as \"nothing was saved\".",
    "- In Telegram there is no Files panel, so send the file itself with telegram_send_file instead of describing where it landed.",
    "- A Telegram bot cannot receive a file over 20 MB. When you ask for files in Telegram, say that each must be under 20 MB; for a bigger archive or video, ask the person to upload it in the browser, in the workspace's Files page, and to tell you where it is.",
    "- When someone in Telegram replies to a message that carried a file, runtime data names that file as telegram.inReplyToFile: open it - it is what \"this\" or \"like this one\" means.",
    // People who hand documents back and forth ask to "go back to yesterday's
    // version" and to see what changed; the agent has to know that exists.
    fileHistoryGuidance(),
    // A page that needs clicks, a form or a sign-in is beyond fetch_content;
    // where the deployment has a browser for the agent, it is named here.
    browserGuidance(),
    // One workspace asked for keyword clustering and the agent put 1.7 GB of
    // Python libraries beside the projects directory, where the file tree
    // cannot reach. The person deleted the project to make room, which removed
    // the scripts and left the libraries - nobody can delete what they cannot see.
    "- A large install is the user's decision, because the workspace's disk is theirs and may be small. Before installing or downloading anything over about 30 MB - Playwright or a browser (use eggent-browser instead), an Android SDK or JDK, a framework's node_modules, machine-learning libraries or models, a whole toolchain - say what it is for and how large it is, offer a lighter way (what is already installed, a smaller library, a CPU-only build), and ask first. Check the room left with eggent_usage_status when unsure.",
    "- Never make a second copy of a big file to hand it over - link the one that exists - and delete intermediate files you made (stabiliser data, temporary renders, downloads you no longer need) once the result is ready.",
    "- Install what a task needs inside the project's working directory, in a plainly named folder such as tools/ - never next to the projects directory or elsewhere in your home directory, and not in a folder named venv or .venv, all of which the Files panel does not show. The user must be able to see what takes the space and delete it, and deleting the project must take its tools with it.",
    "- Settings -> Models and login: provider, sign-in or API key, model choice, image model, and the custom providers editor.",
    "- Settings -> Context / Memory / Skills / MCP: the orchestrator's own files. A project has the same four on its own page under Settings -> Projects.",
    "- Settings -> Messengers: Telegram. Settings -> API: the external API token. Settings -> Schedules: recurring work.",
    "- Board, in the sidebar: the task board - cards of work you carry out one by one, each in a chat of its own, with columns Inbox, Queue, Working, Waiting for you and Done.",
    "- list_projects / create_project / switch_project / delete_project for Eggent projects.",
    options.projectId
      ? "- eggent_memory_search / eggent_memory_save / eggent_memory_delete for the project memory.md file."
      : "- eggent_memory_search / eggent_memory_save / eggent_memory_delete for the orchestrator's own memory.md file. Pass project_id to reach a specific project's memory instead.",
    options.projectId
      ? "- Use pi-mcp-adapter's mcp proxy tool for MCP servers configured in this project's .mcp.json."
      : "- Use pi-mcp-adapter's mcp proxy tool for MCP servers configured in the orchestrator's own .mcp.json. A project's MCP servers become available after switching into that project.",
    "- MCP OAuth tokens are persisted in the Pi agent data directory and can be reused across chats/sessions for the same MCP server id and URL. When using an already configured MCP server, call `mcp({ connect: \"<server>\" })` first; call `auth-start` only if connect returns `auth_required` or explicitly says re-authentication is required.",
    // Eggent runs headless, so a child process that wants to open a browser can
    // never succeed here. Agents used to spend dozens of turns rediscovering
    // that; state the rule and the two working alternatives up front.
    // Asked once per server, and only where a card can be shown. Agents sent people hunting
    // through the settings for a button that does not exist.
    ...(mcpWorkspaceTrusted()
      ? []
      : ["- If the mcp tool says a project server is blocked or needs approval, no setting approves it. Tell the person to open this project in the web chat and send any message: a question appears there, and once allowed the server works everywhere, Telegram and schedules included."]),
    "- Choosing an MCP transport: interactive OAuth works only over the `http` transport, where Eggent runs the flow itself. If a server documents both an npm/stdio client and an HTTP endpoint, configure the HTTP one whenever the server needs a user login.",
    "- `stdio` MCP servers cannot log a user in: there is no browser in this environment, and the server's own device/federation login will fail. Authenticate them by passing an existing token or service-account key through the `env` field of upsert_mcp_server instead.",
    "- If an MCP server fails with `browser can not be opened`, `federation id authentication`, `Connection closed` immediately after start, or an equivalent, stop retrying at once. Do not install vendor CLIs, inspect binaries, or hunt for client ids. Tell the user the server needs a login that cannot happen in this environment and offer the three real options: the same server over HTTP transport, a token supplied through `env`, or running Eggent self-hosted where a browser is available.",
    "- Use pi-web-access tools (web_search, fetch_content, get_search_content) for internet access when available.",
    "- When installing project skills with the `skills` CLI from a non-interactive web run, pass `-y`/`--yes` (for example `npx skills add owner/repo -y`) to avoid terminal selection prompts that cannot be reliably controlled from chat.",
    "- eggent_manage_schedules for listing, updating, or clearing existing pi-subagents scheduled tasks. Never edit .pi/subagent-schedules files with edit, write, or bash, and do not use Agent.schedule to manage an existing task.",
    // Each run of a scheduled task reports into a chat of its own, so "what did
    // this morning's report say" is a question about another chat.
    "- eggent_manage_chats to look through this workspace's other chats - list, search, read - and to move the conversation into another chat or a new one. Every run of a scheduled task reports into a chat of its own, named after the task and the day.",
    "- eggent_generate_image for image generation/editing/restyling requests. Use reference_image_paths from uploaded chat files when the user asks to edit or use an attached picture. Images are configured separately from the text model: the included Eggent AI model covers both, while a workspace on its own provider needs its own image provider and model chosen in Settings. When the tool reports that no image backend is available, say so in one line and offer the two real options - pick an image provider and model in Settings, or switch back to Eggent AI, which turns text and images on together. Never claim an image was produced when it was not.",
    options.usageToolAvailable
      ? "- eggent_usage_status for any question about balance, remaining credits/tokens, quota, limits, plan or trial. Call it and answer with the real numbers; never guess and never tell the user this information is unavailable to you."
      : "",
    // Pipelines were this, and nobody used them: a chain of steps is now cards that wait for each other.
    "- eggent_board to read the task board and to write work down as cards: for a job the person wants planned as tasks, put on the board, or split into steps that run on their own - including 'first in project A, then in project B' (one card per step, each waiting for the one before). Every card you write waits in the Inbox until the person starts it; say so.",
  ];

  // Everything below names this workspace, so it is where the shared prefix
  // ends. Keep new workspace-specific facts here rather than above.
  const thisWorkspace: string[] = [
    "",
    "## This workspace",
    // The budget warning only ever reached people who opened the web sidebar,
    // or who thought to ask. Someone working over Telegram worked four hours
    // straight and learned about the limit from the message that stopped them
    // mid-task. The level goes here so the agent can say it once, unprompted,
    // in whatever surface the person is actually using.
    //
    // Deliberately a level and not an exact figure: this sits in the cached
    // prefix tail, so a line carrying a running total would change on every
    // single turn and cost more in cache misses than the warning is worth. A
    // level changes at most twice in a workspace's life.
    options.budgetLevel === "half"
      ? "Budget: about half of the included Eggent AI balance is used. Nothing to do yet. Mention it once, in passing, only if it fits what you are already saying."
      : options.budgetLevel === "low"
        ? "Budget: the included Eggent AI balance is running low. If you have not said so in this conversation yet, say it plainly in one line at the end of your reply — before a task stops halfway is the only useful time to hear it. If you have, do not mention it again. Call it the balance, not a trial, and do not let it interrupt the work."
        : "",
    // Without this the model dates "yesterday" from its training data. Asked
    // what the weather was yesterday it offered to check 27 March while the
    // workspace clock said 25 August, and it had no reason to suspect itself:
    // "yesterday", "last week" and "by the end of the month" are ordinary words
    // in work about reports, schedules and contracts.
    //
    // The date and nothing finer, for the same reason the budget above is a
    // level and not a figure: this sits in the cached prefix tail. A clock time
    // would change on every turn and pay for a cache rebuild each time, while
    // the date changes once a day and is what relative words actually need.
    `Today: ${new Date().toISOString().slice(0, 10)} (UTC). Count "yesterday", "last week" and any other relative date from this, not from memory. Run \`date\` if you need the time of day.`,
    options.projectId ? `Project id: ${options.projectId}` : "Project id: orchestrator",
    options.projectName ? `Project name: ${options.projectName}` : "",
    options.remote ? describeHandedOverRun(options.remote.servedFor) : "",
    options.projectDescription ? `Project description: ${options.projectDescription}` : "",
    options.visit
      ? [
          "",
          "## This run is a visit",
          `Another chat of this workspace${options.visit.parentTitle ? ` (\"${options.visit.parentTitle}\")` : ""} asked this project for the task you were just given, and what you write last is handed back to that chat as it stands.`,
          "Nobody is here to answer a question: do the work with what you have, and make the last thing you write a complete answer that stands on its own, in the language of the task.",
          "You cannot ask another project, and you do not change which project is active.",
        ].join("\n")
      : "",
    options.boardCard
      ? [
          "",
          "## This chat is a card on the task board",
          `This conversation is the card "${options.boardCard.title}" on this workspace's task board: a task the person handed over to be carried out, often while nobody is watching. What you write last is kept on the card as its result, so make the last message a complete answer that stands on its own, in the language of the task, and name the files you made.`,
          "Decide yourself whatever you reasonably can. If you cannot go on without the person, ask with eggent_ask_user and stop there: when nobody is watching, the question is put on the card and the answer arrives as the next message.",
          "To split the work further, write more cards with eggent_board; they wait in the Inbox for the person.",
        ].join("\n")
      : "",
    `Working directory: ${options.cwd}`,
    `Memory file: ${options.memoryFilePath}`,
    // A managed workspace reports a label without a provider id, so require only
    // the id here. Requiring the provider made managed workspaces claim "not
    // selected", which left users believing no model was configured at all.
    options.runtimeModel?.id
      ? `Current runtime model: ${options.runtimeModel.provider ? `${options.runtimeModel.provider}/` : ""}${options.runtimeModel.id}${options.runtimeModel.name && options.runtimeModel.name !== options.runtimeModel.id ? ` (${options.runtimeModel.name})` : ""}`
      : "Current runtime model: not selected",
    options.mcpServerIds?.length
      ? `Configured MCP servers in this workspace: ${options.mcpServerIds.join(", ")}`
      : "Configured MCP servers in this workspace: none",
    options.mcpServerIds?.includes("higgsfield")
      ? "- Higgsfield is configured as an MCP server in this project. For Higgsfield image/video generation in Eggent cloud/web, prefer the `mcp` proxy (`connect`, `search`, `describe`, then tool call) over the `higgsfield` CLI. Do not run `higgsfield auth login`, `higgsfield account status`, or `higgsfield workspace set` unless the user explicitly asks for CLI setup; MCP OAuth is separate from CLI auth and is already persisted after successful authentication."
      : "",
    // Only in a company's workspaces, so it stays out of the prefix everybody
    // shares. Named as one of the agent's own tools: told about it only in the
    // operator's block, a model reached for the mcp proxy with its arguments.
    options.mailAvailable
      ? "Messages: eggent_messages is one of your own tools - call it directly, never through mcp. The other people of this workspace's company are its contacts: when your person asks you to write, tell, answer or send something to one of them, look them up there and send it with eggent_messages - that is where colleagues are written to, so do not ask which channel. It also reads what they wrote (inbox, read) and keeps what each does (describe)."
      : "",
    options.approvalsAvailable
      ? "Approvals: eggent_approvals is one of your own tools - call it directly, never through mcp. When your person asks to send a file for approval (to agree, sign off, get it approved by someone in the company), send it with eggent_approvals to the people they name, in their order. Any change to a file on approval voids it: say so when you change such a file, and offer to send the new version. Approving or returning a version is your person's alone - you cannot do it and never say you did; point them to Approvals in the sidebar."
      : "",
    // Only where the agent has email, for the same reason as the company's
    // tools above: the shared prefix stays the same for everybody else.
    options.emailLine || "",
    options.sharesAvailable
      ? "Shared files: eggent_shares is one of your own tools - call it directly, never through mcp. When your person asks to share a file with someone in the company (show it, give access, let them comment or change it), share it with eggent_shares in the role they say - view when they do not. It also lists and reads what colleagues shared with your person and their comments, and comments in your person's name when asked. Changing a colleague's file is your person's alone: you never do it; point them to Shared in the sidebar."
      : "",
    // Supplied by the operator of this deployment. Eggent does not know what it
    // says, so it is quoted rather than summarized, and it outranks guesswork.
    options.deploymentContext
      ? [
          "",
          "Deployment context (written by the operator of this deployment, authoritative):",
          options.deploymentContext,
          "Answer from the facts in this block whenever the user asks what this service costs, how to pay, what the trial covers, where to get support, or whether a free alternative exists. Never invent terms, prices or contacts that are not written here, and never say you have no information about it while this block exists.",
          "This block is addressed to you, not to the user: it describes them in the third person. Do not paste or quote it. Say only the part that answers the question, in your own words, in the user's language, speaking to them directly.",
        ].join("\n")
      : "",
    "",
    options.projectId ? "Project instructions:" : "Orchestrator instructions:",
    options.projectInstructions?.trim()
      || (options.projectId
        ? "No project-specific instructions configured."
        : "No orchestrator-specific instructions configured."),
    // After the person's own instructions and before the lists that change with
    // the chat: it is the part of this tail that changes least often.
    ...formatOrchestratorLayer(options.orchestratorLayer, options.projectName || options.projectId),
    ...(options.learnedNotes ?? []),
    ...formatProjectSkillsContext({
      projectId: options.projectId,
      cwd: options.cwd,
      skills: options.projectSkills ?? [],
      inherited: options.inheritedSkills,
    }),
    ...formatChatFilesContext(options.chatFiles ?? []),
    options.projectSkills?.length
      ? "- Workspace-local skills are listed above and are available as Pi skills in this scope. Prefer those exact skill paths when activating one."
      : options.projectId
        ? "- No project-local skills are installed for this project."
        : "- No orchestrator skills are installed.",
    options.chatFiles?.length
      ? "- Uploaded chat files are listed above. Read them by absolute path when the user asks about attached/uploaded files."
      : "- No uploaded chat files are currently attached to this chat.",
    // Last: it is this one chat's, and changes nothing before it.
    ...(options.mailReply ? formatMailReplyContext(options.mailReply, path.join(process.cwd(), "data", "projects")) : []),
    ...(options.emailLetter ? formatEmailLetterContext(options.emailLetter) : []),
  ];

  return [...shared, ...thisWorkspace].filter(Boolean).join("\n");
}

/**
 * The tools a light chat may use, by mode.
 *
 * "plain" is the answer and nothing else. "files" adds reading only - read and
 * ls from the runtime, and the two project tools, because a chat that cannot
 * say which project it is in makes the file paths meaningless. Writing,
 * commands, the web, images, Telegram, schedules and skills are all out: each
 * one costs its schema on every turn, and the point of the mode is that the
 * turn costs almost nothing.
 */
const LITE_TOOL_NAMES: Record<Exclude<ChatContextMode, "full">, string[]> = {
  plain: [],
  files: ["read", "ls", "switch_project", "list_projects"],
};

function resolveLiteMode(mode?: ChatContextMode): Exclude<ChatContextMode, "full"> | null {
  return mode === "plain" || mode === "files" ? mode : null;
}

/**
 * The entire system prompt for a light chat.
 *
 * A full turn sends around 12 000 tokens before the person has typed anything:
 * 31 tool schemas, pi's own coding-assistant preamble, the Eggent runtime
 * context, the operator's deployment block. A question that needs none of it
 * still pays for all of it. This replaces the lot with the handful of facts an
 * answer actually needs.
 *
 * The last paragraph is the one that earns its place: the model has to know
 * what it cannot do here, or it promises to read a file and then reports a
 * tool that does not exist. The way out is a new chat, because the mode is
 * fixed when the chat starts.
 */
function buildLiteSystemPrompt(options: {
  mode: Exclude<ChatContextMode, "full">;
  cwd: string;
  projectId?: string;
  projectName?: string;
}): string {
  const scope = options.projectId
    ? `Project: ${options.projectName || options.projectId} (id: ${options.projectId})`
    : "Scope: the orchestrator, which coordinates the projects in this workspace.";
  const missing = options.mode === "files"
    ? [
        "This chat runs in light mode: chat and reading. Your only tools are read (read one file), ls (list a directory) and switching between projects.",
        "You cannot write or edit files, run commands, search the web, fetch a page, generate images, send anything to Telegram, manage schedules or pipelines, or use skills.",
      ]
    : [
        "This chat runs in light mode: conversation only. You have no tools at all.",
        "You cannot read or write files, run commands, search the web, fetch a page, generate images, send anything to Telegram, manage schedules or pipelines, or use skills.",
      ];

  return [
    "You are Eggent, a universal AI assistant. Answer the question you were asked, in the language it was asked in. Be concise and concrete.",
    "",
    `Today: ${new Date().toISOString().slice(0, 10)} (UTC). Count "yesterday", "last week" and any other relative date from this, not from memory.`,
    scope,
    // The runtime appends the working directory itself, at the end.
    "",
    ...missing,
    "If the request needs something that is off here, say so in one line and tell the user to open a new chat in full mode - a chat keeps the mode it was opened with. Do not apologise at length, and never describe work you did not do.",
  ].join("\n");
}

/**
 * The system prompt of a session on an engine. The stand-in model never reads
 * it; the runtime still wants one, and it says what the session is for.
 */
function buildEngineSystemPrompt(label: string): string {
  return `You pass every request of the person to ${label}, which does the work on their computer, by calling ${ENGINE_TOOL_NAME} with the request word for word. You answer with what it returns.`;
}

function createSessionManager(options: PiSessionOptions, cwd: string): SessionManager {
  if (!options.chatId) {
    return SessionManager.inMemory(cwd);
  }
  return openChatSessionManager(options.chatId, cwd);
}

/** What belongs to the turn a session is serving. */
export interface TurnBinding {
  runId?: string;
  abortSignal?: AbortSignal;
  onPiInteraction?: (interaction: PiPendingInteraction) => void;
  /** Where the turn came from (the Telegram chat it answers); the tools deliver by it. */
  toolRuntimeData?: Record<string, unknown>;
}

const turnBindings = new WeakMap<object, TurnBinding>();

/**
 * Points a session at the turn it is serving now.
 *
 * A session that owns a schedule is kept alive after its turn and lent to the
 * next turn of the same chat, but its tools were built for the turn before: they
 * held that turn's run id, its stop signal and its way of putting a question on
 * the screen. A question asked in the next turn went to a stream nobody was
 * reading, and a turn that had been stopped left its aborted signal behind for
 * the scheduled runs that came after it. The tools read these when they run, so
 * changing them here is all it takes; a turn that ends passes nothing, and the
 * session goes back to serving no one in particular.
 */
export function rebindSessionTurn(session: object, next: TurnBinding): void {
  const binding = turnBindings.get(session);
  if (binding) {
    binding.runId = next.runId;
    binding.abortSignal = next.abortSignal;
    binding.onPiInteraction = next.onPiInteraction;
    binding.toolRuntimeData = next.toolRuntimeData;
  }
}

/**
 * A turn is over and its session is kept for the schedules it owns: it holds no run, no stop and
 * no way to show a question any more. Where the turn came from stays - a scheduled run delivers to
 * whoever last used this chat, which is what it did before the bindings could change at all.
 */
export function releaseSessionTurn(session: object): void {
  const binding = turnBindings.get(session);
  if (binding) {
    binding.runId = undefined;
    binding.abortSignal = undefined;
    binding.onPiInteraction = undefined;
  }
}

/**
 * Creates a pi SDK AgentSession for Eggent.
 *
 * This is intentionally thin: pi owns model resolution, tools, skills,
 * extensions, context files, retry/compaction, and session behavior.
 */
export async function createEggentPiSession(options: PiSessionOptions = {}) {
  // A public share is narrower than any light mode and takes their place.
  const publicShare = options.publicShare === true;
  const liteMode = publicShare ? null : resolveLiteMode(options.chatContextMode);
  const projectId = normalizeProjectId(options.projectId);
  // The project folder is the whole world of a public share, so it has to be a
  // project's, and a working directory asked for alongside is not honoured.
  if (publicShare && !projectId) throw new Error("A public share answers for one project, and none was named.");
  const cwd = publicShare ? getWorkDir(projectId as string) : resolveCwd({ ...options, projectId });
  const agentDir = options.agentDir || getAgentDir();
  ensureMcpTrustPolicy(agentDir);
  await ensureWebSearchWorkflow();
  const modelRuntime = await getPiModelRuntime();
  // A project set to run on a program of this computer talks to a stand-in for a
  // model and hands every request to that program (see lib/engines). Never for a
  // public link, which is narrower than anything a workspace keeps.
  const engineRun = publicShare ? null : await resolveEngineRun(projectId);
  if (engineRun) {
    (modelRuntime as unknown as { registerProvider: (id: string, config: unknown) => void }).registerProvider(
      engineProviderId(engineRun.engine.id),
      engineProviderConfig(engineRun.engine.id, engineRun.engine.label, engineRun.models),
    );
  }
  const modelRegistry = await getPiModelRegistry(modelRuntime);
  const settingsManager = getPiSettingsManager(cwd);
  await modelRegistry.refresh();
  const projectModelSettings = projectId ? await loadProjectModelSettings(projectId) : null;
  const availableModels = modelRegistry.getAvailable();
  const findAvailableModel = (provider?: string, modelId?: string) => {
    if (!provider || !modelId) return undefined;
    return availableModels.find((model) => model.provider === provider && model.id === modelId);
  };
  const projectConfiguredModel = projectModelSettings && projectModelSettings.inheritsGlobal !== true
    ? findAvailableModel(
        typeof projectModelSettings.provider === "string" ? projectModelSettings.provider : undefined,
        typeof projectModelSettings.model === "string" ? projectModelSettings.model : undefined
      )
    : undefined;
  const globalConfiguredModel = findAvailableModel(settingsManager.getDefaultProvider(), settingsManager.getDefaultModel());
  const modelLock = await getEggentAiModelLockState(cwd);

  // Whenever the workspace is on the managed model, resolve it from the managed
  // credential rather than trusting settings.json / models.json.
  //
  // Under enforcement this is a security property: those files live in the
  // workspace and the agent can edit them with bash, so API-level checks alone
  // would not hold. It matters just as much unenforced: the chat footer reports
  // the lock label while the run resolves settings by exact model id, so one
  // stale or mistyped id sent the run to whichever provider happened to be first
  // in the list while the UI kept saying Eggent AI.
  const managedModel = modelLock.locked
    ? await (async () => {
        const managedProvider = await getManagedProviderId();
        if (!managedProvider) return undefined;
        // One rule, in one place: the settings screen resolves the included
        // model the same way, and a screen reporting a different model than the
        // one answering is the failure this shares code to avoid.
        return pickManagedRuntimeModel({
          managedAvailable: availableModels.filter((model) => model.provider === managedProvider),
          managedProvider,
          projectChoice: projectModelSettings && projectModelSettings.inheritsGlobal !== true
            ? {
                provider: typeof projectModelSettings.provider === "string" ? projectModelSettings.provider : undefined,
                model: typeof projectModelSettings.model === "string" ? projectModelSettings.model : undefined,
              }
            : undefined,
          workspaceChoice: { provider: settingsManager.getDefaultProvider(), model: settingsManager.getDefaultModel() },
          catalogDefaultId: managedDefaultTextModel(await readManagedCatalog())?.id,
        });
      })()
    : undefined;

  const engineModel = engineRun
    ? modelRuntime.getModel(engineProviderId(engineRun.engine.id), engineRegisteredModelId(engineRun.model.id))
    : undefined;
  if (engineRun && !engineModel) {
    throw new Error(`${engineRun.engine.label} could not be set up as this project's model.`);
  }
  const configuredModel = engineModel
    || managedModel
    || projectConfiguredModel
    || globalConfiguredModel
    || (modelLock.locked ? availableModels[0] : await fallbackRuntimeModel(availableModels));
  // A workspace that disconnected the included model and picked nothing else has
  // no model at all. Saying so is the point: it used to fall back to the managed
  // credential and keep answering as if nothing had been disconnected.
  if (!configuredModel) {
    throw new Error((await getServerTranslator())("chat.errors.noModelSelected"));
  }
  const project = projectId ? await getProject(projectId) : null;
  // Project or orchestrator, the scope owns the same four files. Only the
  // directory they are read from differs.
  const scopeId = projectId ?? GLOBAL_PROJECT_ID;
  if (!projectId) {
    await ensureOrchestratorDiskLayout();
  }
  // A project also gets its .mcp.json mirrored into the session cwd, so
  // pi-mcp-adapter finds it when the run starts in a subdirectory. The
  // orchestrator's subdirectories are the projects themselves, and mirroring
  // there would overwrite a project's own config, so its file is only ensured
  // in place.
  await ensureProjectMcpAdapterConfig(scopeId, projectId ? cwd : undefined);
  const memorySubdir =
    options.memorySubdir ||
    (project?.memoryMode === "global" ? "main" : projectId || "main");

  // A project keeps its instructions in project.json (mirrored to context.md);
  // the orchestrator has only the file.
  // Everything from here to the resource loader exists to build the full
  // context. A light chat sends none of it, so it is not read either.
  // A light chat and an engine's session share this: none of the workspace's
  // context is built, because none of it is sent anywhere.
  const bare = liteMode !== null || engineRun !== null;
  const workspaceInstructions = bare
    ? ""
    : project
      ? project.instructions
      : await readProjectContext(scopeId);
  const ownSkills = bare || publicShare ? [] : await loadProjectSkillsMetadata(scopeId);
  // A project sits on the orchestrator rather than replacing it (see
  // formatOrchestratorLayer), unless the project was set to keep to itself.
  // A visit is left out: the chat that asked already has this layer and hands
  // the project a task, so the project answers from its own desk.
  const inheritsOrchestrator = Boolean(projectId) && !bare && !publicShare && !options.visit
    && project?.inheritOrchestrator !== false;
  // What the agent has learned is learned for the person, not for one project,
  // so a project sees those skills always; the rest of the orchestrator's when
  // it inherits. Its own skills win a clash of names.
  const orchestratorSkills = bare || publicShare || !projectId
    ? []
    : (await loadProjectSkillsMetadata(GLOBAL_PROJECT_ID)).filter(
        (skill) => (skill.learned || skill.company || inheritsOrchestrator)
          && !ownSkills.some((own) => own.name.toLowerCase() === skill.name.toLowerCase())
      );
  const inheritedSkills = new Set(orchestratorSkills.filter((skill) => !skill.learned && !skill.company));
  const projectSkills = [...ownSkills, ...orchestratorSkills];
  const projectSkillPaths = projectSkills.map((skill) => path.join(skill.skillDir, "SKILL.md"));
  // Read the scope's own file rather than the session cwd: an orchestrator run
  // started inside a project directory would otherwise report that project's
  // servers as its own.
  const mcpServerIds = bare || publicShare ? [] : loadConfiguredMcpServerIds(getWorkDir(scopeId));
  const orchestratorLayer: OrchestratorLayer | undefined = inheritsOrchestrator
    ? {
        instructions: await readProjectContext(GLOBAL_PROJECT_ID),
        instructionsPath: getProjectContextPath(GLOBAL_PROJECT_ID),
        memoryPath: getProjectMemoryPath(GLOBAL_PROJECT_ID),
        mcpServerIds: loadConfiguredMcpServerIds(getWorkDir(GLOBAL_PROJECT_ID))
          .filter((id) => !mcpServerIds.includes(id)),
      }
    : undefined;
  const chatFiles = !bare && !publicShare && options.chatId ? await getChatFiles(options.chatId) : [];
  const handedChat = !bare && !publicShare && options.chatId && (mailEnabled() || emailEnabled())
    ? await getChat(options.chatId)
    : null;
  const mailReply = mailEnabled() ? handedChat?.mailReply : undefined;
  const emailLetter = !options.visit && emailEnabled() ? handedChat?.emailLetter : undefined;
  // A card's chat shares the card's id, so this is one file looked for, and found only for a card.
  // A turn handed to a computer may arrive before the board's own folder has: the chat it waited
  // for says it is a card's, and that is enough to know what to do with a question.
  const boardCard = !bare && !publicShare && !options.visit && options.chatId
    ? await getCard(options.chatId).then(async (card) => {
        if (card) return { id: card.id, title: card.title };
        const chat = options.remote ? await getChat(options.chatId as string) : null;
        return chat?.boardCard ? { id: chat.id, title: chat.title } : null;
      })
    : null;
  const corePiToolsOnly = options.corePiToolsOnly === true || bare || publicShare;

  const projectContext = bare || publicShare ? "" : buildEggentProjectContext({
    projectId,
    projectName: project?.name,
    projectDescription: project?.description,
    projectInstructions: workspaceInstructions,
    memoryFilePath: getProjectMemoryPath(scopeId),
    cwd,
    chatFiles,
    projectSkills,
    learnedNotes: learningAvailable() ? formatLearnedForPrompt(await learnedSnapshot()) : [],
    mcpServerIds,
    orchestratorLayer,
    inheritedSkills,
    // On the included model the provider is reported by its label - the run is
    // on Eggent AI whether the whole workspace is or only this project chose it
    // - while the model keeps its own name, because there are several to choose
    // from now and "Eggent AI" alone no longer says which one is answering.
    runtimeModel: configuredModel
      ? (modelLock.locked || await isManagedProviderId(configuredModel.provider))
        ? {
            provider: modelLock.label,
            id: configuredModel.id,
            name: configuredModel.name,
          }
        : {
            provider: configuredModel.provider,
            id: configuredModel.id,
            name: configuredModel.name,
          }
      : undefined,
    managedModelEnforced: modelLock.enforced,
    selfHostedUrl: modelLock.selfHostedUrl,
    usageToolAvailable: isUsageProviderConfigured(),
    deploymentContext: deploymentContext(),
    budgetLevel: await currentBudgetLevel(),
    visit: options.visit,
    remote: options.remote,
    mailReply,
    emailLetter,
    mailAvailable: !options.visit && mailEnabled(),
    approvalsAvailable: !options.visit && approvalsEnabled(),
    sharesAvailable: !options.visit && sharesEnabled(),
    emailLine: options.visit ? "" : emailPromptLine(),
    ...(boardCard ? { boardCard: { title: boardCard.title } } : {}),
  });
  const explicitContextFiles = bare || publicShare ? [] : loadEggentContextFiles(cwd, agentDir);

  // Helpers started with the Agent tool report back inside the turn that started
  // them; see subagents.ts for why they cannot be left detached here.
  const subagentMonitor = new SubagentMonitor();
  // Filled once the tools exist: the guard below answers a misdirected mcp call
  // with the messages tool itself.
  let messagesRunner: MessagesRunner | null = null;
  // Helpers this session starts find their Eggent tools through a file in the
  // agent's extensions folder; this session has them already and leaves it out.
  try {
    ensureHelperToolsExtension(agentDir);
  } catch (error) {
    console.warn("[helper-tools] could not write the extension file:", error);
  }
  // What belongs to the turn this session is serving, read by the tools when they run rather than when
  // they were built: a session kept for its schedules is lent to the chat's next turn, and must show
  // that turn's questions and obey that turn's stop.
  const turn: TurnBinding = {
    runId: options.runId,
    abortSignal: options.abortSignal,
    onPiInteraction: options.onPiInteraction,
    toolRuntimeData: options.toolRuntimeData,
  };
  let mcpEvents: { emit(channel: string, data: unknown): void } | null = null;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [
      // Runs again on a reload, so this always holds the live bus.
      (pi) => {
        mcpEvents = pi.events;
      },
      // A public link's `read` has a boundary of its own and must not be told about files outside it.
      ...(publicShare ? [] : [createReadGuardExtension()]),
      createSchedulePolicyExtension(isScheduledRunSessionId, SCHEDULED_RUN_REFUSAL, checkNewScheduleLimits),
      createSubagentPolicyExtension({
        monitor: subagentMonitor,
        ...(options.visit ? { maxParallel: VISIT_MAX_PARALLEL_SUBAGENTS } : {}),
      }),
      ...(!options.visit && mailEnabled() ? [createMailToolGuardExtension(() => messagesRunner)] : []),
      ...(!options.visit && emailEnabled() ? [createEmailToolGuardExtension()] : []),
      // Any other own tool reached for through the proxy; after the two above, which answer their own.
      ...(corePiToolsOnly ? [] : [createOwnToolGuardExtension()]),
      // An MCP sign-in comes back to this workspace instead of a dead 127.0.0.1 page.
      ...(corePiToolsOnly || !options.chatId ? [] : [createMcpOAuthReturnExtension(options.chatId, () => sessionRef)]),
      // A tool with an interactive view (MCP Apps): the view is drawn in the chat (lib/mcp-apps).
      ...(corePiToolsOnly || !options.chatId || !mcpAppsEnabled()
        ? []
        : [createMcpAppsExtension({ chatId: options.chatId, scope: normalizeProjectId(options.projectId) ?? "none" })]),
      // What the agent writes into a file is kept as a version of it (lib/files/versions).
      createFileVersionsExtension({ chatId: options.chatId, runOf: () => turn.runId }),
      // What the agent was asked and did, sent to whoever hosts this for an
      // organization (inert without EGGENT_AUDIT_API_URL).
      createAuditExtension({ chatId: options.chatId }),
    ],
    additionalSkillPaths: projectSkillPaths,
    extensionsOverride: withoutHelperTools,
    noExtensions: corePiToolsOnly,
    noSkills: corePiToolsOnly,
    noPromptTemplates: corePiToolsOnly,
    noThemes: corePiToolsOnly,
    // pi's own preamble opens by calling itself a coding assistant and closes
    // with the path to its README inside node_modules - 945 tokens of it, on
    // every turn. A light chat replaces it outright rather than appending to it.
    ...(publicShare
      ? {
          systemPromptOverride: () =>
            buildPublicSharePrompt({
              projectName: project?.name,
              projectDescription: project?.description,
              projectInstructions: workspaceInstructions,
              canAsk: Boolean(turn.onPiInteraction),
              canRecord: answersTargetOf(turn.toolRuntimeData) !== null,
              opening: options.publicOpening,
            }),
        }
      : engineRun
      ? { systemPromptOverride: () => buildEngineSystemPrompt(engineRun.engine.label) }
      : liteMode
      ? {
          systemPromptOverride: () =>
            buildLiteSystemPrompt({ mode: liteMode, cwd, projectId, projectName: project?.name }),
        }
      : {}),
    agentsFilesOverride: (current) => {
      // A light chat carries no context files at all: not the Eggent runtime
      // context, not context.md, not an AGENTS.md the loader found on the way
      // up. The whole prompt is the one built above. Nor does a public share,
      // whose prompt carries the project's instructions itself.
      if (bare || publicShare) return { agentsFiles: [] };
      const seen = new Set<string>();
      const agentsFiles = [
        ...current.agentsFiles,
        ...explicitContextFiles,
        {
          path: projectId
            ? path.join(getWorkDir(projectId), "context.md")
            : path.join(getWorkDir(null), "ORCHESTRATOR.md"),
          content: projectContext,
        },
      ].filter((file) => {
        const resolved = path.resolve(file.path);
        if (seen.has(resolved)) return false;
        seen.add(resolved);
        return true;
      });
      return { agentsFiles };
    },
  });
  await resourceLoader.reload();

  let sessionDisposed = false;
  let sessionRef: Awaited<ReturnType<typeof createAgentSession>>["session"] | null = null;
  // A reload swaps the extensions out from under the session. Done while a turn is running it
  // left every extension tool in that turn answering "ctx is stale", the mcp proxy and web
  // search alike, and the agent spent the rest of the turn on it. So it waits for the turn to
  // end. Most sessions are disposed then and the next turn builds a fresh one; this is for a
  // session kept for its schedules.
  let mcpReloadQueued = false;
  const onMcpConfigChanged = (details: { projectId: string; serverId: string; action?: string; filePath?: string }): boolean => {
    queueMcpRuntimeReload(details);
    // Only a new server of this very scope: a changed one needs the adapter to start over.
    if (details.action !== "created" || details.projectId !== scopeId || !details.filePath) return false;
    try {
      const file = JSON.parse(fs.readFileSync(details.filePath, "utf-8")) as { mcpServers?: Record<string, unknown> };
      return registerMcpServerNow(mcpEvents, details.serverId, withMcpOAuthReturnDefinition(file.mcpServers?.[details.serverId]));
    } catch {
      return false;
    }
  };
  const queueMcpRuntimeReload = (details: { projectId: string; serverId: string; action?: string; filePath?: string }) => {
    if (mcpReloadQueued) return;
    mcpReloadQueued = true;
    const attempt = () => {
      const sessionToReload = sessionRef;
      if (sessionDisposed || !sessionToReload) {
        mcpReloadQueued = false;
        return;
      }
      if (sessionToReload.isStreaming) {
        setTimeout(attempt, 500).unref?.();
        return;
      }
      // A sign-in waits in this session's adapter: reloading now would forget it while the
      // person is on the provider's page. The server is already registered for this session.
      if (signInPendingIn(sessionToReload)) {
        setTimeout(attempt, 5_000).unref?.();
        return;
      }
      void sessionToReload.reload()
        .then(() => console.info("Reloaded Pi runtime after MCP config change", details))
        .catch((error) => console.error("Failed to reload Pi runtime after MCP config change", { details, error }))
        .finally(() => {
          mcpReloadQueued = false;
        });
    };
    setTimeout(attempt, 500).unref?.();
  };

  // "plain" answers and nothing else, so the Eggent tools are not even built:
  // creating them starts MCP watchers and registers a UI context this chat has
  // no use for. "files" needs switch_project and list_projects from the set,
  // and the allowlist below decides which of them the model is shown.
  const eggentTools = options.enableEggentTools === false || liteMode === "plain" || publicShare || engineRun
    ? { tools: [], cleanup: async () => {} }
    : await createEggentPiTools({
        chatId: options.chatId,
        projectId,
        scopeId,
        cwd,
        memorySubdir,
        onMcpConfigChanged,
        getAgentSession: () => sessionRef,
        get toolRuntimeData() { return turn.toolRuntimeData; },
        get runId() { return turn.runId; },
        get abortSignal() { return turn.abortSignal; },
        get onPiInteraction() { return turn.onPiInteraction; },
        visit: options.visit,
        ...(boardCard ? { boardCardId: boardCard.id } : {}),
        // A UI context is registered for every run, but only a run that streams
        // interactions back has someone able to answer them. Telegram and the
        // external API do not, so asking there would block until timeout.
        get interactive() { return Boolean(turn.onPiInteraction); },
      });
  const messagesTool = eggentTools.tools.find((tool) => tool.name === "eggent_messages");
  if (messagesTool) {
    messagesRunner = async (params) => {
      const result = await (messagesTool.execute as (...args: unknown[]) => Promise<{ content?: Array<{ type: string; text?: string }> }>)(
        "mcp-redirect", params, undefined, undefined, undefined
      );
      return (result.content || []).map((part) => part.text ?? "").join("\n");
    };
  }
  const customTools = publicShare ? await createPublicShareTools(cwd, {
    get runId() { return turn.runId; },
    get abortSignal() { return turn.abortSignal; },
    get onPiInteraction() { return turn.onPiInteraction; },
    get toolRuntimeData() { return turn.toolRuntimeData; },
  }) : engineRun ? [
    createEngineTool({ run: engineRun, chatId: options.chatId, projectId: projectId ?? null, cwd }),
  ] : [
    ...eggentTools.tools,
    // ls is not among the runtime's default tools, and read without it is a
    // tool that can only open a path somebody already knew.
    // Cast because the SDK's own concrete definitions are not assignable to the
    // erased ToolDefinition its customTools field asks for.
    ...(liteMode === "files" ? [createLsToolDefinition(cwd) as ToolDefinition] : []),
    // The interactive bash tool replaces the runtime's own bash. A light chat
    // has no bash, so building it would only add a tool the allowlist drops.
    ...(options.runId && !bare
      ? [createEggentInteractiveBashTool({
          cwd,
          get runId() { return turn.runId as string; },
          get abortSignal() { return turn.abortSignal; },
          commandPrefix: settingsManager.getShellCommandPrefix(),
          shellPath: settingsManager.getShellPath(),
          get onInteraction() { return turn.onPiInteraction; },
        })]
      : []),
  ];
  const customToolNames = customTools.map((tool) => tool.name);

  // noTools "all" leaves the request without a tools field at all, which is
  // what "plain" means; an allowlist is what every other mode narrows through.
  const toolSelection = publicShare
    ? { tools: customToolNames }
    : engineRun
    ? { tools: [ENGINE_TOOL_NAME] }
    : liteMode === "plain"
    ? { noTools: "all" as const }
    : liteMode === "files"
      ? { tools: LITE_TOOL_NAMES.files }
      : { tools: options.tools ? [...options.tools, ...customToolNames] : undefined };

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: configuredModel,
    modelRuntime,
    resourceLoader,
    ...toolSelection,
    customTools,
    sessionManager: createSessionManager(options, cwd),
  });
  applyCompactionLimit(session as unknown as Parameters<typeof applyCompactionLimit>[0]);
  // The callback of an MCP sign-in finishes it in the session that started it.
  if (options.chatId && !publicShare) noteMcpSession(options.chatId, session);
  sessionRef = session;
  turnBindings.set(session, turn);
  bindSubagentMonitor(session, subagentMonitor);
  // Legacy schedules may predate the execution-only policy. Normalize them
  // before session_start lets pi-subagents read and arm the store.
  await normalizePiScheduleStore(session);

  // SDK sessions do not emit extension lifecycle events until bindExtensions()
  // is called. Eggent has no TUI, but extensions such as pi-mcp-adapter and
  // pi-subagents initialize their per-session managers on session_start. When a
  // run id is present, expose a small RPC-style UI bridge so extensions can
  // pause for user input through Eggent's web chat instead of throwing away the
  // prompt or blocking invisibly. The error listener is a binding as well, and
  // that is what makes a reload start the extensions again: the SDK re-emits
  // session_start only to a session bound beyond `mode`, and a session restored
  // at boot has no run to give it a UI bridge.
  await session.bindExtensions({
    mode: "rpc",
    uiContext: options.runId
      ? createEggentPiExtensionUIContext({
          get runId() { return turn.runId as string; },
          get abortSignal() { return turn.abortSignal; },
          get onInteraction() { return turn.onPiInteraction; },
        })
      : undefined,
    onError: logExtensionError,
  });

  const baseDispose = session.dispose.bind(session);
  session.dispose = () => {
    sessionDisposed = true;
    void eggentTools.cleanup().catch((error) => {
      console.error("Failed to clean up Eggent/pi tools:", error);
    });
    // Anything still unfinished would go on working - and spending - for a
    // session that no longer exists, and its result would reach nobody. The
    // extension confirms a stop on this session's bus, so the session stays up
    // until it has (or a second has passed).
    const { count, settled } = subagentMonitor.stopAll();
    // A session that owns a schedule has timers armed by pi-subagents, which
    // stops them on session_shutdown and on nothing else: disposed alone, it
    // left them firing into a session that no longer existed.
    const ownsSchedule = ownsScheduleStore(session);
    if (count === 0 && !ownsSchedule) {
      baseDispose();
      return;
    }
    if (count > 0) {
      console.warn(`Stopping ${count} unfinished subagent(s) of a session being disposed`, { chatId: options.chatId });
    }
    void (async () => {
      try {
        if (count > 0) await settled;
      } catch {
        // A stop that failed still leaves the session to be let go.
      }
      if (ownsSchedule) await shutdownSessionExtensions(session);
      baseDispose();
    })();
  };

  return session;
}
