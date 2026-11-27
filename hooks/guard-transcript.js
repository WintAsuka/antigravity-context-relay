#!/usr/bin/env node
import path from "node:path";
import { normalizeLanguage, readConfig } from "../lib/config.mjs";
import { getGuardDenyMessage } from "../lib/i18n.mjs";
import { isMainEntry } from "../lib/paths.mjs";

export const MAX_DIRECT_TRANSCRIPT_LINES = 25;

const TRANSCRIPT_PATH_RE =
  /(?:^|[\\/])(?:\.system_generated[\\/]logs[\\/])?transcript(?:_full)?\.jsonl$/i;
const TRANSCRIPT_NAME_RE = /transcript(?:_full)?\.jsonl/i;
const SHELL_READ_CMD_RE =
  /\b(?:cat|get-content|gc|type|more|less|head|tail|import-csv|select-string|rg|grep|findstr|awk|sed|python|python3|py|node|jq|wc|cut|sort|uniq|nl|bat|xxd|od|strings|dd|base64|rev|tac|fold|fmt|column|cp|copy|copy-item|cpi|mv|move-item|mi)\b|\[(?:system\.)?io\.file\]/i;
const SHELL_REDIR_READ_RE =
  /(?:^|[;&|(\s])<\s*["']?[^\s"'|;&]*transcript(?:_full)?\.jsonl/i;
const SAFE_TEST_RUN_RE =
  /^\s*node(?:\.exe)?\s+(?:["'][^"']*run-tests\.mjs["']|\S*run-tests\.mjs)\s*$/i;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data);
    });
    process.stdin.on("error", () => {
      resolve(data);
    });
  });
}

function cleanString(val) {
  if (val === undefined || val === null) return "";
  let s = String(val).trim();
  while (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseLineNum(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number.parseInt(cleanString(val), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function matchesTranscriptNorm(norm) {
  if (
    (norm.startsWith(".system_generated/logs/") ||
      norm.includes("/.system_generated/logs/")) &&
    TRANSCRIPT_PATH_RE.test(norm)
  ) {
    return true;
  }
  if (/\.gemini\/.+\/brain\/[^/]+\/(?:.+\/)?transcript(?:_full)?\.jsonl$/i.test(norm)) {
    return true;
  }
  return false;
}

export function isTranscriptTargetPath(rawPath, cwd = "") {
  const cleaned = cleanString(rawPath)
    .replace(/^file:\/\//i, "")
    .replace(/#L\d+(?:-L\d+)?$/i, "");
  if (!cleaned) return false;
  const norm = cleaned.replace(/\\/g, "/");
  if (matchesTranscriptNorm(norm)) {
    return true;
  }
  const cleanCwd = cleanString(cwd);
  if (cleanCwd && !path.isAbsolute(cleaned)) {
    const resolved = path.resolve(cleanCwd, cleaned).replace(/\\/g, "/");
    if (matchesTranscriptNorm(resolved)) {
      return true;
    }
  }
  return false;
}

function resolveGuardLang(options = {}) {
  if (options && options.language) {
    return normalizeLanguage(options.language);
  }
  try {
    return normalizeLanguage(readConfig().language);
  } catch {
    return "en";
  }
}

function isGuardDisabled(env = process.env) {
  const primary = String(env?.CONTEXT_RELAY_DISABLE ?? "").trim();
  if (primary !== "") return primary === "1";
  return String(env?.AUTO_HANDOFF_DISABLE ?? "").trim() === "1";
}

export function inspectToolCall(payload = {}, options = {}) {
  if (isGuardDisabled(options?.env || process.env)) {
    return { decision: "allow" };
  }
  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || "").trim();
  const args = toolCall.args || {};

  if (toolName === "read_file" || toolName === "view_file") {
    const rawPath =
      args.Path ||
      args.path ||
      args.TargetFile ||
      args.targetFile ||
      args.target_file ||
      args.filePath ||
      args.FilePath ||
      args.AbsolutePath ||
      "";
    if (!isTranscriptTargetPath(rawPath, payload.cwd || "")) {
      return { decision: "allow" };
    }

    const startLine = parseLineNum(args.StartLine ?? args.startLine);
    const endLine = parseLineNum(args.EndLine ?? args.endLine);
    const hasNarrowRange =
      startLine !== null &&
      endLine !== null &&
      endLine >= startLine &&
      endLine - startLine <= MAX_DIRECT_TRANSCRIPT_LINES;

    if (hasNarrowRange) {
      return { decision: "allow" };
    }

    return {
      decision: "deny",
      reason: getGuardDenyMessage(
        path.basename(cleanString(rawPath)) || "transcript.jsonl",
        resolveGuardLang(options)
      ),
    };
  }

  if (toolName === "run_command") {
    const cmd = String(
      args.CommandLine || args.commandLine || args.command || ""
    );
    if (!cmd.trim()) {
      return { decision: "allow" };
    }

    if (
      TRANSCRIPT_NAME_RE.test(cmd) &&
      (SHELL_READ_CMD_RE.test(cmd) || SHELL_REDIR_READ_RE.test(cmd))
    ) {
      // Only exempt direct `node tests/run-tests.mjs` invocations
      if (SAFE_TEST_RUN_RE.test(cmd)) {
        return { decision: "allow" };
      }
      return {
        decision: "deny",
        reason: getGuardDenyMessage(
          "shell command targeting transcript.jsonl",
          resolveGuardLang(options)
        ),
      };
    }
  }

  return { decision: "allow" };
}

async function main() {
  const rawInput = await readStdin();
  if (!rawInput || !rawInput.trim()) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const result = inspectToolCall(payload);
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (isMainEntry(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  });
}
