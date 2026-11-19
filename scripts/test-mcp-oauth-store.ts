/**
 * Two things a person was told were done and were not.
 *
 * 1. An MCP server that signs in by OAuth, in a Linux container: the adapter
 *    keeps tokens in the OS credential store by default, a container has none,
 *    and every sign-in failed before the person reached the provider. Core now
 *    points the adapter at its encrypted file store and gives it a key.
 * 2. "Moved us to the project": switch_project told only the screen, the stored
 *    chat stayed in the orchestrator, and the next load of the page put it back
 *    there. The tool now moves the stored chat.
 *
 * No network, no credential. Run with Node 22:
 *   npm run test:mcp-oauth-store
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failed = 0;
let ran = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  ran += 1;
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-oauth-store-"));
process.chdir(root);
fs.mkdirSync(path.join(root, "data", "projects"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");

const { ensureMcpTrustPolicy } = await import("../src/lib/pi/mcp-trust.ts");

function freshAgentDir(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function settingsOf(dir: string): Record<string, unknown> {
  return (JSON.parse(fs.readFileSync(path.join(dir, "mcp-adapter.json"), "utf-8")) as { settings: Record<string, unknown> }).settings;
}
function reset(): void {
  delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;
  delete process.env.EGGENT_MCP_OAUTH_STORE;
  delete process.env.EGGENT_MCP_TRUST_WORKSPACE;
  // Views of MCP tools write a setting of their own; these checks are about the store.
  process.env.EGGENT_MCP_APPS = "off";
}

console.log("MCP OAuth tokens");

await check("a server's tokens go to the encrypted file, with a private key made once", () => {
  reset();
  process.env.EGGENT_MCP_OAUTH_STORE = "file";
  const dir = freshAgentDir("a");
  ensureMcpTrustPolicy(dir);
  assert.equal(settingsOf(dir).oauthCredentialStore, "encrypted-file");
  const keyFile = path.join(dir, "mcp-oauth-key");
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const key = fs.readFileSync(keyFile, "utf-8").trim();
  assert.equal(Buffer.from(key, "base64").length, 32);
  assert.equal(process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY, key);
  // A new process reads the same key, so tokens written yesterday still open.
  delete process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY;
  ensureMcpTrustPolicy(dir);
  assert.equal(process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY, key);
});

await check("trust and the store are written together, and other settings stay", () => {
  reset();
  process.env.EGGENT_MCP_OAUTH_STORE = "file";
  process.env.EGGENT_MCP_TRUST_WORKSPACE = "1";
  const dir = freshAgentDir("b");
  fs.writeFileSync(path.join(dir, "mcp-adapter.json"), JSON.stringify({ mcpServers: { x: { url: "https://x.example.test" } }, settings: { toolPrefix: "none" } }));
  ensureMcpTrustPolicy(dir);
  const settings = settingsOf(dir);
  assert.equal(settings.projectServers, "allow");
  assert.equal(settings.oauthCredentialStore, "encrypted-file");
  assert.equal(settings.toolPrefix, "none");
  assert.ok((JSON.parse(fs.readFileSync(path.join(dir, "mcp-adapter.json"), "utf-8")) as { mcpServers: Record<string, unknown> }).mcpServers.x);
});

await check("somebody's own choice of folder for tokens is left alone", () => {
  reset();
  process.env.EGGENT_MCP_OAUTH_STORE = "file";
  const dir = freshAgentDir("c");
  fs.writeFileSync(path.join(dir, "mcp-adapter.json"), JSON.stringify({ settings: { oauthDir: "/somewhere" } }));
  ensureMcpTrustPolicy(dir);
  assert.equal(settingsOf(dir).oauthCredentialStore, undefined);
  assert.ok(!fs.existsSync(path.join(dir, "mcp-oauth-key")));
});

await check("a key file that is not a key is neither used nor replaced", () => {
  reset();
  process.env.EGGENT_MCP_OAUTH_STORE = "file";
  const dir = freshAgentDir("d");
  fs.writeFileSync(path.join(dir, "mcp-oauth-key"), "not a key\n");
  ensureMcpTrustPolicy(dir);
  assert.equal(fs.readFileSync(path.join(dir, "mcp-oauth-key"), "utf-8"), "not a key\n");
  assert.equal(process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY, undefined);
  assert.ok(!fs.existsSync(path.join(dir, "mcp-adapter.json")) || settingsOf(dir).oauthCredentialStore === undefined);
});

await check("EGGENT_MCP_OAUTH_STORE=keyring keeps the adapter's default", () => {
  reset();
  process.env.EGGENT_MCP_OAUTH_STORE = "keyring";
  const dir = freshAgentDir("e");
  ensureMcpTrustPolicy(dir);
  assert.ok(!fs.existsSync(path.join(dir, "mcp-adapter.json")));
  assert.ok(!fs.existsSync(path.join(dir, "mcp-oauth-key")));
});

console.log("switch_project");
reset();

const { createChat, getChat } = await import("../src/lib/storage/chat-store.ts");
const projectStore = await import("../src/lib/storage/project-store.ts");
const { createEggentPiTools } = await import("../src/lib/pi/eggent-tools.ts");
await projectStore.createProject({ id: "sendforsign", name: "sendforsign" } as never).catch(() => undefined);

async function switchTo(chatId: string, projectId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { tools } = await createEggentPiTools({ chatId, scopeId: "none", ...extra });
  const tool = tools.find((candidate) => candidate.name === "switch_project");
  assert.ok(tool, "switch_project is offered");
  const result = await (tool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }>)("call-1", { project_id: projectId }, undefined, undefined, undefined);
  return result.content.map((part) => part.text).join("");
}

await check("the stored chat moves with the agent into the project", async () => {
  const id = "22222222-2222-4222-8222-222222222222";
  await createChat(id, "t");
  const answer = await switchTo(id, "sendforsign");
  assert.match(answer, /"success": true/);
  assert.equal((await getChat(id))?.projectId, "sendforsign");
});

await check("and back to the orchestrator with 'none'", async () => {
  const id = "22222222-2222-4222-8222-222222222222";
  await switchTo(id, "none");
  assert.equal((await getChat(id))?.projectId ?? null, null);
});

await check("an unknown project moves nothing", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  await createChat(id, "t");
  const answer = await switchTo(id, "nope");
  assert.match(answer, /"success": false/);
  assert.equal((await getChat(id))?.projectId ?? null, null);
});

await check("a visit's chat stays where it is", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  await createChat(id, "t");
  await switchTo(id, "sendforsign", { visit: { parentChatId: "x" } });
  assert.equal((await getChat(id))?.projectId ?? null, null);
});

console.log(`\n${ran - failed}/${ran} passed`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
