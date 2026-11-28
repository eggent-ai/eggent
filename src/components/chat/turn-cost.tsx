"use client";

import type { UIMessage } from "ai";
import { useI18n } from "@/i18n/provider";
import type { PiRuntimeStats } from "@/lib/pi/types";

/**
 * What the turn that wrote this answer cost, under the answer.
 *
 * People on long chats kept asking what a "simple request" cost and where the
 * balance went, and nothing on the screen said. The figure is the runtime's
 * own pricing of each call at the model's published rates - for the included
 * models those are the deployment's rates in the balance's unit - so it is an
 * estimate the gateway's ledger agrees with closely, not the ledger itself.
 *
 * Most of a large figure is often the model reading the whole conversation
 * again into its cache, which happens when a pause outlives the cache. That
 * part is named, with the way out, only when it is the bulk of a sum worth
 * noticing.
 */

/** Below this share and amount, the cache rewrite is not worth a sentence. */
const REWRITE_SHARE = 0.5;
const REWRITE_MIN_AMOUNT = 0.05;

export function turnStatsOf(parts: UIMessage["parts"]): PiRuntimeStats | null {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index] as { type?: string; data?: unknown };
    if (part.type === "data-piStats" && typeof part.data === "object" && part.data !== null) {
      return part.data as PiRuntimeStats;
    }
  }
  return null;
}

export function formatCost(amount: number, currency: string, locale?: string): string {
  const format = (value: number, digits: number) => {
    try {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }).format(value);
    } catch {
      return `${value.toFixed(digits)} ${currency}`;
    }
  };
  if (amount < 0.01) return `< ${format(0.01, 2)}`;
  return format(amount, 2);
}

function formatTokens(value?: number): string {
  if (!value) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function TurnCost({ stats }: { stats: PiRuntimeStats }) {
  const { t, locale } = useI18n();
  const usage = stats.lastTurn;
  const cost = usage?.cost;
  const currency = stats.costCurrency;
  if (!usage || !cost || cost <= 0 || !currency) return null;

  const rewrite = usage.cacheWriteCost ?? 0;
  const rewriteNoted = rewrite >= REWRITE_MIN_AMOUNT && rewrite >= cost * REWRITE_SHARE;
  const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const details = t("chat.cost.details", {
    model: stats.model?.name || stats.model?.id || "",
    input: formatTokens(prompt),
    cached: formatTokens(usage.cacheRead),
    output: formatTokens(usage.output),
  });

  return (
    <div className="flex flex-col gap-1 text-xs/5 text-muted-foreground" data-turn-cost>
      <p title={details}>{t("chat.cost.answer", { cost: formatCost(cost, currency, locale) })}</p>
      {rewriteNoted ? (
        <p className="max-w-prose">{t("chat.cost.rewrite", { cost: formatCost(rewrite, currency, locale) })}</p>
      ) : null}
    </div>
  );
}
