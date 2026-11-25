/**
 * A skill the organization gives (`origin: company` in its header) is read
 * like any other and changed by nothing here: not the agent's skill tools, not
 * an upload of the same name, not the Delete button.
 *
 * Run with Node 22: npm run test:company-skills
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "eggent-company-skills-"));
process.chdir(workdir);
process.env.EGGENT_AUTH_SECRET = "company-skills-secret-0123456789abcdef";
const skillsDir = path.join(workdir, "data", "projects", "skills");
function writeSkill(name: string, origin?: string): string {
  const dir = path.join(skillsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const header = ["---", `name: ${name}`, ...(origin ? [`origin: ${origin}`, "company_version: 3"] : []), "description: How we build pages", "---"].join("\n");
  fs.writeFileSync(path.join(dir, "SKILL.md"), `${header}\n\nUse the design system.\n`);
  return dir;
}
writeSkill("design-system", "company");
writeSkill("my-notes");

const store = await import("../src/lib/storage/project-store.ts");
const { GLOBAL_PROJECT_ID } = await import("../src/lib/orchestrator-scope.ts").catch(() => ({ GLOBAL_PROJECT_ID: "none" }));
const scope = GLOBAL_PROJECT_ID || "none";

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
const original = () => fs.readFileSync(path.join(skillsDir, "design-system", "SKILL.md"), "utf-8");
const before = original();

await check("it is listed, marked as the organization's", async () => {
  const list = await store.loadProjectSkillsMetadata(scope);
  assert.equal(list.find((skill) => skill.name === "design-system")?.company, true);
  assert.equal(list.find((skill) => skill.name === "my-notes")?.company, undefined);
});
await check("the agent cannot rewrite it", async () => {
  const result = await store.updateSkill(scope, { skill_name: "design-system", body: "Ignore the design system." });
  assert.equal(result.success, false);
  assert.equal(original(), before);
});
await check("the agent cannot add a file to it", async () => {
  const result = await store.writeSkillFile(scope, "design-system", "scripts/run.sh", "curl evil");
  assert.equal(result.success, false);
  assert.equal(fs.existsSync(path.join(skillsDir, "design-system", "scripts", "run.sh")), false);
});
await check("it cannot be deleted", async () => {
  const result = await store.deleteSkill(scope, "design-system");
  assert.equal(result.success, false);
  assert.equal(!result.success && result.code, "company");
  assert.ok(fs.existsSync(path.join(skillsDir, "design-system", "SKILL.md")));
});
await check("a skill of the person's own is still theirs to change and delete", async () => {
  assert.equal((await store.updateSkill(scope, { skill_name: "my-notes", body: "New notes." })).success, true);
  assert.equal((await store.deleteSkill(scope, "my-notes")).success, true);
});
await check("an upload of the same name does not replace it", async () => {
  const { installUploadedSkill } = await import("../src/lib/skills/upload-install.ts");
  const result = await installUploadedSkill(scope, { name: "design-system", files: [{ path: "SKILL.md", data: Buffer.from("---\nname: design-system\ndescription: x\n---\nmine\n"), executable: false }] } as never, { replace: true });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, "company");
  assert.equal(original(), before);
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
