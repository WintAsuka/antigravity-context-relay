#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeConfig, normalizeLanguage } from "../lib/config.mjs";
import { writeJsonAtomic } from "../lib/file-lock.mjs";
import { syncStaticLocaleFiles } from "../lib/i18n.mjs";
import { isMainEntry, migrateLegacyUserStateDir } from "../lib/paths.mjs";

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
    return path.join(process.cwd(), ".gemini", "plugins", "context-relay");
  }
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini");
  return path.join(geminiDir, "config", "plugins", "context-relay");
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

function readJsonObjIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function installPlugin({
  sourceRoot = SOURCE_ROOT,
  targetDir,
  userConfigPath = "",
  env = process.env,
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

  const geminiDir =
    String(env?.ANTIGRAVITY_GEMINI_DIR || "").trim() ||
    path.join(os.homedir(), ".gemini");
  const stdPluginDir = path.resolve(
    path.join(geminiDir, "config", "plugins", "context-relay")
  );
  const legacyPluginDir = path.resolve(
    path.join(geminiDir, "config", "plugins", "auto-handoff")
  );
  const resolvedTargetDir = path.resolve(targetDir);
  const isStandardGlobalInstall = resolvedTargetDir === stdPluginDir;
  const explicitUserConfig = String(userConfigPath || "").trim();
  const useUserStateConfig = Boolean(
    explicitUserConfig || isStandardGlobalInstall
  );

  let legacyMigration = null;
  if (!dryRun && isStandardGlobalInstall && !explicitUserConfig) {
    legacyMigration = migrateLegacyUserStateDir({
      targetDir: path.join(geminiDir, "context-relay"),
      legacyDir: path.join(geminiDir, "auto-handoff"),
    });
  }

  const configSrc = path.join(sourceRoot, "config.json");
  const configDest = path.join(targetDir, "config.json");
  const resolvedConfigPath = useUserStateConfig
    ? path.resolve(
        explicitUserConfig || path.join(geminiDir, "context-relay", "config.json")
      )
    : configDest;

  let targetIsSymlink = false;
  try {
    targetIsSymlink = fs.lstatSync(targetDir).isSymbolicLink();
  } catch {
    targetIsSymlink = false;
  }

  const existingUserCfg = useUserStateConfig
    ? readJsonObjIfExists(resolvedConfigPath)
    : null;
  const legacyPluginCfgPath =
    isStandardGlobalInstall && legacyPluginDir !== resolvedTargetDir
      ? path.join(legacyPluginDir, "config.json")
      : "";
  const legacyDestCfg =
    (!targetIsSymlink &&
    path.resolve(configDest) !== path.resolve(resolvedConfigPath)
      ? readJsonObjIfExists(configDest)
      : null) ||
    (legacyPluginCfgPath ? readJsonObjIfExists(legacyPluginCfgPath) : null);
  const existingCfg = useUserStateConfig
    ? existingUserCfg || legacyDestCfg
    : readJsonObjIfExists(configDest);

  const explicitLang = String(lang || "").trim();
  const effectiveLang = explicitLang
    ? normalizeLanguage(explicitLang)
    : existingCfg?.language
      ? normalizeLanguage(existingCfg.language)
      : "en";

  const persistUserConfig = () => {
    if (!useUserStateConfig) return "";
    if (force || !fs.existsSync(resolvedConfigPath)) {
      if (!force && legacyDestCfg) {
        const migrated = normalizeConfig({
          ...legacyDestCfg,
          ...(explicitLang ? { language: effectiveLang } : {}),
        });
        if (!dryRun) {
          writeJsonAtomic(resolvedConfigPath, migrated);
        }
        return "migrated";
      }
      const baseCfg = normalizeConfig(readJsonObjIfExists(configSrc) || {});
      baseCfg.language = effectiveLang;
      if (!dryRun) {
        writeJsonAtomic(resolvedConfigPath, baseCfg);
      }
      return "written";
    }
    if (explicitLang) {
      const updated = normalizeConfig({
        ...(existingUserCfg || {}),
        language: effectiveLang,
      });
      if (!dryRun) {
        writeJsonAtomic(resolvedConfigPath, updated);
      }
      return "language";
    }
    return "";
  };

  const cleanupLegacyPluginDir = () => {
    if (
      dryRun ||
      !isStandardGlobalInstall ||
      legacyPluginDir === resolvedTargetDir ||
      !pathExistsOrSymlink(legacyPluginDir)
    ) {
      return {};
    }
    try {
      fs.rmSync(legacyPluginDir, { recursive: true, force: true });
      if (pathExistsOrSymlink(legacyPluginDir)) {
        return {
          legacyPluginDirRemoved: false,
          legacyPluginDirWarning: `Legacy plugin directory still exists at ${legacyPluginDir}; please remove it manually after restarting Antigravity.`,
        };
      }
      return { legacyPluginDirRemoved: true };
    } catch (err) {
      return {
        legacyPluginDirRemoved: false,
        legacyPluginDirWarning: `Could not remove legacy plugin directory ${legacyPluginDir} (${err?.code || err?.message || "locked"}); please remove it manually after restarting Antigravity.`,
      };
    }
  };

  if (link) {
    if (useUserStateConfig) {
      persistUserConfig();
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      if (pathExistsOrSymlink(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(sourceRoot, targetDir, linkType);
    }
    const legacyCleanup = cleanupLegacyPluginDir();
    return {
      action: "link",
      sourceRoot,
      targetDir,
      configPath: resolvedConfigPath,
      language: effectiveLang,
      ...(legacyMigration ? { legacyMigration } : {}),
      ...legacyCleanup,
      dryRun,
    };
  }

  // Migrate/persist user config before modifying targetDir
  const userCfgAction = persistUserConfig();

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

  if (useUserStateConfig) {
    if (fs.existsSync(configSrc)) {
      if (!dryRun) fs.copyFileSync(configSrc, configDest);
      copied.push("config.json");
    }
    if (userCfgAction) {
      copied.push(`user-config (${userCfgAction})`);
    }
  } else if (fs.existsSync(configSrc) && (force || !fs.existsSync(configDest))) {
    // Preserve isolated target config.json unless --force; update language when explicitly requested
    if (!dryRun) {
      const baseCfg = readJsonObjIfExists(configSrc) || {};
      baseCfg.language = effectiveLang;
      writeJsonAtomic(configDest, baseCfg);
    }
    copied.push("config.json");
  } else if (explicitLang && fs.existsSync(configDest)) {
    if (!dryRun) {
      const updated = { ...(existingCfg || {}), language: effectiveLang };
      writeJsonAtomic(configDest, updated);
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
    syncStaticLocaleFiles(targetDir, effectiveLang, { allowGitRepo: false });
  }
  const legacyCleanup = cleanupLegacyPluginDir();

  return {
    action: "copy",
    sourceRoot,
    targetDir,
    configPath: resolvedConfigPath,
    language: effectiveLang,
    copied,
    ...(legacyMigration ? { legacyMigration } : {}),
    ...legacyCleanup,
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
    console.log(`Antigravity Context Relay Installer

Usage:
  node scripts/install.mjs [options]

Options:
  --lang <en|zh>    Set plugin language & materialize matching plugin.json / AGENTS.md / SKILL.md (default: en)
  --link            Symlink/Junction plugin directory to this repo (live dev sync)
  --force           Overwrite existing config.json when copying
  --workspace, -w   Install into ./.gemini/plugins/context-relay instead of global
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
