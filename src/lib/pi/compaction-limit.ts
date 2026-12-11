/**
 * History is summarised once it reaches the same size on every model.
 *
 * The runtime compacts when the context comes within `reserveTokens` of the
 * model's window. Windows differ by a factor of five (272k against 1M), so a
 * chat on a 1M model never compacted: it grew to 600-800k tokens a call,
 * every message re-sent and re-billed in full, and a pause long enough to drop
 * the provider's cache made one call cost what a hundred small ones do.
 *
 * Here the reserve is widened per session so that the threshold is
 * `EGGENT_COMPACT_AT_TOKENS` (150 000) whatever the window. A window already
 * smaller than that keeps the runtime's own rule. `0` or `off` turns it off.
 */

const DEFAULT_LIMIT = 150_000;

export function compactAtTokens(): number | null {
  const raw = (process.env.EGGENT_COMPACT_AT_TOKENS || "").trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return null;
  if (!raw) return DEFAULT_LIMIT;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 10_000 ? Math.floor(value) : DEFAULT_LIMIT;
}

export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

/** The reserve that puts the threshold at `limit` for a model with this window. */
export function reserveForLimit(settings: CompactionSettings, contextWindow: number | undefined, limit: number | null): CompactionSettings {
  if (!limit || !contextWindow || contextWindow <= 0) return settings;
  const reserve = contextWindow - limit;
  return reserve > settings.reserveTokens ? { ...settings, reserveTokens: reserve } : settings;
}

interface SessionLike {
  model?: { contextWindow?: number } | null;
  settingsManager?: { getCompactionSettings?: () => CompactionSettings } | null;
}

/** Make this session compact at the shared limit. Reads the model at each check, so a switch of model is followed. */
export function applyCompactionLimit(session: SessionLike): void {
  const manager = session.settingsManager;
  const original = manager?.getCompactionSettings?.bind(manager);
  if (!manager || !original) return;
  manager.getCompactionSettings = () => reserveForLimit(original(), session.model?.contextWindow, compactAtTokens());
}
