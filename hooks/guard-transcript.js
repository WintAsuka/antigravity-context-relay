#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_DIRECT_TRANSCRIPT_LINES = 25;

const TRANSCRIPT_PATH_RE =
  /(?:^|[\\/])(?:\.system_generated[\\/]logs[\\/])?transcript(?:_full)?\.jsonl$/i;
const TRANSCRIPT_NAME_RE = /transcript(?:_full)?\.jsonl/i;
const SHELL_READ_CMD_RE =
  /\b(?:cat|get-content|gc|type|more|less|head|tail|import-csv|select-string|rg|grep|awk|sed|python|python3|py|node)\b|\[system\.io\.file\]/i;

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

export function isTranscriptTargetPath(rawPath) {
  const cleaned = cleanString(rawPath)
    .replace(/^file:\/\//i, "")
    .replace(/#L\d+(?:-L\d+)?$/i, "");
  if (!cleaned) return false;
  const norm = cleaned.replace(/\\/g, "/");
  if (norm.includes("/.system_generated/logs/") && TRANSCRIPT_PATH_RE.test(norm)) {
    return true;
  }
  if (/\.gemini\/.+\/brain\/[^/]+\/.+transcript(?:_full)?\.jsonl$/i.test(norm)) {
    return true;
  }
  return false;
}

function buildDenyReason(targetDesc) {
  return (
    `[auto-handoff guard] 禁止直接整文件或大段读取对话日志 (${targetDesc})，以免旧对话原始记录撑爆当前上下文。` +
    `请改用内置 MCP 工具：先调用 \`handoff_search(conversationId, query)\` 检索关键词定位行号，再调用 \`handoff_slice(conversationId, startLine, endLine)\` 按可控范围切片读取。`
  );
}

export function inspectToolCall(payload = {}) {
  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || "").trim();
  const args = toolCall.args || {};

  if (toolName === "read_file" || toolName === "view_file") {
    const rawPath =
      args.Path ||
      args.path ||
      args.filePath ||
      args.FilePath ||
      args.AbsolutePath ||
      "";
    if (!isTranscriptTargetPath(rawPath)) {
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
      reason: buildDenyReason(path.basename(cleanString(rawPath)) || "transcript.jsonl"),
    };
  }

  if (toolName === "run_command") {
    const cmd = String(
      args.CommandLine || args.commandLine || args.command || ""
    );
    if (!cmd.trim()) {
      return { decision: "allow" };
    }

    if (TRANSCRIPT_NAME_RE.test(cmd) && SHELL_READ_CMD_RE.test(cmd)) {
      // Allow running plugin's own unit test suite if command mentions tests/run-tests.mjs
      if (/\brun-tests\.mjs\b/i.test(cmd)) {
        return { decision: "allow" };
      }
      return {
        decision: "deny",
        reason: buildDenyReason("shell command targeting transcript.jsonl"),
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

const isEntry =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  });
}
