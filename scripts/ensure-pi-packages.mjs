#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ensureWebSearchDefaults } from "./web-search-defaults.mjs";

// EGGENT_PI_PACKAGES replaces this list rather than extending it, so anything
// set there must repeat every entry it still wants.
const DEFAULT_PACKAGES = [
  "npm:pi-web-access",
  "npm:pi-mcp-adapter",
  "npm:@tintinweb/pi-subagents",
];

// Packages that were shipped by default and are not any more. Dropping an entry
// from DEFAULT_PACKAGES only stops new workspaces from getting it: this script
// adds and never removes, so a workspace that already persisted the source in
// its settings keeps loading the extension forever. Listing it here withdraws
// it on the next start instead.
//
// The workbook extension is here because its tool schemas are not free to
// carry. Every tool's schema is sent on every single turn, and workbook_edit
// alone measured 35 940 characters of the 71 281 in a request - half the
// payload before the user had typed anything - because its operations
// parameter is a 34 480-character union of every spreadsheet operation. The
// six workbook_* tools plus the skill the extension injects came to 44 936
// characters, and the cheapest observed request roughly doubled the day they
// arrived. Observed calls to any of them: none.
//
// Reading and editing xlsx/xlsm is still a real gap. It has to come back
// through something whose schema is not paid for on every turn by everyone
// who never opens a spreadsheet.
const RETIRED_PACKAGES = [
  "npm:@firstpick/pi-extension-workbook",
];

const MAX_ATTEMPTS = Number(process.env.EGGENT_PI_PACKAGE_INSTALL_ATTEMPTS || 3) || 3;
const LOCK_STALE_MS = Number(process.env.EGGENT_PI_PACKAGE_INSTALL_LOCK_STALE_MS || 10 * 60 * 1000) || 10 * 60 * 1000;

// Where the image keeps these packages already installed (see the Dockerfile).
// A workspace starting for the first time copies that tree instead of fetching
// the same packages from the registry, one at a time: measured, the fetch was
// 25 of the 46 seconds before a new workspace answered its first request, and
// every workspace ended up with identical files anyway.
const SEED_DIR = process.env.EGGENT_PI_PACKAGE_SEED_DIR?.trim() || "/opt/eggent-pi-seed";

// Keep per-workspace cold-start installs less aggressive. A signup burst can otherwise
// make many npm processes compete for CPU/RAM and leave partial node_modules trees.
process.env.npm_config_audit ??= "false";
process.env.npm_config_fund ??= "false";
process.env.npm_config_update_notifier ??= "false";
process.env.npm_config_progress ??= "false";
process.env.npm_config_jobs ??= "1";

function truthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readEnvFile(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function resolveAgentDir() {
  const envFile = readEnvFile(path.join(process.cwd(), ".env"));
  const explicit = process.env.PI_CODING_AGENT_DIR?.trim() || envFile.PI_CODING_AGENT_DIR?.trim();
  if (explicit) return path.resolve(explicit);

  const globalPiAgentDir = path.join(os.homedir(), ".pi", "agent");
  if (fs.existsSync(globalPiAgentDir)) return globalPiAgentDir;
  return path.join(process.cwd(), "data", "pi-agent");
}

function resolvePackages() {
  const raw = process.env.EGGENT_PI_PACKAGES?.trim();
  if (!raw) return DEFAULT_PACKAGES;
  return raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function getConfiguredPackageSources(settings) {
  const packages = Array.isArray(settings?.packages) ? settings.packages : [];
  return packages
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object" && typeof entry.source === "string") return entry.source;
      return null;
    })
    .filter(Boolean);
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
}

function cleanupNpmTempDirs(nodeModulesDir) {
  if (!fs.existsSync(nodeModulesDir)) return 0;
  let removed = 0;
  const walk = (dir, depth = 0) => {
    if (depth > 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);
      if (/^\.[^/]+-[A-Za-z0-9_-]{6,}$/.test(entry.name)) {
        rmrf(fullPath);
        removed += 1;
        continue;
      }
      // Scoped packages can contain npm temp dirs, e.g. @mistralai/.mistralai-xxxx.
      if (entry.name.startsWith("@")) walk(fullPath, depth + 1);
    }
  };
  walk(nodeModulesDir);
  return removed;
}

function cleanupPartialNpmInstall(agentDir, { full = false } = {}) {
  const npmDir = path.join(agentDir, "npm");
  const nodeModulesDir = path.join(npmDir, "node_modules");
  const removedTempDirs = cleanupNpmTempDirs(nodeModulesDir);
  if (removedTempDirs) console.warn(`Removed ${removedTempDirs} npm temp dir(s) from ${nodeModulesDir}`);
  if (full) {
    console.warn(`Removing partial npm install tree: ${nodeModulesDir}`);
    rmrf(nodeModulesDir);
    rmrf(path.join(npmDir, "package-lock.json"));
  }
}

// Only a workspace that has never had an npm tree is seeded. An existing one,
// whole or partial, is left to the installer below, which already knows how to
// repair it - copying over a tree is how two trees end up interleaved.
function seedFromImage(agentDir) {
  const source = path.join(SEED_DIR, "npm");
  const target = path.join(agentDir, "npm");
  // A copy interrupted by a stopped container stays behind under this name.
  for (const entry of fs.readdirSync(agentDir)) {
    if (entry.startsWith(".npm-seed-")) rmrf(path.join(agentDir, entry));
  }
  if (!fs.existsSync(path.join(source, "node_modules")) || fs.existsSync(target)) return false;

  // Copied beside the target and renamed into place, so that anything short of
  // a finished copy never looks like an installed tree.
  const staging = path.join(agentDir, `.npm-seed-${process.pid}`);
  const startedAt = Date.now();
  try {
    execFileSync("cp", ["-a", source, staging], { stdio: ["ignore", "ignore", "pipe"] });
    fs.renameSync(staging, target);
  } catch (error) {
    rmrf(staging);
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Could not copy pi packages from the image, installing them instead: ${message}`);
    return false;
  }
  console.log(`Copied pi packages from the image in ${Date.now() - startedAt} ms`);
  return true;
}

/**
 * Whether whoever took the lock is certainly not running any more: a container
 * recreated in the middle of its first start leaves the lock behind, and the
 * next one used to wait ten minutes for it. Another host name is the container
 * before this one; a process number that is this very process's, or nobody's,
 * is the same container restarted.
 */
function holderIsGone(lockPath) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    if (holder.host && holder.host !== os.hostname()) return true;
    if (!Number.isInteger(holder.pid)) return false;
    if (holder.pid === process.pid) return true;
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function withInstallLock(agentDir, fn) {
  const lockPath = path.join(agentDir, ".ensure-pi-packages.lock");
  const lockPayload = () => JSON.stringify({ pid: process.pid, host: os.hostname(), createdAt: new Date().toISOString() }) + "\n";
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, lockPayload());
      fs.closeSync(fd);
      try {
        return await fn();
      } finally {
        rmrf(lockPath);
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS || holderIsGone(lockPath);
      } catch {
        stale = true;
      }
      if (stale) {
        console.warn(`Removing stale pi package install lock: ${lockPath}`);
        rmrf(lockPath);
        continue;
      }
      console.log(`Waiting for pi package install lock: ${lockPath}`);
      await sleep(2000);
    }
  }
}

async function ensureOnce({ agentDir, packages, seeded, DefaultPackageManager, SettingsManager }) {
  const settingsManager = SettingsManager.create(process.cwd(), agentDir);
  const packageManager = new DefaultPackageManager({
    cwd: process.cwd(),
    agentDir,
    settingsManager,
  });
  packageManager.setProgressCallback?.((event) => {
    const message = event?.message || event?.source || "";
    if (message) console.log(`[pi-package] ${message}`);
  });

  const globalSettings = settingsManager.getGlobalSettings();
  const configuredSources = getConfiguredPackageSources(globalSettings);
  let changed = false;

  for (const source of packages) {
    const configured = configuredSources.some((existing) =>
      packageManager.packageSourcesMatch(existing, source, "user")
    );

    const installedPath = packageManager.getInstalledPath(source, "user");
    const installed = installedPath && fs.existsSync(installedPath);

    if (configured && installed) {
      console.log(`Pi package already ready: ${source}`);
      continue;
    }

    if (configured && !installed) {
      console.log(`Installing missing pi package files: ${source}`);
      await packageManager.install(source, { local: false });
      changed = true;
      continue;
    }

    // The files were copied from the image a moment ago, so they are exactly
    // what installing this source would have produced: it only has to be
    // written into the settings. Files found any other way are still
    // reinstalled, since nothing here can tell a whole tree from a torn one.
    if (seeded && installed) {
      packageManager.addSourceToSettings(source, { local: false });
      configuredSources.push(source);
      console.log(`Pi package ready from the image: ${source}`);
      changed = true;
      continue;
    }

    console.log(`Installing pi package: ${source}`);
    await packageManager.installAndPersist(source, { local: false });
    configuredSources.push(source);
    changed = true;
  }

  // Withdraw anything retired. Only the settings entry is removed: without it pi
  // does not load the extension and its tools stop being sent to the model,
  // which is the whole point. The files under npm/node_modules are left alone
  // deliberately - they cost half a megabyte, and removing package trees while
  // another workspace may be installing into the same shape is how the
  // ENOTEMPTY failures of the signup burst happened.
  //
  // A source that is also in the requested list is left in place, so setting
  // EGGENT_PI_PACKAGES to ask for one back still works.
  const retiredNow = RETIRED_PACKAGES.filter(
    (retired) => !packages.some((wanted) => packageManager.packageSourcesMatch(wanted, retired, "user"))
  );
  if (retiredNow.length > 0) {
    const kept = (Array.isArray(globalSettings?.packages) ? globalSettings.packages : []).filter((entry) => {
      const source = typeof entry === "string" ? entry : entry?.source;
      if (typeof source !== "string") return true;
      return !retiredNow.some((retired) => packageManager.packageSourcesMatch(source, retired, "user"));
    });
    const configuredCount = Array.isArray(globalSettings?.packages) ? globalSettings.packages.length : 0;
    if (kept.length !== configuredCount) {
      settingsManager.setPackages(kept);
      changed = true;
      console.log(`Withdrew retired pi package(s): ${retiredNow.join(", ")}`);
    }
  }

  if (changed) {
    await settingsManager.flush();
    console.log(`Pi packages ensured in ${agentDir}`);
  } else {
    console.log(`Pi packages already ensured in ${agentDir}`);
  }
}

async function ensureWithRetries({ agentDir, packages }) {
  const { DefaultPackageManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  let seeded = seedFromImage(agentDir);
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      cleanupPartialNpmInstall(agentDir, { full: false });
      await ensureOnce({ agentDir, packages, seeded, DefaultPackageManager, SettingsManager });
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Pi package ensure attempt ${attempt}/${MAX_ATTEMPTS} failed: ${message}`);
      // The retry below removes the tree, so what it finds next is no longer
      // the copy from the image.
      if (attempt < MAX_ATTEMPTS) seeded = false;
      cleanupPartialNpmInstall(agentDir, { full: attempt < MAX_ATTEMPTS });
      if (attempt < MAX_ATTEMPTS) {
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastError;
}

if (truthy(process.env.EGGENT_SKIP_PI_PACKAGE_INSTALL)) {
  console.log("Skipping pi package install (EGGENT_SKIP_PI_PACKAGE_INSTALL is set).");
  process.exit(0);
}

const packages = resolvePackages();
if (packages.length === 0) {
  console.log("No Eggent-managed pi packages requested.");
  process.exit(0);
}

const agentDir = resolveAgentDir();
process.env.PI_CODING_AGENT_DIR = agentDir;
fs.mkdirSync(agentDir, { recursive: true });

await withInstallLock(agentDir, () => ensureWithRetries({ agentDir, packages }));

// After the install, because the route depends on the version it left behind.
if (!["0", "false", "off", "no"].includes(String(process.env.EGGENT_WEB_SEARCH_DEFAULTS || "").toLowerCase())) {
  ensureWebSearchDefaults(agentDir);
}
