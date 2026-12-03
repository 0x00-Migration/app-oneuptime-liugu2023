#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareAllBinaries, sha256File } from "./prepare-binaries.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const ONEUPTIME_SRC = path.join(PROJECT_ROOT, "oneuptime");
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache");
const BUNDLE_DIR = path.join(PROJECT_ROOT, "runtime-bundle", "_oneuptime_bundle");
const ARCHIVES_DIR = path.join(BUNDLE_DIR, "archives");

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

function hashDirectory(rootDir) {
  const hash = crypto.createHash("sha256");
  const walk = (dir, rel = "") => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, r);
      } else if (entry.isFile()) {
        const st = fs.statSync(full);
        hash.update(`${r}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      }
    }
  };
  walk(rootDir);
  return hash.digest("hex").slice(0, 16);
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
  const srcHash = hashDirectory(ONEUPTIME_SRC);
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
    console.log("[build] copying pruned OneUptime sources into build stage...");
    fs.cpSync(ONEUPTIME_SRC, stage, { recursive: true });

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
