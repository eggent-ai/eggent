import fs from "node:fs/promises";
import path from "node:path";

/**
 * The activity log, sent away from this workspace as it happens.
 *
 * Whoever hosts the workspace for an organization may want a record of what
 * its agent did - what it was asked, which commands it ran, which files and
 * addresses it touched - kept where the agent cannot reach. The agent has a
 * shell, so a log kept here could be edited by it; one sent out as each step
 * happens cannot be taken back.
 *
 * Only with EGGENT_AUDIT_API_URL and a services token; without them nothing is
 * collected. Sending never holds the agent up: events wait in memory, go out
 * in batches, and wait in a file beside the data when the address does not
 * answer, to be sent when it does.
 */

export interface AuditEvent {
  ts: string;
  kind: "prompt" | "tool" | "tool_error";
  chatId?: string;
  helper?: boolean;
  tool?: string;
  summary: string;
  durationMs?: number;
}

export function auditConfig(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | null {
  const url = env.EGGENT_AUDIT_API_URL?.trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const token = env.EGGENT_SERVICES_TOKEN?.trim() || env.EGGENT_USAGE_API_TOKEN?.trim();
  if (!token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

export function auditEnabled(): boolean {
  return auditConfig() !== null;
}

const BATCH = 100;
const FLUSH_MS = 2_000;
const MAX_QUEUE = 5_000;
/** The file the events wait in while the address does not answer. */
const OUTBOX_MAX_BYTES = 5 * 1024 * 1024;

function outboxPath(): string {
  return path.join(process.cwd(), "data", "audit-outbox.jsonl");
}

type State = { queue: AuditEvent[]; timer: NodeJS.Timeout | null; sending: Promise<void> | null; dropped: number };
const STATE_KEY = Symbol.for("eggent.audit.state");
function state(): State {
  const holder = globalThis as unknown as Record<symbol, State | undefined>;
  if (!holder[STATE_KEY]) holder[STATE_KEY] = { queue: [], timer: null, sending: null, dropped: 0 };
  return holder[STATE_KEY]!;
}

type Poster = (url: string, token: string, events: AuditEvent[]) => Promise<boolean>;
const defaultPoster: Poster = async (url, token, events) => {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
};
let poster: Poster = defaultPoster;
export function setAuditPosterForTests(next: Poster | null): void {
  poster = next ?? defaultPoster;
}

export function recordAuditEvent(event: AuditEvent): void {
  if (!auditEnabled()) return;
  const s = state();
  if (s.queue.length >= MAX_QUEUE) {
    s.dropped += 1;
    return;
  }
  s.queue.push(event);
  if (s.queue.length >= BATCH) void flushAuditEvents();
  else if (!s.timer) {
    s.timer = setTimeout(() => void flushAuditEvents(), FLUSH_MS);
    s.timer.unref?.();
  }
}

async function readOutbox(): Promise<AuditEvent[]> {
  const raw = await fs.readFile(outboxPath(), "utf-8").catch(() => "");
  const events: AuditEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as AuditEvent);
    } catch {
      // A torn last line from a crash: dropped.
    }
  }
  return events;
}

async function writeOutbox(events: AuditEvent[]): Promise<void> {
  const file = outboxPath();
  if (events.length === 0) {
    await fs.rm(file, { force: true });
    return;
  }
  let lines = events.map((event) => JSON.stringify(event));
  // The newest are kept when the file would grow past its size.
  let bytes = lines.reduce((sum, line) => sum + line.length + 1, 0);
  while (bytes > OUTBOX_MAX_BYTES && lines.length) bytes -= lines.shift()!.length + 1;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  await fs.writeFile(temporary, `${lines.join("\n")}\n`, { mode: 0o600 });
  await fs.rename(temporary, file);
}

/** Sends what is waiting: the file first (it is older), then the queue. */
export async function flushAuditEvents(): Promise<void> {
  const s = state();
  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }
  if (s.sending) {
    await s.sending;
    if (s.queue.length) return flushAuditEvents();
    return;
  }
  const config = auditConfig();
  if (!config) return;
  s.sending = (async () => {
    const waiting = await readOutbox();
    const fresh = s.queue.splice(0, s.queue.length);
    const all = [...waiting, ...fresh];
    let sent = 0;
    while (sent < all.length) {
      const batch = all.slice(sent, sent + BATCH);
      if (!(await poster(`${config.url}`, config.token, batch))) break;
      sent += batch.length;
    }
    await writeOutbox(all.slice(sent)).catch((error) => console.warn("[audit] outbox:", error instanceof Error ? error.message : error));
  })();
  try {
    await s.sending;
  } finally {
    s.sending = null;
  }
}
