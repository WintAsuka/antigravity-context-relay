#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(__dirname, "..");

const COPY_FILES = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
];

const COPY_DIRS = [
  "assets",
  "lib",
  "hooks",
  "mcp",
  "rules",
  "scripts",
  "sidecars",
  "skills",
];

export function resolvePluginTargetDir(argv = process.argv.slice(2), env = process.env) {
  const customIdx = argv.indexOf("--target");
  if (customIdx >= 0 && argv[customIdx + 1]) {
    return path.resolve(argv[customIdx + 1]);
  }
  const isWorkspace = argv.includes("--workspace") || argv.includes("-w");
  if (isWorkspace) {
    return path.join(process.cwd(), ".gemini", "plugins", "auto-handoff");
  }
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini");
  return path.join(geminiDir, "config", "plugins", "auto-handoff");
}

function copyFilteredDir(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".data" || entry.name === "node_modules") continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(src, dest);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dest);
    }
  }
}

export function installPlugin({
  sourceRoot = SOURCE_ROOT,
  targetDir,
  link = false,
  force = false,
  dryRun = false,
  uninstall = false,
}) {
  if (uninstall) {
    const existed = fs.existsSync(targetDir);
    if (!dryRun && existed) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return { action: "uninstall", targetDir, existed, dryRun };
  }

  if (link) {
    if (!dryRun) {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(sourceRoot, targetDir, linkType);
    }
    return { action: "link", sourceRoot, targetDir, dryRun };
  }

  const copied = [];
  if (!dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  for (const file of COPY_FILES) {
    const src = path.join(sourceRoot, file);
    const dest = path.join(targetDir, file);
    if (fs.existsSync(src)) {
      if (!dryRun) fs.copyFileSync(src, dest);
      copied.push(file);
    }
  }

  for (const dir of COPY_DIRS) {
    const srcDir = path.join(sourceRoot, dir);
    const destDir = path.join(targetDir, dir);
    if (fs.existsSync(srcDir)) {
      if (!dryRun) copyFilteredDir(srcDir, destDir);
      copied.push(`${dir}/`);
    }
  }

  // Preserve user config.json and prompts/custom.md unless --force
  const configSrc = path.join(sourceRoot, "config.json");
  const configDest = path.join(targetDir, "config.json");
  if (fs.existsSync(configSrc) && (force || !fs.existsSync(configDest))) {
    if (!dryRun) fs.copyFileSync(configSrc, configDest);
    copied.push("config.json");
  }

  const promptSrcDir = path.join(sourceRoot, "prompts");
  const promptDestDir = path.join(targetDir, "prompts");
  const defaultPromptSrc = path.join(promptSrcDir, "default.md");
  const defaultPromptDest = path.join(promptDestDir, "default.md");
  if (fs.existsSync(defaultPromptSrc)) {
    if (!dryRun) {
      fs.mkdirSync(promptDestDir, { recursive: true });
      fs.copyFileSync(defaultPromptSrc, defaultPromptDest);
    }
    copied.push("prompts/default.md");
  }

  const presetsSrcDir = path.join(promptSrcDir, "presets");
  const presetsDestDir = path.join(promptDestDir, "presets");
  if (fs.existsSync(presetsSrcDir)) {
    if (!dryRun) copyFilteredDir(presetsSrcDir, presetsDestDir);
    copied.push("prompts/presets/");
  }

  return { action: "copy", sourceRoot, targetDir, copied, dryRun };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Antigravity Auto Handoff Installer

Usage:
  node scripts/install.mjs [options]

Options:
  --link            Symlink/Junction plugin directory to this repo (live dev sync)
  --force           Overwrite existing config.json when copying
  --workspace, -w   Install into ./.gemini/plugins/auto-handoff instead of global
  --target <dir>    Custom target plugin directory
  --uninstall       Remove installed plugin directory
  --dry-run         Preview actions without touching disk`);
    return;
  }

  const targetDir = resolvePluginTargetDir(argv);
  const res = installPlugin({
    targetDir,
    link: argv.includes("--link"),
    force: argv.includes("--force"),
    dryRun: argv.includes("--dry-run"),
    uninstall: argv.includes("--uninstall"),
  });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
}

const isEntry =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  main();
}
