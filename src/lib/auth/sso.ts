/**
 * Signing in through an organization's identity provider, run by whoever
 * hosts this workspace. The workspace does not speak to the provider itself:
 * it only knows the address that starts a sign-in (EGGENT_SSO_LOGIN_URL),
 * which ends by handing this workspace a one-time link that sets its usual
 * session cookie. EGGENT_PASSWORD_LOGIN=off takes the password form away.
 *
 * Without the first variable nothing here does anything.
 */

export function ssoLoginBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.EGGENT_SSO_LOGIN_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The page to come back to, carried through the sign-in: a page of this app's dashboard only. */
export function safeNext(value: string | null | undefined): string | null {
  const text = String(value || "");
  return /^\/dashboard(\/[\w\-./%]*)?$/.test(text) && !text.includes("..") ? text : null;
}

/** Where to send somebody who is not signed in, with the page they were after. */
export function ssoLoginUrl(next?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = ssoLoginBaseUrl(env);
  if (!base) return null;
  const url = new URL(base);
  const page = safeNext(next);
  if (page) url.searchParams.set("next", page);
  return url.toString();
}

/** The password form is off only where there is another way in. */
export function passwordLoginDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(ssoLoginBaseUrl(env)) && env.EGGENT_PASSWORD_LOGIN?.trim().toLowerCase() === "off";
}
