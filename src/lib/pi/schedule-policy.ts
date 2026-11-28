import path from "path";
import { Cron } from "croner";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export const SCHEDULE_EXECUTION_MARKER = "[Eggent scheduled execution]";

// A run is a helper that starts from nothing: it does not know today's date
// (a morning brief once searched for yesterday and headed itself with
// yesterday), and it spent a turn of its few reading the skill the task was
// written from. What it answers last is what the person is sent.
const SCHEDULE_EXECUTION_DIRECTIVE = [
  SCHEDULE_EXECUTION_MARKER,
  "This schedule has already fired.",
  "Do not create, edit, update, or reschedule scheduled tasks.",
  "Execute the requested work now.",
  "Ignore schedule or timing wording in the stored task; it is context, not a request to configure another schedule.",
  "First learn today's date (run `date`); \"today\", \"the last 24 hours\" and any date you write mean that date, not one found in earlier notes.",
  "The work below is complete as written; do not open skill files to look for more.",
  "Your final answer is what the person receives: make it the finished result itself, not a description of what you did.",
].join("\n");
const SCHEDULED_WORK_SEPARATOR = "\n\nScheduled work:\n";

const SCHEDULE_STORE_SEGMENT = "/.pi/subagent-schedules";
const SCHEDULE_GUARD_REASON =
  "Schedule stores are managed by Eggent. Use eggent_manage_schedules with list, update, or clear instead of editing .pi/subagent-schedules directly.";

export function detectSchedule(schedule: string): {
  schedule: string;
  scheduleType: "cron" | "once" | "interval";
  intervalMs?: number;
  nextRun?: string;
} {
  const value = schedule.trim();
  if (!value) throw new Error("schedule is required");

  const relative = value.match(/^\+(\d+)(s|m|h|d)$/);
  if (relative) {
    const multiplier = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as "s" | "m" | "h" | "d"];
    const nextRun = new Date(Date.now() + Number.parseInt(relative[1], 10) * multiplier).toISOString();
    return { schedule: nextRun, scheduleType: "once", nextRun };
  }

  const interval = value.match(/^(\d+)(s|m|h|d)$/);
  if (interval) {
    const multiplier = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[interval[2] as "s" | "m" | "h" | "d"];
    const intervalMs = Number.parseInt(interval[1], 10) * multiplier;
    return {
      schedule: value,
      scheduleType: "interval",
      intervalMs,
      nextRun: new Date(Date.now() + intervalMs).toISOString(),
    };
  }

  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const target = new Date(value);
    if (Number.isNaN(target.getTime())) throw new Error(`Invalid scheduled timestamp: ${value}`);
    if (target.getTime() <= Date.now()) throw new Error(`Scheduled time ${target.toISOString()} is in the past`);
    return { schedule: target.toISOString(), scheduleType: "once", nextRun: target.toISOString() };
  }

  if (value.split(/\s+/).length !== 6) {
    throw new Error("Cron schedules must use 6 fields: second minute hour day-of-month month day-of-week");
  }

  const cron = new Cron(value, { paused: true });
  try {
    return { schedule: value, scheduleType: "cron", nextRun: cron.nextRun()?.toISOString() };
  } finally {
    cron.stop();
  }
}

export function withScheduleExecutionDirective(prompt: string): string {
  const trimmed = prompt.trim();
  if (trimmed.startsWith(SCHEDULE_EXECUTION_MARKER)) {
    // A task stored under an older directive gets the current one, so what is
    // learned about runs reaches the tasks people already have. Only the
    // header is replaced; a prompt without the separator is not ours to cut.
    const at = trimmed.indexOf(SCHEDULED_WORK_SEPARATOR);
    if (at < 0 || trimmed.slice(0, at) === SCHEDULE_EXECUTION_DIRECTIVE) return trimmed;
    return `${SCHEDULE_EXECUTION_DIRECTIVE}${trimmed.slice(at)}`;
  }
  return `${SCHEDULE_EXECUTION_DIRECTIVE}${SCHEDULED_WORK_SEPARATOR}${trimmed}`;
}

const TERMINAL_SCHEDULE_HINT = /Manage via \/agents\s*(?:→|->)\s*Scheduled jobs\.?/g;
const EGGENT_SCHEDULE_HINT = "Manage it in Settings → Schedules, or with eggent_manage_schedules.";

/** A tool result with pi's terminal-only pointer replaced by where Eggent keeps tasks. */
export function withEggentScheduleManagement<T>(content: T[]): T[] {
  let changed = false;
  const next = content.map((part) => {
    const text = (part as { type?: unknown; text?: unknown })?.text;
    if ((part as { type?: unknown })?.type !== "text" || typeof text !== "string") return part;
    const replaced = text.replace(TERMINAL_SCHEDULE_HINT, EGGENT_SCHEDULE_HINT);
    if (replaced === text) return part;
    changed = true;
    return { ...(part as object), text: replaced } as T;
  });
  return changed ? next : content;
}

/**
 * The fewest turns a scheduled run is given.
 *
 * A run starts from nothing: reading its notes, a couple of searches, a page
 * or two and writing a file back already take six. Models setting up a task
 * pick small numbers (3 and 6 were seen), and a run stopped at its limit is
 * wrapped up with half the work - a brief of three items out of seven.
 */
export const MIN_SCHEDULED_TURNS = 12;

/** Raises a scheduled Agent call's turn limit to the floor; an unset one is left to the extension. */
export function raiseScheduledTurns(input: Record<string, unknown>): void {
  const turns = input.max_turns;
  if (typeof turns === "number" && Number.isFinite(turns) && turns > 0 && turns < MIN_SCHEDULED_TURNS) {
    input.max_turns = MIN_SCHEDULED_TURNS;
  }
}

/**
 * The whole reply of a scheduled run that has nothing to say this time.
 *
 * A task that checks something every half hour - new listings, a price, a
 * tender search - finds nothing most of the time, and a report of "nothing
 * new" sent each time is noise that teaches the person to mute the chat. A run
 * whose task says so answers with this word alone; the host then sends nothing
 * and leaves one line in the run's chat.
 */
export const QUIET_RUN_REPLY = "NO_UPDATE";

/**
 * Whether a run's reply is the quiet word and nothing else. Markdown a model
 * wraps around a bare word - backticks, bold, quotes, a closing full stop - is
 * not something it said; any other word is, and such a reply is delivered.
 */
export function isQuietRunReply(text: string): boolean {
  let reply = text.trim();
  for (;;) {
    const unwrapped = reply
      .replace(/^(`{1,3}|\*\*|\*|__|"|')([\s\S]*)\1$/, "$2")
      .replace(/\.$/, "")
      .trim();
    if (unwrapped === reply) break;
    reply = unwrapped;
  }
  return reply === QUIET_RUN_REPLY;
}

/**
 * How the report of a scheduled run says it has no result, so the host can
 * count it. A task that found nothing five times running, or could not reach
 * its source three times running, is paused and the person is asked what to
 * change: one workspace's daily analysis failed to open its site eleven days
 * in a row and reported so every morning, paid for each time.
 */
export const RUN_MARKER_EMPTY = "NOTHING_FOUND:";
export const RUN_MARKER_UNREACHED = "NOT_DONE:";

export type RunMarkerKind = "empty" | "unreached";

/**
 * Read a marker off the start of a report and return the words after it. The
 * markdown a model wraps a marker in (bold, backticks) is not part of it. A
 * report without one is returned as it is.
 */
export function readRunMarker(text: string): { kind: RunMarkerKind | null; text: string } {
  const match = /^\s*(?:\*\*|__|`)?\s*(NOTHING_FOUND|NOT_DONE)\s*:?\s*(?:\*\*|__|`)?\s*:?\s*/.exec(text);
  if (!match) return { kind: null, text };
  const rest = text.slice(match[0].length).trim();
  return { kind: match[1] === "NOTHING_FOUND" ? "empty" : "unreached", text: rest };
}

/**
 * What the report of a scheduled run is told about its reply.
 *
 * The report turn is the owner session answering the helper's notification,
 * with nobody in it, and its reply is what Eggent sends the person. Left to
 * itself it described the run ("the second run prepared only 3 items") and
 * the brief the person asked for never reached them.
 */
export const SCHEDULED_REPORT_GUIDANCE = [
  "[Eggent: this turn reports a scheduled run]",
  "Nobody is in this turn. Your reply is sent to the person as this run's message, for example in Telegram.",
  "If the run produced what the task asked for (a brief, a summary, a list, a draft), your reply is that result itself, complete and unchanged; fetch it with get_subagent_result first if it is not shown in full. Do not describe the run, and do not comment on how many items it found.",
  `If the run's result is exactly ${QUIET_RUN_REPLY}, there is nothing new this time: reply with ${QUIET_RUN_REPLY} alone, and nothing is sent to the person.`,
  `If the run worked but found nothing that meets the task's conditions this time, start your reply with ${RUN_MARKER_EMPTY} and then say in one plain sentence what was checked and that nothing matched.`,
  `If the run could not do the task at all (a source did not open, an error, missing access), start your reply with ${RUN_MARKER_UNREACHED} and then say in one or two plain sentences what did not work.`,
  "Write the sentence after the marker in the language the task is written in.",
].join("\n");

type ContextMessage = { role?: unknown; customType?: unknown; content?: unknown; details?: unknown };

/** The run's result as its notification carries it: the preview pi-subagents attaches, or the <result> it wrote. */
function notificationResult(message: ContextMessage): string | null {
  const preview = (message.details as { resultPreview?: unknown } | undefined)?.resultPreview;
  if (typeof preview === "string") return preview;
  const text = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part) => String((part as { text?: unknown })?.text ?? "")).join("")
      : "";
  const result = text.match(/<result>([\s\S]*?)<\/result>/)?.[1];
  return result === undefined ? null : result.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * The messages of a report turn with the guidance after the run's notification.
 *
 * A run whose result is the quiet word is sent from its notification on and
 * nothing before it. The report turn otherwise carries the whole conversation
 * the task was set up in, and every run before it - for a check every half
 * hour, tens of thousands of tokens forty-eight times a day to say one word
 * that is never sent. Its only right answer is that word whatever came before,
 * so what came before is not read.
 */
export function withScheduledReportGuidance<T>(messages: T[]): T[] {
  let at = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as ContextMessage;
    if (message?.role === "custom" && message.customType === "subagent-notification") {
      at = index;
      break;
    }
  }
  if (at < 0) return messages;
  const message = messages[at] as ContextMessage;
  const quiet = isQuietRunReply(notificationResult(message) ?? "");
  const content = message.content;
  let guided = messages;
  if (typeof content === "string") {
    if (!content.includes(SCHEDULED_REPORT_GUIDANCE)) {
      guided = [...messages];
      guided[at] = { ...(message as object), content: `${content}\n\n${SCHEDULED_REPORT_GUIDANCE}` } as T;
    }
  } else if (Array.isArray(content)) {
    if (!content.some((part) => (part as { text?: unknown })?.text === SCHEDULED_REPORT_GUIDANCE)) {
      guided = [...messages];
      guided[at] = { ...(message as object), content: [...content, { type: "text", text: SCHEDULED_REPORT_GUIDANCE }] } as T;
    }
  }
  return quiet && at > 0 ? guided.slice(at) : guided;
}

export function isScheduleStorePath(rawPath: string, cwd: string): boolean {
  if (!rawPath.trim()) return false;
  const resolved = path.resolve(cwd, rawPath).replaceAll("\\", "/");
  return resolved === SCHEDULE_STORE_SEGMENT
    || resolved.endsWith(SCHEDULE_STORE_SEGMENT)
    || resolved.includes(`${SCHEDULE_STORE_SEGMENT}/`);
}

export function bashReferencesScheduleStore(command: string): boolean {
  return command.replaceAll("\\", "/").toLowerCase().includes("subagent-schedules");
}

/**
 * The rules every session carries about scheduled tasks.
 *
 * `inScheduledRun` says whether a session is writing the report of a scheduled
 * run. It is given rather than imported because this file is also loaded by a
 * test that runs without the application's path aliases. So is
 * `checkNewSchedule`, which answers why a task with this timing may not be
 * made - a limit the deployment sets - or null when it may.
 */
export function createSchedulePolicyExtension(
  inScheduledRun: (sessionId: string | undefined) => boolean,
  refusal: string,
  checkNewSchedule?: (schedule: string) => Promise<string | null>
): InlineExtension {
  return {
    name: "eggent-schedule-policy",
    hidden: true,
    factory: (pi) => {
      // Every model call of a report turn sees the guidance; it is added to
      // what is sent, never to what is stored.
      pi.on("context", (event, ctx) => {
        if (!inScheduledRun(ctx.sessionManager?.getSessionId?.())) return undefined;
        const messages = withScheduledReportGuidance(event.messages);
        return messages === event.messages ? undefined : { messages };
      });

      // The extension tells the model to manage a task "via /agents", a command
      // of pi's terminal interface that Eggent does not have, and the model
      // passes it on to the person.
      pi.on("tool_result", (event) => {
        if (event.toolName.toLowerCase() !== "agent") return undefined;
        const content = withEggentScheduleManagement(event.content);
        return content === event.content ? undefined : { content };
      });

      const scheduleRefusal = (reason: string) => ({
        block: true,
        reason: `${reason}\nNothing was scheduled. Tell the person this in their language, and offer what fits within it.`,
      });

      // Answers synchronously unless a new schedule has a limit to be checked
      // against, so every other tool call goes through exactly as before.
      pi.on("tool_call", (event, ctx) => {
        const toolName = event.toolName.toLowerCase();
        const input = event.input as Record<string, unknown>;

        if (toolName === "agent") {
          const schedule = typeof input.schedule === "string" ? input.schedule.trim() : "";
          const prompt = typeof input.prompt === "string" ? input.prompt : "";
          // The report of a scheduled run has every tool and no person in it; a
          // task made from there would be one nobody asked for.
          if (schedule && inScheduledRun(ctx.sessionManager?.getSessionId?.())) {
            return { block: true, reason: refusal };
          }
          if (schedule && prompt) {
            input.prompt = withScheduleExecutionDirective(prompt);
          }
          if (schedule) raiseScheduledTurns(input);
          if (schedule && checkNewSchedule) {
            return checkNewSchedule(schedule).then(
              (limited) => (limited ? scheduleRefusal(limited) : undefined),
              // A limit that cannot be read is no limit: the waker on the host
              // still holds the line, and a person's task is not refused over it.
              () => undefined
            );
          }
          return undefined;
        }

        if (toolName === "write" || toolName === "edit") {
          const targetPath = typeof input.path === "string" ? input.path : "";
          if (targetPath && isScheduleStorePath(targetPath, ctx.cwd)) {
            return { block: true, reason: SCHEDULE_GUARD_REASON };
          }
          return undefined;
        }

        if (toolName === "bash") {
          const command = typeof input.command === "string" ? input.command : "";
          if (command && bashReferencesScheduleStore(command)) {
            return { block: true, reason: SCHEDULE_GUARD_REASON };
          }
        }

        return undefined;
      });
    },
  };
}

/** No session is a scheduled run as far as this one knows: the plain rules, for tests. */
export const eggentSchedulePolicyExtension: InlineExtension = createSchedulePolicyExtension(() => false, "");
