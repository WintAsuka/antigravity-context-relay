#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeLanguage } from "../lib/config.mjs";
import { syncStaticLocaleFiles } from "../lib/i18n.mjs";
import { isMainEntry } from "../lib/paths.mjs";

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
  "locales",
  "hooks",
  "mcp",
  "rules",
  "scripts",
  "sidecars",
  "skills",
];

function pathExistsOrSymlink(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function resolvePluginTargetDir(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" && i + 1 < argv.length) {
      return path.resolve(argv[i + 1]);
    }
    if (arg.startsWith("--target=")) {
      const val = arg.slice(9).trim();
      if (val) return path.resolve(val);
    }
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
  lang = "",
}) {
  if (uninstall) {
    const existed = pathExistsOrSymlink(targetDir);
    if (!dryRun && existed) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return { action: "uninstall", targetDir, existed, dryRun };
  }

  const explicitLang = String(lang || "").trim();
  const configSrc = path.join(sourceRoot, "config.json");
  const configDest = path.join(targetDir, "config.json");
  let existingCfg = null;
  if (fs.existsSync(configDest)) {
    try {
      existingCfg = JSON.parse(fs.readFileSync(configDest, "utf8"));
    } catch {
      existingCfg = null;
    }
  }
  const effectiveLang = explicitLang
    ? normalizeLanguage(explicitLang)
    : existingCfg?.language
      ? normalizeLanguage(existingCfg.language)
      : "en";

  if (link) {
    if (!dryRun) {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      if (pathExistsOrSymlink(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(sourceRoot, targetDir, linkType);
    }
    return { action: "link", sourceRoot, targetDir, language: effectiveLang, dryRun };
  }

  const copied = [];
  if (!dryRun) {
    try {
      if (fs.lstatSync(targetDir).isSymbolicLink()) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    } catch {
      // Does not exist yet
    }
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

  // Preserve user config.json unless --force; update language when explicitly requested
  if (fs.existsSync(configSrc) && (force || !fs.existsSync(configDest))) {
    if (!dryRun) {
      let baseCfg = {};
      try {
        baseCfg = JSON.parse(fs.readFileSync(configSrc, "utf8"));
      } catch {
        baseCfg = {};
      }
      baseCfg.language = effectiveLang;
      fs.writeFileSync(configDest, JSON.stringify(baseCfg, null, 2) + "\n", "utf8");
    }
    copied.push("config.json");
  } else if (explicitLang && fs.existsSync(configDest)) {
    if (!dryRun) {
      const updated = { ...(existingCfg || {}), language: effectiveLang };
      fs.writeFileSync(configDest, JSON.stringify(updated, null, 2) + "\n", "utf8");
    }
    copied.push("config.json (language)");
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

  const zhPromptsSrcDir = path.join(promptSrcDir, "zh");
  const zhPromptsDestDir = path.join(promptDestDir, "zh");
  if (fs.existsSync(zhPromptsSrcDir)) {
    if (!dryRun) copyFilteredDir(zhPromptsSrcDir, zhPromptsDestDir);
    copied.push("prompts/zh/");
  }

  if (!dryRun) {
    syncStaticLocaleFiles(targetDir, effectiveLang);
  }

  return {
    action: "copy",
    sourceRoot,
    targetDir,
    language: effectiveLang,
    copied,
    dryRun,
  };
}

function parseLangArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--lang" && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith("--lang=")) {
      return arg.slice(7);
    }
  }
  return "";
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Antigravity Auto Handoff Installer

Usage:
  node scripts/install.mjs [options]

Options:
  --lang <en|zh>    Set plugin language & materialize matching plugin.json / AGENTS.md / SKILL.md (default: en)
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
    lang: parseLangArg(argv),
  });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
}

if (isMainEntry(import.meta.url)) {
  main();
}
