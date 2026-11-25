/**
 * Signing in through an organization's provider, as far as this app goes: the
 * address it sends a signed-out visitor to, the sign-in page's answer, and the
 * password form refused when the organization turned passwords off. The round
 * trip with the provider is the host's (it ends in a one-time link this app
 * already redeems).
 *
 * Run with Node 22: npm run test:sso-redirect
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-sso-redirect-"));
process.chdir(workdir);
process.env.EGGENT_AUTH_SECRET = "sso-test-secret-0123456789abcdef";
const { hashPassword } = await import("../src/lib/auth/password.ts");
fs.mkdirSync(path.join(workdir, "data", "settings"), { recursive: true });
fs.writeFileSync(
  path.join(workdir, "data", "settings", "settings.json"),
  JSON.stringify({ auth: { enabled: true, username: "ivan@acme.example.test", passwordHash: hashPassword("correct horse battery") } })
);

const sso = await import("../src/lib/auth/sso.ts");
const { middleware } = await import("../src/middleware.ts");
const login = await import("../src/app/api/auth/login/route.ts");
const status = await import("../src/app/api/auth/status/route.ts");
const { NextRequest } = await import("next/server.js");

let failed = 0;
async function check(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : error}`);
  }
}
function setEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
const SSO = "https://eggent.acme.example.test/sso/acme-it/login?ws=ivan";
const passwordLogin = () => login.POST(new NextRequest("https://ivan.example.test/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ username: "ivan@acme.example.test", password: "correct horse battery" }),
}));

console.log("the address:");
await check("nothing set is nothing offered", () => {
  setEnv({ EGGENT_SSO_LOGIN_URL: undefined, EGGENT_PASSWORD_LOGIN: "off" });
  assert.equal(sso.ssoLoginUrl("/dashboard"), null);
  assert.equal(sso.passwordLoginDisabled(), false, "passwords cannot be off with no other way in");
});
await check("not an http(s) address is nothing", () => {
  setEnv({ EGGENT_SSO_LOGIN_URL: "javascript:alert(1)" });
  assert.equal(sso.ssoLoginUrl(), null);
});
await check("the page carried along is a dashboard page and nothing else", () => {
  setEnv({ EGGENT_SSO_LOGIN_URL: SSO });
  assert.equal(new URL(sso.ssoLoginUrl("/dashboard/files")!).searchParams.get("next"), "/dashboard/files");
  assert.equal(new URL(sso.ssoLoginUrl("https://evil.example.test/")!).searchParams.get("next"), null);
  assert.equal(new URL(sso.ssoLoginUrl("/dashboard/../api/x")!).searchParams.get("next"), null);
  assert.equal(new URL(sso.ssoLoginUrl("/dashboard")!).searchParams.get("ws"), "ivan");
});

console.log("\nwith passwords on:");
await check("a signed-out visitor still goes to this app's own sign-in page", async () => {
  setEnv({ EGGENT_SSO_LOGIN_URL: SSO, EGGENT_PASSWORD_LOGIN: undefined });
  const response = await middleware(new NextRequest("https://ivan.example.test/dashboard/files"));
  assert.match(response.headers.get("location") || "", /\/login\?next=%2Fdashboard%2Ffiles$/);
});
await check("the sign-in page is told about the organization's sign-in", async () => {
  const response = await status.GET(new NextRequest("https://ivan.example.test/api/auth/status?next=/dashboard/files"));
  const body = await response.json();
  assert.equal(body.passwordLoginDisabled, false);
  assert.equal(new URL(body.ssoUrl).searchParams.get("next"), "/dashboard/files");
});
await check("a password still signs in", async () => assert.equal((await passwordLogin()).status, 200));

console.log("\nwith passwords off:");
await check("a signed-out visitor goes straight to the organization's sign-in", async () => {
  setEnv({ EGGENT_SSO_LOGIN_URL: SSO, EGGENT_PASSWORD_LOGIN: "off" });
  const response = await middleware(new NextRequest("https://ivan.example.test/dashboard/files"));
  const location = new URL(response.headers.get("location") || "");
  assert.equal(`${location.origin}${location.pathname}`, "https://eggent.acme.example.test/sso/acme-it/login");
  assert.equal(location.searchParams.get("next"), "/dashboard/files");
});
await check("an API call is still a 401, not a redirect", async () => {
  const response = await middleware(new NextRequest("https://ivan.example.test/api/projects"));
  assert.equal(response.status, 401);
});
await check("the right password is refused", async () => {
  const response = await passwordLogin();
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("set-cookie"), null);
});
await check("the sign-in page is told the form is off", async () => {
  const body = await (await status.GET(new NextRequest("https://ivan.example.test/api/auth/status"))).json();
  assert.equal(body.passwordLoginDisabled, true);
  assert.ok(body.ssoUrl);
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
