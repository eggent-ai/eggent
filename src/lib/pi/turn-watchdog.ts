/**
 * Notices a turn that has gone silent, and says so before the person has to.
 *
 * A turn that hangs looks exactly like one that is thinking. Nothing on a
 * messenger tells them apart: the draft says "thinking" for as long as the
 * connection is open, which for a turn stuck in a prompt nobody can answer, a
 * tool that waits on input, or a provider that stopped talking is for ever.
 * The person's own words sit behind it in a queue, so even "stop" cannot get
 * through. This watches for the one thing that is true of every such turn - no
 * event of any kind for a long time - and acts on it.
 *
 * Silence is measured per phase, because what is normal differs by several
 * orders: a session still being built should speak within a minute or two, a
 * model that is thinking may take minutes before its first word, and a command
 * that is simply running - a build, a render, a download - may print nothing
 * for a long while and be perfectly healthy. Every event the session emits
 * counts as speech, including thinking and a helper's progress.
 *
 * A turn that is waiting for the person to answer is not silent, it is waiting,
 * and is not stopped for being quiet. It is stopped only when the question has
 * waited a day (`questionMs`): a question nobody comes back to otherwise holds
 * the turn for ever - and with it the workspace, which nothing restarts while a
 * turn runs. The question stays in the chat, so it can still be answered.
 *
 * Talking for ever is the other way a turn never ends. A model can fall into a loop inside one
 * answer - repeating itself, or filling a tool call's arguments without end - and stream until
 * it hits its output ceiling. Every streamed piece is speech, so silence never comes; on
 * 2026-11-18 one such answer streamed for 15 minutes while the workspace's CPU parsed it. So one
 * answer is also given a length in time (`responseMs`): an answer still streaming after it is
 * stopped, however lively it looks.
 *
 * Pure apart from its own timer: the clock and the tick are injectable, so the
 * rules can be tested without waiting for them.
 */

export type TurnPhase = "starting" | "model" | "tool";

/**
 * The reason a turn is aborted with when its question went unanswered, so the
 * question tool can tell the model the truth: nobody dismissed it, nobody came.
 */
export const UNANSWERED_QUESTION = "eggent:unanswered-question";

export interface WatchdogThresholds {
  /** Silence after which the person is told the turn is still going, and how to stop it. */
  softMs: number;
  /** Silence at which a turn still being set up is given up on. */
  startingMs: number;
  /** Silence at which a turn waiting for the model is given up on. */
  modelMs: number;
  /** Silence at which a turn running a command or helper is given up on. */
  toolMs: number;
  /** How long a question may wait for the person before the turn is stopped; 0 waits for ever. */
  questionMs: number;
  /** How long one model answer may keep streaming before the turn is stopped; 0 no limit. */
  responseMs: number;
}

const DEFAULTS: WatchdogThresholds = {
  softMs: 90_000,
  startingMs: 3 * 60_000,
  modelMs: 6 * 60_000,
  toolMs: 20 * 60_000,
  questionMs: 24 * 3_600_000,
  responseMs: 10 * 60_000,
};

function seconds(value: string | undefined, fallbackMs: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed * 1000 : fallbackMs;
}

/** How long a question may wait: seconds, "0" or "off" for no limit, anything else the default. */
function questionWait(value: string | undefined, fallbackMs: number): number {
  const raw = (value ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "off") return 0;
  return seconds(raw, fallbackMs);
}

/** The limits in force, or null when the deployment has switched the watchdog off. */
export function watchdogThresholds(env: Record<string, string | undefined> = process.env): WatchdogThresholds | null {
  if ((env.EGGENT_TURN_WATCHDOG ?? "").trim().toLowerCase() === "off") return null;
  return {
    softMs: seconds(env.EGGENT_TURN_SILENCE_SOFT_SECONDS, DEFAULTS.softMs),
    startingMs: seconds(env.EGGENT_TURN_SILENCE_START_SECONDS, DEFAULTS.startingMs),
    modelMs: seconds(env.EGGENT_TURN_SILENCE_MODEL_SECONDS, DEFAULTS.modelMs),
    toolMs: seconds(env.EGGENT_TURN_SILENCE_TOOL_SECONDS, DEFAULTS.toolMs),
    questionMs: questionWait(env.EGGENT_TURN_QUESTION_WAIT_SECONDS, DEFAULTS.questionMs),
    responseMs: questionWait(env.EGGENT_TURN_RESPONSE_SECONDS, DEFAULTS.responseMs),
  };
}

/** How often to look. Seconds are plenty; a test shortens it so it need not wait for the next look. */
export function watchdogTickMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.EGGENT_TURN_WATCHDOG_TICK_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 20 ? parsed : 5_000;
}

export interface StalledTurn {
  phase: TurnPhase;
  silentMs: number;
  /** Stopped because a question went unanswered for `questionMs`, not for silence; `silentMs` is how long it waited. */
  unanswered?: boolean;
  /** Stopped because one model answer kept streaming for `responseMs`; `silentMs` is how long it ran. */
  runaway?: boolean;
}

export interface TurnWatchdog {
  /** Something happened: the session spoke. */
  touch(): void;
  /** What the turn is doing now; also counts as speech. Moving to "model" forgets any tool still marked as running. */
  setPhase(phase: TurnPhase): void;
  /** A tool began. The turn is in its tool phase until every tool that began has ended. */
  toolStarted(id?: string): void;
  /** A tool ended; only the last one running takes the turn back to waiting for the model. */
  toolEnded(id?: string): void;
  /** A model answer began streaming. */
  responseStarted(): void;
  /** The model answer ended (finished, failed or was aborted). */
  responseEnded(): void;
  /** Look now rather than at the next tick. For tests. */
  check(): void;
  /** Where the turn was given up on, once it was. */
  readonly stalled: StalledTurn | null;
  stop(): void;
}

export function startTurnWatchdog(options: {
  thresholds: WatchdogThresholds;
  /** True while a question to the person is open. Such a turn is waiting, not stuck. */
  isWaitingForHuman?: () => boolean;
  /** Once per stretch of silence, when it passes the soft threshold. */
  onSoft?: (phase: TurnPhase, silentMs: number) => void;
  /** The turn spoke again after `onSoft` had been told. */
  onResume?: () => void;
  /** The turn has been silent for too long; the caller stops it. */
  onStall: (stalled: StalledTurn) => void;
  now?: () => number;
  /** How often to look. Tests pass 0 to look only when asked. */
  tickMs?: number;
}): TurnWatchdog {
  const now = options.now ?? Date.now;
  let phase: TurnPhase = "starting";
  // Tools can run side by side: the model asked for two commands in one message, and the
  // quick one ending says nothing about the slow one. The turn waits on the model only
  // when no tool is left running.
  const running = new Set<string>();
  let unnamed = 0;
  let lastSpoke = now();
  let softSent = false;
  /**
   * When the question now open was asked; null while none is. The turn says nothing while it
   * waits, so anything it does say - the answer coming back, the next question being asked -
   * ends the wait, even when no tick fell between the two.
   */
  let waitingSince: number | null = null;
  let stalled: StalledTurn | null = null;
  /** When the model answer now streaming began; null between answers. */
  let respondingSince: number | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const limitFor = (current: TurnPhase) =>
    current === "starting" ? options.thresholds.startingMs : current === "model" ? options.thresholds.modelMs : options.thresholds.toolMs;

  const check = () => {
    if (stalled) return;
    if (respondingSince !== null && options.thresholds.responseMs > 0) {
      const ran = now() - respondingSince;
      if (ran >= options.thresholds.responseMs) {
        stalled = { phase: "model", silentMs: ran, runaway: true };
        stop();
        options.onStall(stalled);
        return;
      }
    }
    const silentMs = now() - lastSpoke;
    if (options.isWaitingForHuman?.()) {
      // The question was the last thing the turn did, so its wait starts there, not at the
      // tick that noticed it.
      waitingSince ??= lastSpoke;
      const waited = now() - waitingSince;
      if (options.thresholds.questionMs > 0 && waited >= options.thresholds.questionMs) {
        stalled = { phase, silentMs: waited, unanswered: true };
        stop();
        options.onStall(stalled);
        return;
      }
      // Waiting is not silence: the clock starts again when the answer arrives.
      lastSpoke = now();
      softSent = false;
      return;
    }
    waitingSince = null;
    if (silentMs >= limitFor(phase)) {
      stalled = { phase, silentMs };
      stop();
      options.onStall(stalled);
      return;
    }
    if (!softSent && silentMs >= options.thresholds.softMs) {
      softSent = true;
      options.onSoft?.(phase, silentMs);
    }
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  const tickMs = options.tickMs ?? 5_000;
  if (tickMs > 0) {
    timer = setInterval(check, tickMs);
    // A watchdog must never be what keeps a process alive.
    (timer as { unref?: () => void }).unref?.();
  }

  const spoke = () => {
    lastSpoke = now();
    waitingSince = null;
    if (softSent) {
      softSent = false;
      options.onResume?.();
    }
  };

  return {
    touch: spoke,
    setPhase(next) {
      phase = next;
      if (next === "model") {
        running.clear();
        unnamed = 0;
      }
      spoke();
    },
    toolStarted(id) {
      if (id === undefined) unnamed += 1;
      else running.add(id);
      phase = "tool";
      spoke();
    },
    toolEnded(id) {
      if (id === undefined) unnamed = Math.max(0, unnamed - 1);
      else running.delete(id);
      if (running.size + unnamed === 0) phase = "model";
      spoke();
    },
    responseStarted() {
      respondingSince = now();
      spoke();
    },
    responseEnded() {
      respondingSince = null;
      spoke();
    },
    check,
    get stalled() {
      return stalled;
    },
    stop,
  };
}

/**
 * Feed a session event to the watchdog: which phase it moves the turn into, and
 * that the session spoke at all.
 */
export function noteSessionEvent(watchdog: TurnWatchdog, record: { type?: unknown; toolCallId?: unknown; message?: unknown }): void {
  const role = record.message && typeof record.message === "object" ? (record.message as { role?: unknown }).role : undefined;
  switch (record.type) {
    case "message_start":
      if (role === "assistant") watchdog.responseStarted();
      else watchdog.touch();
      return;
    case "message_end":
      if (role === "assistant") watchdog.responseEnded();
      else watchdog.touch();
      return;
    case "agent_end":
      watchdog.responseEnded();
      return;
    case "tool_execution_start":
      watchdog.toolStarted(typeof record.toolCallId === "string" ? record.toolCallId : undefined);
      return;
    case "tool_execution_end":
      watchdog.toolEnded(typeof record.toolCallId === "string" ? record.toolCallId : undefined);
      return;
    case "agent_start":
    case "turn_start":
      watchdog.setPhase("model");
      return;
    default:
      // Streamed text, thinking, a helper's progress, a message finishing: speech.
      watchdog.touch();
  }
}
