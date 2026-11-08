/**
 * A language saved in Settings is told to the hosting deployment, once, with
 * the workspace's token; "auto", an unchanged language and a deployment that
 * is down or slow neither send nor hold up the save. Runs the real settings
 * route in a scratch folder against a stand-in deployment.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-language-report-"));
process.chdir(root);

const seen: Array<{ auth: string | undefined; body: string }> = [];
let answer = 200;
let delayMs = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    seen.push({ auth: req.headers.authorization, body });
    setTimeout(() => { res.writeHead(answer, { "content-type": "application/json" }); res.end("{}"); }, delayMs);
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

process.env.EGGENT_LANGUAGE_API_URL = `http://127.0.0.1:${port}/api/instances/me/language`;
process.env.EGGENT_SERVICES_TOKEN = "eggs_test";

const { PUT } = await import("../src/app/api/settings/route.ts");
const { reportLanguage, reportableLanguage } = await import("../src/lib/settings/language-report.ts");
const { SUPPORTED_LOCALES } = await import("../src/i18n/locales.ts");
// main speaks English only; the RU branch adds Russian. Use the last one this build has.
const other = SUPPORTED_LOCALES[SUPPORTED_LOCALES.length - 1];

let failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message.replace(/\s+/g, " ") : error}`);
  }
}

function put(general: Record<string, unknown>) {
  return PUT(new Request("http://x/api/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ general }),
  }) as never);
}

await check("auto and unknown languages are not reportable", () => {
  assert.equal(reportableLanguage("auto"), null);
  assert.equal(reportableLanguage("klingon"), null);
  assert.equal(reportableLanguage(undefined), null);
  assert.equal(reportableLanguage(other), other);
});

await check("choosing a language posts it once, with the workspace's token", async () => {
  seen.length = 0;
  const response = await put({ language: other });
  assert.equal(response.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].auth, "Bearer eggs_test");
  assert.deepEqual(JSON.parse(seen[0].body), { language: other });
});

await check("saving other settings with the same language sends nothing", async () => {
  seen.length = 0;
  await put({ language: other, theme: "dark" });
  assert.equal(seen.length, 0);
});

await check("going back to auto sends nothing", async () => {
  seen.length = 0;
  await put({ language: "auto" });
  assert.equal(seen.length, 0);
});

await check("a deployment that refuses does not fail the save", async () => {
  seen.length = 0;
  answer = 500;
  const response = await put({ language: other });
  answer = 200;
  assert.equal(response.status, 200);
  assert.equal(seen.length, 1);
});

await check("a deployment that hangs is given up on", async () => {
  delayMs = 3000;
  const started = Date.now();
  assert.equal(await reportLanguage(other, 300), false);
  assert.ok(Date.now() - started < 2000, "waited for the slow deployment");
  delayMs = 0;
});

await check("without the address nothing is sent (self-hosted)", async () => {
  delete process.env.EGGENT_LANGUAGE_API_URL;
  seen.length = 0;
  assert.equal(await reportLanguage(other), false);
  assert.equal(seen.length, 0);
});

server.close();
server.closeAllConnections();
fs.rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
