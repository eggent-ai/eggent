/**
 * Tells the hosting deployment which language the person picked here.
 *
 * A hosted deployment speaks to a workspace from outside it too - its billing
 * page, letters, notices, what the agent is told about the deployment - in the
 * language it recorded when the workspace was made. It sets
 * EGGENT_LANGUAGE_API_URL, and a language saved in Settings is posted there
 * with the workspace's services token (EGGENT_SERVICES_TOKEN, else
 * EGGENT_USAGE_API_TOKEN). Without it nothing is sent: a self-hosted install
 * has nobody to tell.
 *
 * "auto" names no language, so it is not reported: the deployment keeps the
 * one it has.
 */
import { SUPPORTED_LOCALES, type SupportedLocale } from "@/i18n/locales";

export interface LanguageReportConfig {
  url: string;
  token: string;
}

export function getLanguageReportConfig(): LanguageReportConfig | null {
  const url = process.env.EGGENT_LANGUAGE_API_URL?.trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const token = process.env.EGGENT_SERVICES_TOKEN?.trim() || process.env.EGGENT_USAGE_API_TOKEN?.trim();
  if (!token) return null;
  return { url, token };
}

/** The language worth reporting, or null for "auto" and anything this build does not speak. */
export function reportableLanguage(value: unknown): SupportedLocale | null {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value)
    ? (value as SupportedLocale)
    : null;
}

/**
 * Posts the language; never throws and gives up after a few seconds, so a
 * deployment that is slow or down cannot hold up saving the settings.
 */
export async function reportLanguage(value: unknown, timeoutMs = 5000): Promise<boolean> {
  const config = getLanguageReportConfig();
  const language = reportableLanguage(value);
  if (!config || !language) return false;
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify({ language }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!response.ok) console.error(`[settings] the deployment did not take the language (${response.status})`);
    return response.ok;
  } catch (error) {
    console.error(`[settings] could not report the language: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
