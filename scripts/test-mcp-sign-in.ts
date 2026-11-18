/**
 * Signing an MCP server out, and removing it, from the settings page.
 *
 * Drives src/lib/mcp/sign-in.ts against a stand-in adapter storage module laid
 * out where the real one is installed. No network, no credential. Node 22:
 *   npm run test:mcp-sign-in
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-sign-in-"));
process.chdir(root);
const agentDir = path.join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.EGGENT_MCP_OAUTH_STORE = "keyring";
fs.mkdirSync(path.join(root, "data", "projects"), { recursive: true });

// A stand-in for pi-mcp-adapter's dist/mcp-auth.js: one JSON file of signed-in names.
const dist = path.join(agentDir, "npm", "node_modules", "pi-mcp-adapter", "dist");
fs.mkdirSync(dist, { recursive: true });
const store = path.join(agentDir, "signed-in.json");
fs.writeFileSync(path.join(dist, "mcp-auth.js"), `
import fs from "node:fs";
const file = ${JSON.stringify(store)};
const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return []; } };
export function hasStoredTokens(name, options) { if (options?.credentialStore !== "test") throw new Error("options not passed"); return read().includes(name); }
export function removeAuthEntry(name, options) { if (options?.credentialStore !== "test") throw new Error("options not passed"); fs.writeFileSync(file, JSON.stringify(read().filter((n) => n !== name))); }
export function getAuthStorageOptions() { return { credentialStore: "test" }; }
`);
fs.writeFileSync(path.join(dist, "..", "package.json"), JSON.stringify({ name: "pi-mcp-adapter", type: "module" }));
const signIn = (names: string[]) => fs.writeFileSync(store, JSON.stringify(names));

const { mcpSignedIn, mcpSignOut, scopesUsingMcpServer } = await import("../src/lib/mcp/sign-in.ts");
const projects = await import("../src/lib/storage/project-store.ts");

await check("a signed-in server reads as signed in, another as not", async () => {
  signIn(["sendforsign"]);
  assert.equal(await mcpSignedIn("sendforsign"), true);
  assert.equal(await mcpSignedIn("other"), false);
});

await check("signing out forgets it, through the adapter's own store with its options", async () => {
  signIn(["sendforsign", "keep"]);
  assert.equal(await mcpSignOut("sendforsign"), true);
  assert.equal(await mcpSignedIn("sendforsign"), false);
  assert.equal(await mcpSignedIn("keep"), true);
});

await check("no adapter installed: unknown, and signing out says it could not", async () => {
  const moved = `${dist}-away`;
  fs.renameSync(dist, moved);
  try {
    assert.equal(await mcpSignedIn("keep"), null);
    assert.equal(await mcpSignOut("keep"), false);
  } finally {
    fs.renameSync(moved, dist);
  }
});

await check("another scope naming the same server is found, so removing here keeps the sign-in", async () => {
  await projects.createProject({ id: "a", name: "A" } as never);
  await projects.createProject({ id: "b", name: "B" } as never);
  for (const id of ["a", "b"]) await projects.upsertProjectMcpServer(id, { id: "sendforsign", transport: "http", url: "https://x.example.test/mcp" } as never);
  assert.deepEqual(await scopesUsingMcpServer("sendforsign", "a"), ["b"]);
  await projects.deleteProjectMcpServer("b", "sendforsign");
  assert.deepEqual(await scopesUsingMcpServer("sendforsign", "a"), []);
});

console.log(`\n${ran - failed}/${ran} passed`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
