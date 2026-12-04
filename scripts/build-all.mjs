#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareAllBinaries, sha256File } from "./prepare-binaries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const UPSTREAM_DIR = path.join(PROJECT_ROOT, "upstream");
const PATCHES_DIR = path.join(PROJECT_ROOT, "patches");
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache");
const BUNDLE_DIR = path.join(PROJECT_ROOT, "runtime-bundle", "_oneuptime_bundle");
const ARCHIVES_DIR = path.join(BUNDLE_DIR, "archives");

const CORE_FEATURE_SETS = new Set([
  "Accounts",
  "BaseAPI",
  "Dashboard",
  "Frontend",
  "Identity",
  "Notification",
  "StatusPage",
  "Telemetry",
  "Workers",
]);
const KEPT_LOCALE_FILES = new Set(["en.json", "zh-CN.json"]);

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: "inherit",
      ...opts,
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command failed (${code}): ${cmd} ${args.join(" ")}`));
      }
    });
  });
}

async function ensureUpstreamPresent() {
  const sentinel = path.join(UPSTREAM_DIR, "packages", "App", "Index.ts");
  if (fs.existsSync(sentinel)) {
    return;
  }
  console.log("[build] upstream/ submodule not populated; initializing shallow checkout...");
  try {
    await run("git", ["submodule", "update", "--init", "--depth", "1", "upstream"], {
      cwd: PROJECT_ROOT,
    });
  } catch {
    await run("git", ["submodule", "update", "--init", "upstream"], {
      cwd: PROJECT_ROOT,
    });
  }
  if (!fs.existsSync(sentinel)) {
    throw new Error(
      "upstream/ submodule is missing required OneUptime sources after initialization.",
    );
  }
}

function getPatchFiles() {
  if (!fs.existsSync(PATCHES_DIR)) return [];
  return fs
    .readdirSync(PATCHES_DIR)
    .filter((f) => f.endsWith(".patch"))
    .sort()
    .map((f) => path.join(PATCHES_DIR, f));
}

function computeSourceHash() {
  const hash = crypto.createHash("sha256");
  const head = spawnSync("git", ["-C", UPSTREAM_DIR, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  if (head.status === 0 && head.stdout.trim()) {
    hash.update(`upstream:${head.stdout.trim()}\n`);
  } else {
    const verPath = path.join(UPSTREAM_DIR, "VERSION");
    const ver = fs.existsSync(verPath) ? fs.readFileSync(verPath, "utf8").trim() : "unknown";
    hash.update(`upstream-ver:${ver}\n`);
  }
  for (const patchFile of getPatchFiles()) {
    hash.update(`patch:${path.basename(patchFile)}\n`);
    hash.update(fs.readFileSync(patchFile));
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 16);
}

function shouldCopyUpstreamRelPath(rel) {
  if (!rel) return true;
  const parts = rel.split("/");
  const base = parts[parts.length - 1];

  // Never include git metadata, node_modules, lockfiles, Docker templates, Tests, or ee/
  if (
    parts.includes(".git") ||
    parts.includes("node_modules") ||
    parts[0] === "ee" ||
    base === "package-lock.json" ||
    base === "Dockerfile.tpl" ||
    /^tsconfig\.tests.*\.json$/.test(base)
  ) {
    return false;
  }

  // Prune per-package Tests and non-runtime directories
  if (
    rel === "packages/Common/Tests" ||
    rel.startsWith("packages/Common/Tests/") ||
    rel === "packages/Common/Scripts/NpmPackage" ||
    rel.startsWith("packages/Common/Scripts/NpmPackage/") ||
    rel === "packages/App/Tests" ||
    rel.startsWith("packages/App/Tests/") ||
    rel === "packages/Probe/Tests" ||
    rel.startsWith("packages/Probe/Tests/") ||
    rel === "packages/Probe/Install" ||
    rel.startsWith("packages/Probe/Install/")
  ) {
    return false;
  }

  // Keep only core FeatureSets under packages/App/FeatureSet (+ BrowserRecorder/Manifest.ts)
  if (parts[0] === "packages" && parts[1] === "App" && parts[2] === "FeatureSet" && parts.length >= 4) {
    const fsName = parts[3];
    if (fsName === "BrowserRecorder") {
      return parts.length === 4 || rel === "packages/App/FeatureSet/BrowserRecorder/Manifest.ts";
    }
    if (!CORE_FEATURE_SETS.has(fsName)) {
      return false;
    }
    // Keep only en.json and zh-CN.json under Dashboard locales to save space
    if (
      fsName === "Dashboard" &&
      base.endsWith(".json") &&
      (rel.startsWith("packages/App/FeatureSet/Dashboard/src/Locales/") ||
        rel.startsWith("packages/App/FeatureSet/Dashboard/i18n/Progress/"))
    ) {
      return KEPT_LOCALE_FILES.has(base);
    }
  }

  return true;
}

function stagePrunedUpstream(stage) {
  const corePackages = ["packages/Common", "packages/App", "packages/Probe"];
  for (const pkgRel of corePackages) {
    const srcDir = path.join(UPSTREAM_DIR, pkgRel);
    const dstDir = path.join(stage, pkgRel);
    fs.mkdirSync(path.dirname(dstDir), { recursive: true });
    fs.cpSync(srcDir, dstDir, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(UPSTREAM_DIR, src).split(path.sep).join("/");
        return shouldCopyUpstreamRelPath(rel);
      },
    });
  }
  if (fs.existsSync(path.join(stage, "ee"))) {
    throw new Error("Enterprise directory ee/ must not be staged.");
  }
}

async function applyPatches(stage) {
  const patches = getPatchFiles();
  if (patches.length === 0) {
    throw new Error(`No patch files found in ${PATCHES_DIR}`);
  }
  const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
  for (const patchFile of patches) {
    const name = path.basename(patchFile);
    console.log(`[build] applying patch ${name}...`);
    if (hasGit) {
      await run("git", ["apply", "--whitespace=nowarn", patchFile], { cwd: stage });
    } else {
      await run("patch", ["-p1", "-i", patchFile], { cwd: stage });
    }
  }
}

function ensureCommonSymlink(pkgDir, commonDir) {
  const nmCommon = path.join(pkgDir, "node_modules", "Common");
  fs.mkdirSync(path.join(pkgDir, "node_modules"), { recursive: true });
  try {
    fs.rmSync(nmCommon, { recursive: true, force: true });
  } catch {
    // ignore
  }
  const relTarget = path.relative(path.join(pkgDir, "node_modules"), commonDir);
  fs.symlinkSync(relTarget, nmCommon, "dir");
}

function removeIfExists(p) {
  if (fs.existsSync(p)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
}

async function extractBundledNode(nodeArchive) {
  const nodeDir = path.join(os.tmpdir(), "oneuptime-acde-build-node");
  const nodeBin = path.join(nodeDir, "bin", "node");
  if (fs.existsSync(nodeBin)) {
    return nodeBin;
  }
  fs.mkdirSync(nodeDir, { recursive: true });
  await run("tar", ["-xzf", nodeArchive, "-C", nodeDir]);
  fs.chmodSync(nodeBin, 0o755);
  return nodeBin;
}

async function buildOneUptimeRuntime(nodeBin) {
  await ensureUpstreamPresent();
  const srcHash = computeSourceHash();
  const cachedArchive = path.join(
    CACHE_DIR,
    `oneuptime-runtime-${srcHash}.tar.gz`,
  );
  const outArchive = path.join(ARCHIVES_DIR, "oneuptime-linux-x64.tar.gz");

  if (fs.existsSync(cachedArchive) && fs.statSync(cachedArchive).size > 0) {
    fs.copyFileSync(cachedArchive, outArchive);
    console.log(`[build] oneuptime runtime ready from cache (${srcHash})`);
    return;
  }

  const stage = path.join(os.tmpdir(), "oneuptime-acde-build-stage");
  removeIfExists(stage);
  fs.mkdirSync(stage, { recursive: true });

  try {
    console.log("[build] staging pruned core OneUptime packages from upstream/ (excluding ee/)...");
    stagePrunedUpstream(stage);
    await applyPatches(stage);

  const commonDir = path.join(stage, "packages", "Common");
  const appDir = path.join(stage, "packages", "App");
  const probeDir = path.join(stage, "packages", "Probe");
  const accountsDir = path.join(appDir, "FeatureSet", "Accounts");
  const dashboardDir = path.join(appDir, "FeatureSet", "Dashboard");
  const statusPageDir = path.join(appDir, "FeatureSet", "StatusPage");

  const installEnv = {
    ...process.env,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    npm_config_audit: "false",
    npm_config_fund: "false",
    PATH: `${path.dirname(nodeBin)}:${process.env.PATH || ""}`,
  };

  const installWithBun = async (dir, label) => {
    console.log(`[build] installing dependencies for ${label}...`);
    await run(
      "bun",
      ["install", "--no-save", "--ignore-scripts"],
      { cwd: dir, env: installEnv },
    );
  };

  // Install Common first (esbuild needs its postinstall/platform binary, so allow scripts for Common or run esbuild binary check)
  console.log("[build] installing dependencies for Common...");
  await run("bun", ["install", "--no-save"], {
    cwd: commonDir,
    env: installEnv,
  });

  // Install App, Probe, and the 3 core frontends in sequence (fast with Bun global cache)
  for (const [dir, label] of [
    [appDir, "App"],
    [probeDir, "Probe"],
    [accountsDir, "Frontend/Accounts"],
    [dashboardDir, "Frontend/Dashboard"],
    [statusPageDir, "Frontend/StatusPage"],
  ]) {
    await installWithBun(dir, label);
    ensureCommonSymlink(dir, commonDir);
  }

  // Build the 3 core frontends (Accounts, Dashboard, StatusPage) BEFORE precompiling Common/App TS->JS
  const feEnv = {
    ...installEnv,
    NODE_ENV: "production",
    PRODUCTION: "true",
    ONEUPTIME_EDITION: "community",
    NODE_OPTIONS: "--max-old-space-size=4096",
  };

  console.log("[build] building Frontend/Accounts...");
  await run(nodeBin, ["esbuild.config.js"], { cwd: accountsDir, env: feEnv });

  console.log("[build] building Frontend/Dashboard...");
  await run(nodeBin, ["scripts/generate-sw.js"], {
    cwd: dashboardDir,
    env: feEnv,
  });
  await run(nodeBin, ["esbuild.config.js"], { cwd: dashboardDir, env: feEnv });

  console.log("[build] building Frontend/StatusPage...");
  await run(nodeBin, ["esbuild.config.js"], { cwd: statusPageDir, env: feEnv });

  // Clean up frontend node_modules and TypeScript sources now that bundles are built into public/dist
  for (const feDir of [accountsDir, dashboardDir, statusPageDir]) {
    removeIfExists(path.join(feDir, "node_modules"));
    removeIfExists(path.join(feDir, "src"));
    removeIfExists(path.join(feDir, "i18n"));
  }

  // Precompile Common, App, and Probe TypeScript to JavaScript (with TypeORM decorator metadata)
  const precompileScript = path.join(
    commonDir,
    "Server",
    "Utils",
    "TsNode",
    "Precompile.js",
  );
  const jobs = String(Math.max(1, Math.min(os.cpus().length, 4)));

  console.log(`[build] precompiling App + Common TS -> JS (${jobs} jobs)...`);
  await run(
    nodeBin,
    [
      "--max-old-space-size=4096",
      precompileScript,
      "--project",
      path.join(appDir, "tsconfig.json"),
      "--root",
      appDir,
      "--root",
      commonDir,
      "--jobs",
      jobs,
    ],
    { cwd: appDir, env: installEnv },
  );

  console.log(`[build] precompiling Probe TS -> JS (${jobs} jobs)...`);
  await run(
    nodeBin,
    [
      "--max-old-space-size=4096",
      precompileScript,
      "--project",
      path.join(probeDir, "tsconfig.json"),
      "--root",
      probeDir,
      "--jobs",
      jobs,
    ],
    { cwd: probeDir, env: installEnv },
  );

  // Prune heavy build-only / frontend-only / test-only packages from runtime node_modules
  console.log("[build] pruning heavy build-only packages...");
  const commonPruneList = [
    "typescript",
    "ts-node",
    "ts-jest",
    "jest",
    "jest-environment-jsdom",
    "esbuild",
    "@esbuild",
    "mermaid",
    "recharts",
    "reactflow",
    "react-syntax-highlighter",
    "react-big-calendar",
    "react-beautiful-dnd",
    "react-dropzone",
    "react-select",
    "react-spinners",
    "react-toggle",
    "react-test-renderer",
    "sass",
    "@faker-js",
    "@kusto",
    "@testing-library",
    "@types",
    "puppeteer",
    "cytoscape",
    "katex",
    "d3",
    "refractor",
    "prismjs",
  ];
  for (const pkg of commonPruneList) {
    removeIfExists(path.join(commonDir, "node_modules", pkg));
  }
  const serverDevPrune = [
    "typescript",
    "ts-node",
    "ts-jest",
    "jest",
    "nodemon",
    "tailwindcss",
    "postcss",
    "autoprefixer",
    "@types",
  ];
  for (const pkg of serverDevPrune) {
    removeIfExists(path.join(appDir, "node_modules", pkg));
    removeIfExists(path.join(probeDir, "node_modules", pkg));
  }
  removeIfExists(path.join(appDir, "node_modules", "aedes", "examples"));

  // Strip .ts / .tsx / .js.map files outside node_modules to shrink runtime bundle (all server code runs precompiled .js)
  const stripCompiledSources = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stripCompiledSources(full);
      } else if (entry.isFile()) {
        if (
          entry.name.endsWith(".ts") ||
          entry.name.endsWith(".tsx") ||
          entry.name.endsWith(".js.map")
        ) {
          fs.rmSync(full, { force: true });
        }
      }
    }
  };
  for (const dir of [commonDir, appDir, probeDir]) {
    stripCompiledSources(dir);
  }

  // Pack compiled runtime into single tar.gz in local tmpdir first for fast IO
  console.log("[build] packing oneuptime-linux-x64.tar.gz...");
  const tmpArchive = path.join(os.tmpdir(), `oneuptime-runtime-${srcHash}-${process.pid}.tar.gz`);
  await run("tar", [
    "-czf",
    tmpArchive,
    "-C",
    stage,
    "packages/Common",
    "packages/App",
    "packages/Probe",
  ]);
  if (!process.env.CI) {
    fs.mkdirSync(path.dirname(cachedArchive), { recursive: true });
    fs.copyFileSync(tmpArchive, cachedArchive);
  }
  fs.copyFileSync(tmpArchive, outArchive);
  fs.rmSync(tmpArchive, { force: true });
  console.log(
    `[build] oneuptime runtime packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
  );
  } finally {
    removeIfExists(stage);
  }
}

async function syncFrontendModulesToPublic(oneuptimeArchive) {
  // Dopame OS (libacde) requires all <script type="module"> scripts and their dynamic ES module
  // chunks to be served as local static files from .acde/web/ (copied from public/ by acdev build).
  const publicRoot = path.join(PROJECT_ROOT, "public");
  const mapping = [
    ["packages/App/FeatureSet/Accounts/public/dist", path.join(publicRoot, "accounts", "dist")],
    ["packages/App/FeatureSet/Dashboard/public/dist", path.join(publicRoot, "dashboard", "dist")],
    ["packages/App/FeatureSet/StatusPage/public/dist", path.join(publicRoot, "status-page", "dist")],
  ];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ou-pub-"));
  try {
    await run("tar", [
      "-xzf",
      oneuptimeArchive,
      "-C",
      stage,
      ...mapping.map(([src]) => src),
    ]);
    for (const [src, dst] of mapping) {
      removeIfExists(dst);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(path.join(stage, src), dst, { recursive: true });
    }
    console.log("[build] synced Accounts/Dashboard/StatusPage ES module dist/ into public/");
  } finally {
    removeIfExists(stage);
  }
}

async function main() {
  if (process.argv.includes("--verify-stage")) {
    await ensureUpstreamPresent();
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "oneuptime-stage-verify-"));
    try {
      stagePrunedUpstream(stage);
      await applyPatches(stage);
      console.log(
        `[build] verify-stage OK (sourceHash=${computeSourceHash()}, stage=${stage})`,
      );
    } finally {
      removeIfExists(stage);
    }
    return;
  }

  if (process.env.SKIP_ONEUPTIME_BUILD === "1") {
    console.log("[build] SKIP_ONEUPTIME_BUILD=1, skipping.");
    return;
  }

  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
  const t0 = Date.now();

  const versions = await prepareAllBinaries();
  const nodeBin = await extractBundledNode(
    path.join(ARCHIVES_DIR, "node-linux-x64.tar.gz"),
  );
  await buildOneUptimeRuntime(nodeBin);
  await syncFrontendModulesToPublic(path.join(ARCHIVES_DIR, "oneuptime-linux-x64.tar.gz"));

  const archiveFiles = [
    "node-linux-x64.tar.gz",
    "postgres-linux-x64.tar.gz",
    "redis-linux-x64.tar.gz",
    "clickhouse-linux-x64.tar.gz",
    "oneuptime-linux-x64.tar.gz",
  ];
  removeIfExists(path.join(ARCHIVES_DIR, "postgres-linux-x64.tar.xz"));

  const archives = {};
  const overallHash = crypto.createHash("sha256");
  for (const name of archiveFiles) {
    const fp = path.join(ARCHIVES_DIR, name);
    const sha = sha256File(fp);
    const size = fs.statSync(fp).size;
    archives[name] = { sha256: sha, size };
    overallHash.update(`${name}:${sha}\n`);
  }

  const manifest = {
    buildId: overallHash.digest("hex").slice(0, 16),
    builtAt: new Date().toISOString(),
    versions,
    archives,
  };

  fs.writeFileSync(
    path.join(BUNDLE_DIR, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );

  // Clean up any leftover 2.0.7 worker artifacts if present
  removeIfExists(path.join(BUNDLE_DIR, "orchestrator.mjs"));
  removeIfExists(path.join(BUNDLE_DIR, "launcher.sh"));

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `[build] all OneUptime bundle artifacts ready in ${elapsed}s (buildId=${manifest.buildId})`,
  );
}

main().catch((err) => {
  console.error("[build] failed:", err);
  process.exit(1);
});
