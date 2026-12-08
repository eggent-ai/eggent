// A container recreated in the middle of its first start leaves the package
// lock behind. The next start must take it at once, and a lock somebody still
// holds must be waited for.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "ensure-pi-packages.mjs");
async function run(lock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lock-"));
  const seed = path.join(dir, "seed", "npm", "node_modules");
  fs.mkdirSync(seed, { recursive: true });
  const agent = path.join(dir, "agent");
  fs.mkdirSync(agent);
  fs.writeFileSync(path.join(agent, ".ensure-pi-packages.lock"), JSON.stringify(lock));
  const child = spawn(process.execPath, [script], { env: { ...process.env, PI_CODING_AGENT_DIR: agent, EGGENT_PI_PACKAGES: "none", EGGENT_PI_SEED_DIR: path.join(dir, "seed") } });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  await new Promise((resolve) => { const t = setTimeout(resolve, 2500); child.on("exit", () => { clearTimeout(t); resolve(); }); });
  child.kill("SIGKILL");
  fs.rmSync(dir, { recursive: true, force: true });
  return /Removing stale/.test(out) ? "taken" : /Waiting for/.test(out) ? "waits" : out;
}
const now = new Date().toISOString();
assert.equal(await run({ pid: process.pid, host: "the-container-before", createdAt: now }), "taken");
assert.equal(await run({ pid: 2 ** 22 + 12345, createdAt: now }), "taken");
assert.equal(await run({ pid: process.pid, host: os.hostname(), createdAt: now }), "waits");
console.log("pi package lock: 3/3 passed");
