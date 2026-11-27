import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { getRuntimeLanguage } from "./i18n.mjs";

const DIGEST_MARKER_RE =
  /<!--\s*EPISODE_DIGEST(?:_START)?\s*-->([\s\S]*?)(?:<!--\s*\/?EPISODE_DIGEST_END\s*-->|$)/i;
const DIGEST_HEADING_FALLBACK_RE =
  /(?:^|\r?\n)(#{1,2}\s*(?:本代历程档案|Episode Digest)[^\r\n]*[\s\S]*)$/i;

const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
]);

const HANDOFF_SEED_MARKERS = [
  "AUTO_HANDOFF_SEAMLESS",
  "[SEAMLESS_CONTINUATION_DIRECTIVES]",
  "AUTO_HANDOFF_SUBAGENT_RELAY",
  "无缝交接过来的续接会话",
  "seamless continuation",
  "conversation://",
];

/**
 * Detect whether a transcript message at `lineNumber` is an auto-generated
 * handoff/relay seed prompt (only line 1 can be a continuation seed).
 */
export function isHandoffSeedText(content, lineNumber = 1) {
  if (Number(lineNumber) !== 1) return false;
  const text = String(content || "");
  if (!text) return false;
  return HANDOFF_SEED_MARKERS.some((marker) => text.includes(marker));
}

function collapseWhitespace(str, maxLen = 160) {
  const clean = String(str || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= maxLen ? clean : clean.slice(0, maxLen - 3) + "...";
}

function safeJsonParse(raw) {
  if (typeof raw !== "string") return raw && typeof raw === "object" ? raw : null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractTargetPathFromArgs(argsObj) {
  if (!argsObj || typeof argsObj !== "object") return "";
  for (const k of [
    "Path",
    "path",
    "TargetFile",
    "filePath",
    "FilePath",
    "AbsolutePath",
  ]) {
    if (typeof argsObj[k] === "string" && argsObj[k].trim()) {
      return argsObj[k].trim();
    }
  }
  return "";
}

function normalizeToolCallItems(toolCalls) {
  if (!toolCalls) return [];
  if (Array.isArray(toolCalls)) return toolCalls;
  if (typeof toolCalls === "string") {
    const parsed = safeJsonParse(toolCalls);
    return Array.isArray(parsed) ? parsed : [];
  }
  if (typeof toolCalls === "object") return [toolCalls];
  return [];
}

/**
 * Summarize tool calls/outputs from a transcript step into a compact single line
 * so slices and timelines expose actions without blowing the character budget.
 */
export function formatCompactToolLine(rec, lineNumber) {
  const type = String(rec?.type || "GENERIC");
  const calls = normalizeToolCallItems(rec?.tool_calls);
  const parts = [];

  for (const call of calls.slice(0, 3)) {
    const name = String(call?.name || call?.tool_name || type).trim();
    const args = safeJsonParse(call?.args || call?.arguments) || {};
    if (EDIT_TOOL_NAMES.has(name)) {
      const target = extractTargetPathFromArgs(args);
      parts.push(target ? `${name}(${path.basename(target)})` : name);
    } else if (name === "run_command") {
      const cmd = collapseWhitespace(args.CommandLine || args.command || "", 70);
      parts.push(cmd ? `run_command: ${cmd}` : "run_command");
    } else if (name === "read_file" || name === "view_file") {
      const target = extractTargetPathFromArgs(args);
      const range =
        args.StartLine || args.startLine
          ? `#L${args.StartLine || args.startLine}-${args.EndLine || args.endLine || ""}`
          : "";
      parts.push(target ? `${name}(${path.basename(target)}${range})` : name);
    } else if (name === "search_web") {
      parts.push(`search_web(${collapseWhitespace(args.query || "", 50)})`);
    } else {
      const argSummary = collapseWhitespace(JSON.stringify(args), 55);
      parts.push(argSummary && argSummary !== "{}" ? `${name}(${argSummary})` : name);
    }
  }

  let outInfo = "";
  const rawOut =
    typeof rec?.content === "string" && rec.content
      ? rec.content
      : typeof rec?.output === "string" && rec.output
        ? rec.output
        : rec?.tool_outputs !== undefined && rec?.tool_outputs !== null
          ? typeof rec.tool_outputs === "string"
            ? rec.tool_outputs
            : JSON.stringify(rec.tool_outputs)
          : "";

  if (rec?.error) {
    const errMsg = collapseWhitespace(
      typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error),
      90
    );
    outInfo = `ERR: ${errMsg}`;
  } else if (rawOut) {
    const exitMatch = rawOut.match(/Command exited with code (\d+)/i);
    if (exitMatch) {
      outInfo = `exit ${exitMatch[1]} (${rawOut.length} chars)`;
    } else {
      outInfo = `${collapseWhitespace(rawOut, 80)} (${rawOut.length} chars)`;
    }
  }

  const callDesc = parts.length > 0 ? parts.join(", ") : type;
  const suffix = outInfo ? ` -> ${outInfo}` : "";
  return `[L${lineNumber} | ${type}] ${callDesc}${suffix}`;
}

/**
 * Split a model-authored handoff document into:
 * - Part A (`summaryContent`): concise forward handoff sent to the next generation
 * - Part B (`episodeDigest`): backward archive stored only in digests/ and indexed
 */
export function splitSummaryAndDigest(rawText) {
  const raw = String(rawText || "").trim();
  if (!raw) {
    return { summaryContent: "", episodeDigest: "", hasEpisodeDigest: false };
  }

  const markerMatch = DIGEST_MARKER_RE.exec(raw);
  if (markerMatch) {
    const before = raw.slice(0, markerMatch.index).trim();
    const digest = String(markerMatch[1] || "")
      .replace(/<!--\s*\/?EPISODE_DIGEST(?:_END)?\s*-->/gi, "")
      .trim();
    const summaryContent = before || raw;
    return {
      summaryContent,
      episodeDigest: digest,
      hasEpisodeDigest: Boolean(digest),
    };
  }

  const headingMatch = DIGEST_HEADING_FALLBACK_RE.exec(raw);
  if (headingMatch && headingMatch.index > 80) {
    return {
      summaryContent: raw.slice(0, headingMatch.index).trim(),
      episodeDigest: String(headingMatch[1] || "").trim(),
      hasEpisodeDigest: true,
    };
  }

  return {
    summaryContent: raw,
    episodeDigest: "",
    hasEpisodeDigest: false,
  };
}

/**
 * Stream a transcript JSONL file once and build an objective line-anchored skeleton
 * (user requests, edited files, errors, checkpoints, and final reply preview).
 */
export async function extractObjectiveSkeleton(
  transcriptPath,
  { maxTurns = 40, language = "" } = {}
) {
  const lang = getRuntimeLanguage(language);
  const stats = {
    totalLines: 0,
    userTurnCount: 0,
    plannerTurnCount: 0,
    toolStepCount: 0,
    errorCount: 0,
    checkpointCount: 0,
  };
  const userTurns = [];
  const editedFiles = new Map();
  const errors = [];
  const checkpoints = [];
  const timelineItems = [];
  let lastPlanner = null;

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { stats, userTurns, editedFiles: [], errors, checkpoints, timelineItems, lastPlanner };
  }

  const stream = fs.createReadStream(transcriptPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      stats.totalLines++;
      if (!line || !line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const type = String(rec?.type || "UNKNOWN");
      const createdAt = String(rec?.created_at || "");
      const stepIndex = rec?.step_index ?? null;
      const content = typeof rec?.content === "string" ? rec.content : "";

      if (type === "USER_INPUT") {
        stats.userTurnCount++;
        const isHandoffSeed = isHandoffSeedText(content, stats.totalLines);
        const preview = isHandoffSeed
          ? lang === "zh"
            ? "[交接续接首条提示]"
            : "[Handoff Continuation Seed]"
          : collapseWhitespace(content, 160);
        const turnItem = { line: stats.totalLines, stepIndex, createdAt, preview, isHandoffSeed };
        if (userTurns.length < maxTurns) userTurns.push(turnItem);
        timelineItems.push({ line: stats.totalLines, type, createdAt, preview });
      } else if (type === "PLANNER_RESPONSE") {
        stats.plannerTurnCount++;
        const preview = collapseWhitespace(content, 160);
        lastPlanner = { line: stats.totalLines, stepIndex, createdAt, preview };
        if (preview) {
          timelineItems.push({ line: stats.totalLines, type, createdAt, preview });
        }
      } else if (type === "CHECKPOINT") {
        stats.checkpointCount++;
        const preview = collapseWhitespace(content, 140) || "Native checkpoint compaction";
        checkpoints.push({ line: stats.totalLines, createdAt, preview });
        timelineItems.push({ line: stats.totalLines, type, createdAt, preview });
      } else if (type === "ERROR_MESSAGE") {
        stats.errorCount++;
        const preview = collapseWhitespace(
          content || JSON.stringify(rec?.error || ""),
          160
        );
        if (errors.length < 20) errors.push({ line: stats.totalLines, createdAt, preview });
        timelineItems.push({ line: stats.totalLines, type, createdAt, preview });
      } else if (type !== "SYSTEM_MESSAGE") {
        stats.toolStepCount++;
      }

      if (rec?.error && type !== "ERROR_MESSAGE") {
        stats.errorCount++;
        const preview = collapseWhitespace(
          typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error),
          140
        );
        if (errors.length < 20) errors.push({ line: stats.totalLines, createdAt, preview });
      }

      const calls = normalizeToolCallItems(rec?.tool_calls);
      for (const call of calls) {
        const name = String(call?.name || call?.tool_name || "").trim();
        const args = safeJsonParse(call?.args || call?.arguments);
        if (EDIT_TOOL_NAMES.has(name)) {
          const target = extractTargetPathFromArgs(args);
          if (target) {
            const cur = editedFiles.get(target) || { path: target, firstLine: stats.totalLines, lastLine: stats.totalLines, count: 0 };
            cur.lastLine = stats.totalLines;
            cur.count++;
            editedFiles.set(target, cur);
          }
        }
        if (name === "run_command" && rec?.error) {
          const cmd = collapseWhitespace(args?.CommandLine || args?.command || "", 80);
          timelineItems.push({
            line: stats.totalLines,
            type: "TOOL_ERROR",
            createdAt,
            preview: `${cmd} -> ${collapseWhitespace(String(rec.error), 80)}`,
          });
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    stats,
    userTurns,
    editedFiles: Array.from(editedFiles.values()),
    errors,
    checkpoints,
    timelineItems,
    lastPlanner,
  };
}

/**
 * Combine model-authored episode digest + objective transcript skeleton into a
 * self-contained archive Markdown document under ~/.gemini/context-relay/digests/.
 */
export function buildEpisodeDigestDocument({
  conversationId,
  title = "",
  generation = 0,
  model = "",
  handoffAt = new Date().toISOString(),
  modelDigestText = "",
  skeleton = null,
  summaryPath = "",
  language = "",
}) {
  const lang = getRuntimeLanguage(language);
  const isZh = lang === "zh";

  const lines = isZh
    ? [
        `# 本代历程档案：${title || conversationId}`,
        "",
        `- **对话 ID**：\`${conversationId}\`（第 ${generation} 代）`,
        `- **模型**：${model || "Unknown"}`,
        `- **交接时间**：${handoffAt}`,
      ]
    : [
        `# Episode Digest: ${title || conversationId}`,
        "",
        `- **Conversation ID**: \`${conversationId}\` (Generation ${generation})`,
        `- **Model**: ${model || "Unknown"}`,
        `- **Handoff Time**: ${handoffAt}`,
      ];

  if (summaryPath) {
    lines.push(
      isZh
        ? `- **对应接手包**：\`${summaryPath}\``
        : `- **Handoff Summary**: \`${summaryPath}\``
    );
  }
  if (skeleton?.stats) {
    const s = skeleton.stats;
    lines.push(
      isZh
        ? `- **客观统计**：共 ${s.totalLines} 行 · 用户输入 ${s.userTurnCount} 次 · 回复 ${s.plannerTurnCount} 轮 · 工具步 ${s.toolStepCount} 次 · 错误 ${s.errorCount} 次 · 原生压缩 ${s.checkpointCount} 次`
        : `- **Objective Stats**: ${s.totalLines} lines · ${s.userTurnCount} user turns · ${s.plannerTurnCount} planner turns · ${s.toolStepCount} tool steps · ${s.errorCount} errors · ${s.checkpointCount} native checkpoints`
    );
  }

  if (modelDigestText && modelDigestText.trim()) {
    lines.push(
      "",
      isZh ? "## 本代经历与语义档案" : "## Episode Narrative & Semantic Archive",
      "",
      modelDigestText.trim()
    );
  }

  if (skeleton) {
    lines.push(
      "",
      isZh
        ? "## 客观时间线骨架（带 transcript 行号锚点）"
        : "## Objective Timeline Skeleton (with transcript line anchors)"
    );
    if (skeleton.userTurns.length > 0) {
      lines.push("", isZh ? "### 用户输入流" : "### User Input Stream");
      for (const u of skeleton.userTurns) {
        const ts = u.createdAt ? ` (${u.createdAt})` : "";
        lines.push(`- \`L${u.line}\`${ts}: ${u.preview}`);
      }
    }
    if (skeleton.editedFiles.length > 0) {
      lines.push("", isZh ? "### 编辑/创建的文件" : "### Modified / Created Files");
      for (const f of skeleton.editedFiles.slice(0, 30)) {
        const span = f.firstLine === f.lastLine ? `L${f.firstLine}` : `L${f.firstLine}–L${f.lastLine}`;
        lines.push(
          isZh
            ? `- \`${f.path}\` (${span}, ${f.count} 次)`
            : `- \`${f.path}\` (${span}, ${f.count} edit${f.count === 1 ? "" : "s"})`
        );
      }
    }
    if (skeleton.checkpoints.length > 0) {
      lines.push("", isZh ? "### 原生压缩节点" : "### Native Compaction Checkpoints");
      for (const ck of skeleton.checkpoints) {
        lines.push(`- \`L${ck.line}\`: ${ck.preview}`);
      }
    }
    if (skeleton.errors.length > 0) {
      lines.push("", isZh ? "### 报错记录锚点" : "### Error Anchors");
      for (const e of skeleton.errors.slice(0, 15)) {
        lines.push(`- \`L${e.line}\`: ${e.preview}`);
      }
    }
    if (skeleton.lastPlanner?.preview) {
      lines.push(
        "",
        isZh ? "### 本代收尾输出" : "### Final Planner Output",
        `- \`L${skeleton.lastPlanner.line}\`: ${skeleton.lastPlanner.preview}`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function truncateOversizedUserMessage(text, lineNumber, maxChars) {
  if (text.length <= maxChars) return text;
  let headLen = Math.floor(maxChars * 0.6);
  let tailLen = Math.floor(maxChars * 0.35);
  let omitted = Math.max(1, text.length - headLen - tailLen);
  let marker = `\n...[truncated ${omitted} chars; inspect L${lineNumber} via handoff_slice]...\n`;

  if (headLen + marker.length + tailLen > maxChars) {
    const avail = maxChars - marker.length;
    if (avail < 20) {
      return text.slice(0, maxChars);
    }
    headLen = Math.floor(avail * 0.62);
    tailLen = avail - headLen;
    omitted = Math.max(1, text.length - headLen - tailLen);
    marker = `\n...[truncated ${omitted} chars; inspect L${lineNumber} via handoff_slice]...\n`;
    const excess = headLen + marker.length + tailLen - maxChars;
    if (excess > 0) {
      tailLen = Math.max(0, tailLen - excess);
    }
  }

  return (
    text.slice(0, headLen) +
    marker +
    (tailLen > 0 ? text.slice(text.length - tailLen) : "")
  );
}

/**
 * Extract recent genuine USER_INPUT turns (newest-first within budget, returned
 * oldest-to-newest) while skipping line-1 handoff continuation seeds so prompts
 * never snowball across generations.
 */
export async function extractRecentUserMessages(
  transcriptPath,
  { maxChars = 5000, maxMessages = 8 } = {}
) {
  const empty = {
    messages: [],
    totalChars: 0,
    omittedCount: 0,
    totalUserMessages: 0,
  };
  const charBudget = Number.isFinite(Number(maxChars))
    ? Math.floor(Number(maxChars))
    : 5000;
  const msgLimit = Number.isFinite(Number(maxMessages))
    ? Math.floor(Number(maxMessages))
    : 8;
  if (!transcriptPath || !fs.existsSync(transcriptPath) || charBudget <= 0 || msgLimit <= 0) {
    return empty;
  }

  const allUserMsgs = [];
  const stream = fs.createReadStream(transcriptPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNum = 0;

  try {
    for await (const line of rl) {
      lineNum++;
      if (!line || !line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type !== "USER_INPUT" || typeof rec.content !== "string") continue;
      const trimmed = rec.content.trim();
      if (!trimmed || isHandoffSeedText(rec.content, lineNum)) continue;
      allUserMsgs.push({
        line: lineNum,
        createdAt: String(rec?.created_at || ""),
        text: trimmed,
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const totalUserMessages = allUserMsgs.length;
  if (totalUserMessages === 0) return empty;

  const selected = [];
  let totalChars = 0;

  for (let i = allUserMsgs.length - 1; i >= 0 && selected.length < msgLimit; i--) {
    const msg = allUserMsgs[i];
    if (selected.length === 0 && msg.text.length > charBudget) {
      const truncatedText = truncateOversizedUserMessage(msg.text, msg.line, charBudget);
      selected.push({
        line: msg.line,
        createdAt: msg.createdAt,
        text: truncatedText,
        truncated: true,
      });
      totalChars += truncatedText.length;
      break;
    }
    if (totalChars + msg.text.length > charBudget) {
      break;
    }
    selected.push({
      line: msg.line,
      createdAt: msg.createdAt,
      text: msg.text,
      truncated: false,
    });
    totalChars += msg.text.length;
  }

  selected.reverse();
  return {
    messages: selected,
    totalChars,
    omittedCount: totalUserMessages - selected.length,
    totalUserMessages,
  };
}

/**
 * Format extracted recent user messages as a Markdown section for seamless handoffs.
 */
export function formatRecentUserMessagesSection(recent, language = "en") {
  if (!recent?.messages?.length) return "";
  const lang = getRuntimeLanguage(language);
  const heading =
    lang === "zh"
      ? "## 近期用户原话（客观摘录，防摘要漏项）"
      : "## Recent Verbatim User Messages (Objective Excerpt)";
  const lines = [heading];
  for (const m of recent.messages) {
    const ts = m.createdAt ? ` (${m.createdAt})` : "";
    lines.push("", `### [L${m.line}]${ts}`, m.text);
  }
  return lines.join("\n");
}
