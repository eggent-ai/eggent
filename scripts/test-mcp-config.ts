/**
 * A saved MCP server stays saved, whatever else the workspace is doing.
 *
 * Opening a chat writes the project's .mcp.json for the adapter; looking at a project
 * makes sure the file is there. Both at once used to lose the servers: a file is empty
 * for the moment it is being written over, and "empty" was taken for "missing".
 *
 * Run: npm run test:mcp-config
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-mcp-config-"));
process.chdir(root);
const store = await import("../src/lib/storage/project-store.ts");

let ran = 0;
let failed = 0;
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

const SERVERS = JSON.stringify({ mcpServers: { "hello-echo": { command: "echo", args: ["hello"] } } });
const project = await store.createProject({ id: "ember", name: "Ember", description: "", instructions: "", memoryMode: "isolated" } as never);
const file = store.getProjectMcpServersPath(project.id);
const ROUNDS = Number(process.env.ROUNDS ?? 400);

await check(`${ROUNDS} chats opened while the project is being looked at keep its servers`, async () => {
  const saved = await store.saveProjectMcpServersContent(project.id, SERVERS);
  assert.equal(saved.success, true);
  let lost = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    await Promise.all([
      store.ensureProjectMcpAdapterConfig(project.id),
      store.getProject(project.id),
      store.getAllProjects(),
      store.ensureProjectMcpAdapterConfig(project.id),
      store.getProject(project.id),
    ]);
    if (!fs.readFileSync(file, "utf-8").includes("hello-echo")) {
      lost += 1;
      await store.saveProjectMcpServersContent(project.id, SERVERS);
    }
  }
  assert.equal(lost, 0, `lost ${lost} times of ${ROUNDS}`);
});

await check("nobody ever reads a half-written file", async () => {
  await store.saveProjectMcpServersContent(project.id, SERVERS);
  let short = 0;
  let reading = true;
  const reader = (async () => {
    while (reading) {
      if (!(await fs.promises.readFile(file, "utf-8")).includes("hello-echo")) short += 1;
    }
  })();
  for (let round = 0; round < ROUNDS; round += 1) await store.saveProjectMcpServersContent(project.id, SERVERS);
  reading = false;
  await reader;
  assert.equal(short, 0, `${short} reads found no server`);
});

await check("a chat that opens does not touch a file that is already right", async () => {
  await store.ensureProjectMcpAdapterConfig(project.id);
  const before = fs.statSync(file).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await store.ensureProjectMcpAdapterConfig(project.id);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

await check("a project without the file gets one, and a file emptied by hand is left to the person", async () => {
  fs.rmSync(file);
  await store.getProject(project.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { mcpServers: {} });
  fs.writeFileSync(file, "");
  await store.getProject(project.id);
  assert.equal(fs.readFileSync(file, "utf-8"), "");
});

for (const scope of ["none", project.id]) {
  await check(`servers added and removed at the same moment all count (${scope})`, async () => {
    for (let round = 0; round < 50; round += 1) {
      await store.saveProjectMcpServersContent(scope, SERVERS);
      const add = (id: string) => store.upsertProjectMcpServer(scope, { id, transport: "stdio", command: "echo" } as never);
      await Promise.all([add("one"), store.deleteProjectMcpServer(scope, "hello-echo"), add("two"), store.ensureProjectMcpAdapterConfig(scope), add("three")]);
      const kept = Object.keys(JSON.parse(fs.readFileSync(store.getProjectMcpServersPath(scope), "utf-8")).mcpServers).sort();
      assert.deepEqual(kept, ["one", "three", "two"]);
    }
  });

  await check(`a list saved as a chat opens is not put back to the old one (${scope})`, async () => {
    // An HTTP server: opening a chat adds our sign-in name to it, so it does write.
    const web = (id: string) => JSON.stringify({ mcpServers: { [id]: { url: "https://mcp.example.test/mcp" } } });
    let reverted = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      await store.saveProjectMcpServersContent(scope, web("before"));
      await Promise.all([store.ensureProjectMcpAdapterConfig(scope), store.saveProjectMcpServersContent(scope, web("after"))]);
      if (!fs.readFileSync(store.getProjectMcpServersPath(scope), "utf-8").includes("after")) reverted += 1;
    }
    assert.equal(reverted, 0, `reverted ${reverted} times of ${ROUNDS}`);
  });
}

await check("a change that fails does not hold up the next one", async () => {
  fs.rmSync(file);
  fs.mkdirSync(file);
  const [broken, next] = await Promise.allSettled([
    store.saveProjectMcpServersContent(project.id, SERVERS),
    (async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return store.saveProjectMcpServersContent("none", SERVERS);
    })(),
  ]);
  assert.deepEqual([broken.status, next.status], ["rejected", "fulfilled"]);
  const queued = store.saveProjectMcpServersContent(project.id, SERVERS).catch(() => "failed");
  const after = queued.then(() => fs.rmdirSync(file)).then(() => store.saveProjectMcpServersContent(project.id, SERVERS));
  assert.equal((await after).success, true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
});

await check("a file closed to others stays closed", async () => {
  fs.chmodSync(file, 0o600);
  await store.saveProjectMcpServersContent(project.id, JSON.stringify({ mcpServers: { other: { command: "echo" } } }));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

process.chdir(os.tmpdir());
fs.rmSync(root, { recursive: true, force: true });
console.log(`${ran} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);
