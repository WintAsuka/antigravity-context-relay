import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isTruthyEnv(value) {
  const s = String(value || "").trim().toLowerCase();
  return Boolean(s && s !== "0" && s !== "false" && s !== "no" && s !== "off");
}

function isSafeSegment(value) {
  const s = String(value || "").trim();
  return Boolean(
    s &&
      !s.includes("/") &&
      !s.includes("\\") &&
      !s.includes("..") &&
      !s.includes("\0")
  );
}

export function getGeminiDir() {
  const envDir = String(process.env.ANTIGRAVITY_GEMINI_DIR || "").trim();
  return envDir || path.join(os.homedir(), ".gemini");
}

export function getUserStateDir() {
  return (
    String(process.env.CONTEXT_RELAY_DATA_DIR || "").trim() ||
    String(process.env.AUTO_HANDOFF_DATA_DIR || "").trim() ||
    path.join(getGeminiDir(), "context-relay")
  );
}

export function getLegacyAutoHandoffStateDir() {
  return path.join(getGeminiDir(), "auto-handoff");
}

function shouldSkipLegacyMigrationEntry(name) {
  const lower = String(name || "").toLowerCase();
  return (
    lower.endsWith(".lock") ||
    lower.endsWith(".tmp") ||
    lower.endsWith("-wal") ||
    lower.endsWith("-shm")
  );
}

/**
 * Non-destructively copy missing user state files and subdirectories from
 * legacy `~/.gemini/auto-handoff/` into `~/.gemini/context-relay/`.
 * Never overwrites existing files at targetDir and never deletes legacyDir.
 */
export function migrateLegacyUserStateDir({
  targetDir = getUserStateDir(),
  legacyDir = getLegacyAutoHandoffStateDir(),
} = {}) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedLegacy = path.resolve(legacyDir);

  if (resolvedTarget === resolvedLegacy || !isDir(resolvedLegacy)) {
    return {
      migrated: false,
      copied: [],
      targetDir: resolvedTarget,
      legacyDir: resolvedLegacy,
    };
  }

  const copied = [];
  const walk = (srcDir, destDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldSkipLegacyMigrationEntry(entry.name)) continue;
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        try {
          fs.mkdirSync(destPath, { recursive: true });
        } catch {
          continue;
        }
        walk(srcPath, destPath, relPosix);
      } else if (entry.isFile()) {
        if (fs.existsSync(destPath)) continue;
        try {
          fs.mkdirSync(destDir, { recursive: true });
          fs.copyFileSync(srcPath, destPath);
          copied.push(relPosix);
        } catch {
          // Skip transient/locked files without aborting migration
        }
      }
    }
  };

  walk(resolvedLegacy, resolvedTarget, "");
  return {
    migrated: copied.length > 0,
    copied,
    targetDir: resolvedTarget,
    legacyDir: resolvedLegacy,
  };
}

export function getDataDir() {
  return (
    String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || "").trim() ||
    path.join(getUserStateDir(), "data")
  );
}

export function getModelCatalogPath() {
  return path.join(getDataDir(), "model-catalog.json");
}

export function findExistingModelCatalogPath() {
  const execDataDir = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || "").trim();
  const candidates = [
    getModelCatalogPath(),
    execDataDir ? path.join(execDataDir, "model-catalog.json") : "",
    path.join(PLUGIN_ROOT, ".data", "model-catalog.json"),
  ];
  for (const p of candidates) {
    if (p && isFile(p)) return p;
  }
  return "";
}

export function getConfigPath() {
  return path.join(getUserStateDir(), "config.json");
}

export function getDefaultConfigPath() {
  return path.join(PLUGIN_ROOT, "config.json");
}

export function getLegacyConfigPath() {
  return path.join(PLUGIN_ROOT, "config.json");
}

export function getStatePath() {
  return path.join(getUserStateDir(), "state.json");
}

export function getLegacyStatePath() {
  return path.join(PLUGIN_ROOT, ".state.json");
}

export function getChainsPath() {
  return path.join(getUserStateDir(), "chains.json");
}

export function getUserPromptsDir() {
  return path.join(getUserStateDir(), "prompts");
}

export function getDigestsDir() {
  return path.join(getUserStateDir(), "digests");
}

export function getDigestPath(conversationId) {
  const id = String(conversationId || "").trim();
  if (!isSafeSegment(id)) return "";
  return path.join(getDigestsDir(), `${id}.md`);
}

export function getHistoryIndexPath() {
  return path.join(getUserStateDir(), "history-index.db");
}

export function getLocalesDir() {
  return path.join(PLUGIN_ROOT, "locales");
}

export function getLocaleDir(lang = "en") {
  const code = String(lang || "").trim().toLowerCase().startsWith("zh")
    ? "zh"
    : "en";
  return path.join(getLocalesDir(), code);
}

export function getDefaultPromptPath(lang = "en") {
  if (String(lang || "").trim().toLowerCase().startsWith("zh")) {
    const zhPath = path.join(PLUGIN_ROOT, "prompts", "zh", "default.md");
    if (isFile(zhPath)) return zhPath;
  }
  return path.join(PLUGIN_ROOT, "prompts", "default.md");
}

export function getPresetsDir(lang = "en") {
  if (String(lang || "").trim().toLowerCase().startsWith("zh")) {
    const zhDir = path.join(PLUGIN_ROOT, "prompts", "zh", "presets");
    if (isDir(zhDir)) return zhDir;
  }
  return path.join(PLUGIN_ROOT, "prompts", "presets");
}

export function getCustomPromptPath() {
  return path.join(PLUGIN_ROOT, "prompts", "custom.md");
}

export function getAppDirs(preferredAppDir = "") {
  const pref = String(preferredAppDir || "").trim();
  const base =
    !pref && isTruthyEnv(process.env.ANTIGRAVITY_CLI)
      ? ["antigravity-cli", "antigravity", "antigravity-ide"]
      : ["antigravity", "antigravity-cli", "antigravity-ide"];
  const ordered = pref ? [pref, ...base] : base;
  const seen = new Set();
  const result = [];
  for (const dir of ordered) {
    if (dir && isSafeSegment(dir) && !seen.has(dir)) {
      seen.add(dir);
      result.push(dir);
    }
  }
  return result;
}

export function inferAppDirFromPath(rawPath = "") {
  const match = String(rawPath || "").match(
    /[\\/](antigravity-cli|antigravity-ide|antigravity)[\\/]/i
  );
  return match ? match[1].toLowerCase() : "";
}

export function findConversationDb(conversationId, preferredAppDir = "") {
  const id = String(conversationId || "").trim();
  if (!isSafeSegment(id)) {
    return null;
  }
  const geminiDir = getGeminiDir();
  for (const appDir of getAppDirs(preferredAppDir)) {
    const dbPath = path.join(geminiDir, appDir, "conversations", `${id}.db`);
    if (isFile(dbPath)) {
      return { dbPath, appDir };
    }
  }
  return null;
}

export function findTranscriptPaths(conversationId, preferredAppDir = "") {
  const id = String(conversationId || "").trim();
  const appDirs = getAppDirs(preferredAppDir);
  const defaultAppDir = appDirs[0] || "antigravity";
  const geminiDir = getGeminiDir();

  const buildResult = (appDir) => {
    const brainDir = path.join(geminiDir, appDir, "brain", id);
    const logsDir = path.join(brainDir, ".system_generated", "logs");
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    const fullTranscriptPath = path.join(logsDir, "transcript_full.jsonl");
    return {
      transcriptPath,
      fullTranscriptPath,
      brainDir,
      appDir,
      exists: isFile(transcriptPath),
      fullExists: isFile(fullTranscriptPath),
    };
  };

  if (!isSafeSegment(id)) {
    return {
      transcriptPath: "",
      fullTranscriptPath: "",
      brainDir: "",
      appDir: defaultAppDir,
      exists: false,
      fullExists: false,
    };
  }

  const candidates = appDirs.map(buildResult);
  const withTranscript = candidates.find((c) => c.exists);
  if (withTranscript) return withTranscript;

  const withFull = candidates.find((c) => c.fullExists);
  if (withFull) return withFull;

  return candidates[0] || buildResult(defaultAppDir);
}

export function findLatestConversationId(preferredAppDir = "") {
  const geminiDir = getGeminiDir();
  for (const appDir of getAppDirs(preferredAppDir)) {
    const convDir = path.join(geminiDir, appDir, "conversations");
    if (!isDir(convDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(convDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!entry.name.endsWith(".db")) continue;
      const stem = entry.name.slice(0, -3);
      if (!UUID_RE.test(stem)) continue;
      const fullPath = path.join(convDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile()) {
          candidates.push({ stem, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore stat failures on transient files
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return candidates[0].stem;
    }
  }
  return "";
}

export function isMainEntry(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(importMetaUrl));
    const entryPath = fs.realpathSync(path.resolve(argv1));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}
