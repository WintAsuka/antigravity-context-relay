#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  PLUGIN_ROOT,
  UUID_RE,
  findTranscriptPaths,
  getChainsPath,
  getDigestPath,
  getHistoryIndexPath,
  getStatePath,
  isMainEntry,
} from "../lib/paths.mjs";
import { getChainForConversation, listAllChains } from "../lib/chains.mjs";
import { formatCompactToolLine } from "../lib/digest.mjs";
import {
  formatCompactSearchText,
  getHandoffTimeline,
  searchIndexedNodes,
} from "../lib/history-index.mjs";
import { getRuntimeLanguage } from "../lib/i18n.mjs";

const CONVERSATION_LINK_RE =
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SEAMLESS_PREV_RE =
  /<!--\s*AUTO_HANDOFF_SEAMLESS\b[^>]*\bprev=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SUBAGENT_RELAY_PREV_RE =
  /<!--\s*AUTO_HANDOFF_SUBAGENT_RELAY\b[^>]*\bprev=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

const NON_TOOL_STEP_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

function readPackageVersion() {
  try {
    const pkgPath = path.join(PLUGIN_ROOT, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg?.version || "2.0.0";
  } catch {
    return "2.0.0";
  }
}

function resolveTranscriptFile(conversationId, includeFull = false, preferredAppDir = "") {
  const info = findTranscriptPaths(conversationId, preferredAppDir);
  if (includeFull) {
    if (info.fullExists) return { ...info, chosenPath: info.fullTranscriptPath, chosenExists: true };
    if (info.exists) return { ...info, chosenPath: info.transcriptPath, chosenExists: true };
    return { ...info, chosenPath: info.fullTranscriptPath, chosenExists: false };
  }
  if (info.exists) return { ...info, chosenPath: info.transcriptPath, chosenExists: true };
  if (info.fullExists) return { ...info, chosenPath: info.fullTranscriptPath, chosenExists: true };
  return { ...info, chosenPath: info.transcriptPath, chosenExists: false };
}

function buildExcerpt(text, matchIndex, matchLen, maxLen = 450) {
  if (text.length <= maxLen) return text;
  const half = Math.floor((maxLen - Math.min(matchLen, maxLen)) / 2);
  let start = Math.max(0, matchIndex - half);
  let end = Math.min(text.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }
  let slice = text.slice(start, end);
  if (start > 0 && slice.length > 3) {
    slice = "..." + slice.slice(3);
  }
  if (end < text.length && slice.length > 3) {
    slice = slice.slice(0, -3) + "...";
  }
  return slice;
}

function extractSearchFields(record, rawLine) {
  if (!record || typeof record !== "object") {
    return [{ field: "raw", text: rawLine }];
  }
  const fields = [];
  if (typeof record.content === "string" && record.content) {
    fields.push({ field: "content", text: record.content });
  }
  if (typeof record.thinking === "string" && record.thinking) {
    fields.push({ field: "thinking", text: record.thinking });
  }
  if (record.tool_calls !== undefined && record.tool_calls !== null) {
    const tcText =
      typeof record.tool_calls === "string"
        ? record.tool_calls
        : JSON.stringify(record.tool_calls);
    if (tcText) fields.push({ field: "tool_calls", text: tcText });
  }
  if (record.tool_outputs !== undefined && record.tool_outputs !== null) {
    const toText =
      typeof record.tool_outputs === "string"
        ? record.tool_outputs
        : JSON.stringify(record.tool_outputs);
    if (toText) fields.push({ field: "tool_outputs", text: toText });
  }
  if (record.output !== undefined && record.output !== null) {
    const outText =
      typeof record.output === "string"
        ? record.output
        : JSON.stringify(record.output);
    if (outText) fields.push({ field: "output", text: outText });
  }
  if (record.error !== undefined && record.error !== null) {
    const errText =
      typeof record.error === "string"
        ? record.error
        : JSON.stringify(record.error);
    if (errText) fields.push({ field: "error", text: errText });
  }
  if (fields.length === 0 && rawLine) {
    fields.push({ field: "raw", text: rawLine });
  }
  return fields;
}

function buildSingleNodeMeta(conversationId, preferredAppDir = "", { chainsPath, statePath } = {}) {
  if (UUID_RE.test(conversationId)) {
    const chainRes = getChainForConversation(conversationId, preferredAppDir, {
      chainsPath,
      statePath,
    });
    const found = (chainRes.chain || []).find(
      (n) => n.conversationId.toLowerCase() === conversationId.toLowerCase()
    );
    if (found) return found;
  }
  const tr = findTranscriptPaths(conversationId, preferredAppDir);
  const defaultSummary = tr.brainDir
    ? path.join(tr.brainDir, "scratch", "handoff_summary.md")
    : "";
  const defaultDigest = getDigestPath(conversationId);
  return {
    conversationId,
    url: `conversation://${conversationId}`,
    title: "",
    generation: 0,
    appDir: tr.appDir || preferredAppDir || "antigravity",
    transcriptPath: tr.exists ? tr.transcriptPath : tr.fullTranscriptPath,
    fullTranscriptPath: tr.fullTranscriptPath,
    transcriptExists: Boolean(tr.exists || tr.fullExists),
    summaryPath: defaultSummary,
    summaryExists: Boolean(defaultSummary && fs.existsSync(defaultSummary)),
    digestPath: defaultDigest,
    digestExists: Boolean(defaultDigest && fs.existsSync(defaultDigest)),
  };
}

function resolveIncludeToolsMode(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return "summary";
  if (rawVal === false || rawVal === "false" || rawVal === "0" || rawVal === "none") return "none";
  if (rawVal === true || rawVal === "true" || rawVal === "1" || rawVal === "full") return "full";
  if (String(rawVal).trim().toLowerCase() === "summary") return "summary";
  return "summary";
}

function clampText(text, maxLen) {
  const s = String(text || "");
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 18)) + "\n... [item truncated]";
}

export async function searchTranscript(args = {}) {
  const lang = getRuntimeLanguage(args.language);
  const conversationId = String(args.conversationId || "").trim();
  const query = String(args.query || "");
  const isRegex = Boolean(args.isRegex);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();
  const rawLimit = Number(args.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(25, Math.floor(rawLimit))
    : 10;
  const maxChars = Number.isFinite(Number(args.maxChars)) && Number(args.maxChars) > 0
    ? Math.min(10000, Math.max(500, Math.floor(Number(args.maxChars))))
    : 5500;

  if (!conversationId) {
    throw new Error("conversationId is required");
  }
  if (!query.trim()) {
    throw new Error("query is required");
  }

  const node = buildSingleNodeMeta(conversationId, preferredAppDir, {
    chainsPath: args.chainsPath || getChainsPath(),
    statePath: args.statePath || getStatePath(),
  });
  const resolved = resolveTranscriptFile(conversationId, includeFull, preferredAppDir);
  const hasAnySource = Boolean(
    resolved.chosenExists || node.digestExists || node.summaryExists
  );

  if (!hasAnySource) {
    const emptyOut = {
      conversationId,
      language: lang,
      query,
      isRegex,
      includeFull,
      transcriptPath: resolved.chosenPath,
      exists: false,
      limit,
      totalLines: 0,
      totalMatches: 0,
      truncated: false,
      matches: [],
    };
    emptyOut.compactText = formatCompactSearchText(emptyOut, maxChars, lang);
    return emptyOut;
  }

  const indexed = await searchIndexedNodes({
    nodes: [node],
    query,
    isRegex,
    includeFull,
    scope: args.scope || "all",
    types: args.types || null,
    order: args.order || "",
    reverse: Boolean(args.reverse),
    limitPerConv: limit,
    maxResults: limit,
    dbPath: args.dbPath || getHistoryIndexPath(),
  });

  let totalLines = 0;
  if (resolved.chosenExists) {
    try {
      const content = fs.readFileSync(resolved.chosenPath, "utf8");
      totalLines = content ? content.split(/\r?\n/).filter((l) => l.length > 0).length : 0;
    } catch {
      totalLines = 0;
    }
  }

  const out = {
    conversationId,
    language: lang,
    query,
    isRegex,
    includeFull,
    engine: indexed.engine,
    scope: indexed.scope,
    order: indexed.order,
    transcriptPath: resolved.chosenPath,
    exists: resolved.chosenExists || node.digestExists || node.summaryExists,
    limit,
    totalLines,
    totalMatches: indexed.totalMatches,
    truncated: indexed.truncated,
    matches: indexed.matches,
  };
  out.compactText = formatCompactSearchText(out, maxChars, lang);
  return out;
}

function formatSliceRecord(
  lineNumber,
  rec,
  rawLine,
  { toolsMode, includeThinking, maxItemChars }
) {
  if (!rec || typeof rec !== "object") {
    return {
      skipAsTool: false,
      formatted: `[L${lineNumber} | RAW | UNKNOWN | ]\n${clampText(rawLine, maxItemChars)}`,
    };
  }

  const type = String(rec.type || "UNKNOWN");
  const source = String(rec.source || "UNKNOWN");
  const createdAt = String(rec.created_at || "");

  if (!NON_TOOL_STEP_TYPES.has(type)) {
    if (toolsMode === "none") {
      return { skipAsTool: true, formatted: "" };
    }
    if (toolsMode === "summary") {
      return {
        skipAsTool: false,
        formatted: formatCompactToolLine(rec, lineNumber),
      };
    }
  }

  const parts = [`[L${lineNumber} | ${type} | ${source} | ${createdAt}]`];
  if (typeof rec.content === "string" && rec.content) {
    parts.push(clampText(rec.content, maxItemChars));
  }
  if (includeThinking && typeof rec.thinking === "string" && rec.thinking) {
    parts.push(`[thinking]\n${clampText(rec.thinking, maxItemChars)}`);
  }
  if (toolsMode === "full" && rec.tool_calls !== undefined && rec.tool_calls !== null) {
    const tcText =
      typeof rec.tool_calls === "string"
        ? rec.tool_calls
        : JSON.stringify(rec.tool_calls);
    if (tcText) parts.push(`[tool_calls]\n${clampText(tcText, maxItemChars)}`);
  }
  if (toolsMode === "full" && rec.tool_outputs !== undefined && rec.tool_outputs !== null) {
    const toText =
      typeof rec.tool_outputs === "string"
        ? rec.tool_outputs
        : JSON.stringify(rec.tool_outputs);
    if (toText) parts.push(`[tool_outputs]\n${clampText(toText, maxItemChars)}`);
  }
  if (
    (toolsMode === "full" || NON_TOOL_STEP_TYPES.has(type)) &&
    rec.output !== undefined &&
    rec.output !== null
  ) {
    const outText =
      typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output);
    if (outText) parts.push(`[output]\n${clampText(outText, maxItemChars)}`);
  }
  if (rec.error !== undefined && rec.error !== null) {
    const errText =
      typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error);
    if (errText) parts.push(`[error]\n${clampText(errText, maxItemChars)}`);
  }

  return { skipAsTool: false, formatted: parts.join("\n") };
}

export async function sliceTranscript(args = {}) {
  const lang = getRuntimeLanguage(args.language);
  const isZh = lang === "zh";
  const conversationId = String(args.conversationId || "").trim();
  if (!conversationId) {
    throw new Error("conversationId is required");
  }

  const rawStart = Number(args.startLine);
  const startLine =
    Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1;

  const hasEndLine = args.endLine !== undefined && args.endLine !== null;
  const rawEnd = Number(args.endLine);
  const endLine =
    hasEndLine && Number.isFinite(rawEnd) && rawEnd >= 1
      ? Math.max(startLine, Math.floor(rawEnd))
      : Infinity;

  const rawMaxChars = Number(args.maxChars);
  const maxChars =
    Number.isFinite(rawMaxChars) && rawMaxChars > 0
      ? Math.min(12000, Math.max(100, Math.floor(rawMaxChars)))
      : 4500;

  const rawMaxItem = Number(args.maxItemChars);
  const maxItemChars =
    Number.isFinite(rawMaxItem) && rawMaxItem > 0
      ? Math.min(8000, Math.max(200, Math.floor(rawMaxItem)))
      : 1500;

  const toolsMode = resolveIncludeToolsMode(args.includeTools);
  const includeThinking = Boolean(args.includeThinking);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();

  const resolved = resolveTranscriptFile(conversationId, includeFull, preferredAppDir);
  if (!resolved.chosenExists) {
    return {
      conversationId,
      language: lang,
      transcriptPath: resolved.chosenPath,
      exists: false,
      startLine,
      endLine: Number.isFinite(endLine) ? endLine : null,
      lastIncludedLine: null,
      maxChars,
      toolsMode,
      charCount: 0,
      hasMore: false,
      nextStartLine: null,
      skippedToolLines: 0,
      text: "",
      compactText: isZh
        ? `未找到对话 ${conversationId} 的转录文件。`
        : `No transcript file found for conversation ${conversationId}.`,
    };
  }

  const blocks = [];
  let currentLength = 0;
  let lastIncludedLine = null;
  let skippedToolLines = 0;
  let hasMore = false;
  let nextStartLine = null;
  let lineNumber = 0;

  const stream = fs.createReadStream(resolved.chosenPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      lineNumber++;
      if (!line || !line.trim()) continue;
      if (lineNumber < startLine) continue;

      if (lineNumber > endLine) {
        hasMore = true;
        nextStartLine = endLine + 1;
        break;
      }

      let rec = null;
      try {
        rec = JSON.parse(line);
      } catch {
        rec = null;
      }

      const { skipAsTool, formatted } = formatSliceRecord(lineNumber, rec, line, {
        toolsMode,
        includeThinking,
        maxItemChars,
      });

      if (skipAsTool) {
        skippedToolLines++;
        continue;
      }

      const sepLen = blocks.length > 0 ? 2 : 0;
      if (currentLength + sepLen + formatted.length > maxChars) {
        if (blocks.length === 0) {
          const suffix = "\n... [truncated]";
          const avail = Math.max(0, maxChars - suffix.length);
          blocks.push(
            formatted.length > maxChars
              ? formatted.slice(0, avail) + suffix
              : formatted
          );
          currentLength = blocks[0].length;
          lastIncludedLine = lineNumber;
          hasMore = true;
          nextStartLine = lineNumber + 1;
        } else {
          hasMore = true;
          nextStartLine = lineNumber;
        }
        break;
      }

      blocks.push(formatted);
      currentLength += sepLen + formatted.length;
      lastIncludedLine = lineNumber;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const text = blocks.join("\n\n");
  const rangeLabel = lastIncludedLine
    ? `L${startLine}–L${lastIncludedLine}`
    : `L${startLine}`;
  const tailNote = hasMore && nextStartLine
    ? isZh
      ? `\n\n> 还有更多内容，下一页可传 \`startLine: ${nextStartLine}\`。`
      : `\n\n> More lines available; pass \`startLine: ${nextStartLine}\` for the next page.`
    : "";
  const skippedNote = skippedToolLines
    ? isZh
      ? ` · 跳过 ${skippedToolLines} 条工具行`
      : ` · skipped ${skippedToolLines} tool line(s)`
    : "";
  const compactText = [
    isZh
      ? `📄 **切片 ${rangeLabel}** (\`${conversationId.slice(0, 8)}\` · tools=${toolsMode}${skippedNote})`
      : `📄 **Slice ${rangeLabel}** (\`${conversationId.slice(0, 8)}\` · tools=${toolsMode}${skippedNote})`,
    "",
    text ||
      (isZh
        ? "（指定范围内无匹配非空记录）"
        : "(No matching non-empty records in the specified range)"),
  ].join("\n") + tailNote;

  return {
    conversationId,
    language: lang,
    transcriptPath: resolved.chosenPath,
    exists: true,
    startLine,
    endLine: Number.isFinite(endLine) ? endLine : null,
    lastIncludedLine,
    maxChars,
    toolsMode,
    charCount: text.length,
    hasMore,
    nextStartLine,
    skippedToolLines,
    text,
    compactText,
  };
}

function readJsonObjectSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readStateJsonSafe() {
  const statePath = getStatePath();
  const legacyPath = path.join(PLUGIN_ROOT, ".state.json");
  const primary = readJsonObjectSafe(statePath);
  const samePath =
    process.platform === "win32"
      ? path.resolve(statePath).toLowerCase() === path.resolve(legacyPath).toLowerCase()
      : path.resolve(statePath) === path.resolve(legacyPath);
  if (samePath) {
    return primary;
  }
  const legacy = readJsonObjectSafe(legacyPath);
  const merged = { ...legacy, ...primary };
  for (const [key, val] of Object.entries(legacy)) {
    if (
      val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      primary[key] &&
      typeof primary[key] === "object" &&
      !Array.isArray(primary[key])
    ) {
      merged[key] = { ...val, ...primary[key] };
    }
  }
  return merged;
}

async function readFirstLine(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line && line.trim()) {
        return line;
      }
    }
    return "";
  } finally {
    rl.close();
    stream.destroy();
  }
}

function extractParentFromText(text, selfId) {
  if (!text) return "";
  const selfLower = String(selfId || "").toLowerCase();
  for (const re of [CONVERSATION_LINK_RE, SEAMLESS_PREV_RE, SUBAGENT_RELAY_PREV_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      const candidate = match[1];
      if (candidate && candidate.toLowerCase() !== selfLower) {
        return candidate;
      }
    }
  }
  return "";
}

function pickUuidField(obj, keys, selfId) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of keys) {
    const v = String(obj[k] || "").trim();
    if (UUID_RE.test(v) && v.toLowerCase() !== selfId.toLowerCase()) {
      return v;
    }
  }
  return "";
}

async function inspectConversationNode(cid, state, preferredAppDir) {
  const tr = findTranscriptPaths(cid, preferredAppDir);
  const stateEntry = state[cid] || state[cid.toLowerCase()] || null;
  const defaultSummaryPath = tr.brainDir
    ? path.join(tr.brainDir, "scratch", "handoff_summary.md")
    : "";
  const summaryPath =
    stateEntry && typeof stateEntry.summaryPath === "string" && stateEntry.summaryPath
      ? stateEntry.summaryPath
      : defaultSummaryPath;
  const summaryExists = Boolean(summaryPath && fs.existsSync(summaryPath));

  let parentConversationId = pickUuidField(
    stateEntry,
    ["parentConversationId", "parentId", "previousConversationId", "fromConversationId"],
    cid
  );

  if (!parentConversationId) {
    const line1Source = tr.exists
      ? tr.transcriptPath
      : tr.fullExists
        ? tr.fullTranscriptPath
        : "";
    if (line1Source) {
      const firstLine = await readFirstLine(line1Source);
      let firstText = firstLine;
      try {
        const parsed = JSON.parse(firstLine);
        if (typeof parsed?.content === "string") {
          firstText = parsed.content;
        }
      } catch {
        // Use raw first line
      }
      parentConversationId = extractParentFromText(firstText, cid);
    }
  }

  let childConversationId = pickUuidField(
    stateEntry,
    ["childConversationId", "newConversationId", "nextConversationId"],
    cid
  );
  if (!childConversationId) {
    for (const [k, entry] of Object.entries(state)) {
      if (!UUID_RE.test(k) || !entry || typeof entry !== "object") continue;
      const p = pickUuidField(
        entry,
        ["parentConversationId", "parentId", "previousConversationId", "fromConversationId"],
        k
      );
      if (p && p.toLowerCase() === cid.toLowerCase()) {
        childConversationId = k;
        break;
      }
    }
  }

  return {
    conversationId: cid,
    transcriptExists: tr.exists || tr.fullExists,
    transcriptPath: tr.exists ? tr.transcriptPath : tr.fullExists ? tr.fullTranscriptPath : tr.transcriptPath,
    summaryPath,
    summaryExists,
    parentConversationId: parentConversationId || null,
    childConversationId: childConversationId || null,
    title: stateEntry?.title || stateEntry?.newTitle || null,
    triggeredAt: stateEntry?.triggeredAt || null,
  };
}

function formatCompactChainText(chainData, maxChars = 5500, language = "") {
  const lang = getRuntimeLanguage(language);
  const isZh = lang === "zh";

  if (Array.isArray(chainData?.chains)) {
    const lines = [
      isZh
        ? `📚 **持久化交接链列表**（共 ${chainData.totalChains} 条链，${chainData.totalNodes} 个节点）`
        : `📚 **Persisted Handoff Chains** (${chainData.totalChains} chain(s), ${chainData.totalNodes} node(s))`,
    ];
    if (chainData.chains.length === 0) {
      lines.push("", isZh ? "（暂无交接链记录）" : "(No handoff chains recorded yet)");
      return lines.join("\n");
    }
    for (const c of chainData.chains) {
      const subBadge =
        c.kind === "subagent"
          ? isZh
            ? `[子代理${c.ownerConversationId ? ` · 所属 \`${c.ownerConversationId.slice(0, 8)}\`` : ""}] `
            : `[Subagent${c.ownerConversationId ? ` · owner \`${c.ownerConversationId.slice(0, 8)}\`` : ""}] `
          : "";
      lines.push(
        isZh
          ? `\n### ${subBadge}${c.rootTitle || "未命名对话链"} (${c.length} 代 · root \`${String(c.rootId || "").slice(0, 8)}\`)`
          : `\n### ${subBadge}${c.rootTitle || "Untitled Chain"} (${c.length} gen(s) · root \`${String(c.rootId || "").slice(0, 8)}\`)`
      );
      for (const n of c.nodes || []) {
        const flags = isZh
          ? [n.digestExists ? "档案" : "", n.summaryExists ? "交接包" : ""].filter(Boolean).join("/")
          : [n.digestExists ? "digest" : "", n.summaryExists ? "summary" : ""].filter(Boolean).join("/");
        const statStr = n.stats?.totalLines
          ? isZh
            ? `${n.stats.totalLines}行`
            : `${n.stats.totalLines} lines`
          : "";
        const meta = [n.model || n.modelId, statStr, flags].filter(Boolean).join(" · ");
        const genLabel = isZh
          ? `第${n.generation ?? n.index ?? 0}代`
          : `Gen ${n.generation ?? n.index ?? 0}`;
        const untitled = isZh ? "未命名" : "Untitled";
        lines.push(`- [${genLabel}] ${n.title || untitled} (\`${n.conversationId}\`)${meta ? ` — ${meta}` : ""}`);
      }
      if (lines.join("\n").length > maxChars - 120) break;
    }
    return lines.join("\n").slice(0, maxChars);
  }

  const chain = chainData?.chain || [];
  const lines = [
    isZh
      ? `📚 **对话交接谱系**（共 ${chain.length} 代 · root \`${String(chainData?.rootId || "").slice(0, 8)}\`）`
      : `📚 **Handoff Chain Lineage** (${chain.length} generation(s) · root \`${String(chainData?.rootId || "").slice(0, 8)}\`)`,
  ];
  for (const n of chain) {
    const cur = n.isCurrent ? (isZh ? " **[当前]**" : " **[current]**") : "";
    const flags = isZh
      ? [n.digestExists ? "有档案" : "", n.summaryExists ? "有交接包" : ""].filter(Boolean).join("/")
      : [n.digestExists ? "digest" : "", n.summaryExists ? "summary" : ""].filter(Boolean).join("/");
    const statStr = n.stats?.totalLines
      ? isZh
        ? `${n.stats.totalLines}行/${n.stats.userTurnCount || 0}轮`
        : `${n.stats.totalLines}L/${n.stats.userTurnCount || 0}T`
      : "";
    const meta = [n.model || n.modelId, statStr, flags].filter(Boolean).join(" · ");
    const genLabel = isZh
      ? `第${n.generation ?? n.index ?? 0}代`
      : `Gen ${n.generation ?? n.index ?? 0}`;
    const untitled = isZh ? "未命名" : "Untitled";
    lines.push(`- [${genLabel}]${cur} ${n.title || untitled} (\`${n.conversationId}\`)${meta ? ` — ${meta}` : ""}`);
  }
  return lines.join("\n").slice(0, maxChars);
}

export async function listHandoffChain(args = {}) {
  const lang = getRuntimeLanguage(args.language);
  const conversationId = String(args.conversationId || "").trim();
  const preferredAppDir = String(args.appDir || "").trim();
  const chainsPath = args.chainsPath || getChainsPath();
  const statePath = args.statePath || getStatePath();

  let data;
  if (!conversationId) {
    data = listAllChains({ preferredAppDir, chainsPath, statePath, language: lang });
  } else {
    if (!UUID_RE.test(conversationId)) {
      throw new Error(`Invalid conversationId UUID: ${conversationId}`);
    }
    data = getChainForConversation(conversationId, preferredAppDir, {
      chainsPath,
      statePath,
    });
  }
  return {
    ...data,
    language: lang,
    compactText: formatCompactChainText(data, 5500, lang),
  };
}

export async function timelineHandoff(args = {}) {
  const lang = getRuntimeLanguage(args.language);
  const conversationId = String(args.conversationId || "").trim();
  const preferredAppDir = String(args.appDir || "").trim();
  const chainsPath = args.chainsPath || getChainsPath();
  const statePath = args.statePath || getStatePath();
  const scope = String(args.scope || "chain").trim().toLowerCase() === "single" ? "single" : "chain";
  const mode = String(args.mode || "").trim().toLowerCase();
  const reverse = Boolean(args.reverse);
  const offset = Number(args.offset) || 0;
  const limit = Number(args.limit) || 25;
  const maxChars = Number.isFinite(Number(args.maxChars)) && Number(args.maxChars) > 0
    ? Math.min(10000, Math.max(500, Math.floor(Number(args.maxChars))))
    : 5500;

  if (!conversationId) {
    const allRes = listAllChains({ preferredAppDir, chainsPath, statePath, language: lang });
    const text = formatCompactChainText(allRes, maxChars, lang);
    return {
      scope: "all",
      mode: "chains",
      language: lang,
      ...allRes,
      text,
      compactText: text,
    };
  }
  if (!UUID_RE.test(conversationId)) {
    throw new Error(`Invalid conversationId UUID: ${conversationId}`);
  }

  const chainRes = getChainForConversation(conversationId, preferredAppDir, {
    chainsPath,
    statePath,
  });
  let nodes = chainRes.chain || [];
  let targetNode = nodes.find(
    (n) => n.conversationId.toLowerCase() === conversationId.toLowerCase()
  );
  if (!targetNode) {
    targetNode = buildSingleNodeMeta(conversationId, preferredAppDir, { chainsPath, statePath });
    if (nodes.length === 0) nodes = [targetNode];
  }

  const tl = await getHandoffTimeline({
    nodes,
    targetNode,
    scope,
    mode,
    reverse,
    offset,
    limit,
    maxChars,
    language: lang,
  });
  return {
    ...tl,
    language: lang,
    compactText: tl.text,
  };
}

export async function searchHandoffChain(args = {}) {
  const lang = getRuntimeLanguage(args.language);
  const conversationId = String(args.conversationId || "").trim();
  const query = String(args.query || "");
  const isRegex = Boolean(args.isRegex);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();
  const chainsPath = args.chainsPath || getChainsPath();
  const statePath = args.statePath || getStatePath();

  if (!query.trim()) {
    throw new Error("query is required and must be non-empty");
  }

  const rawLimitPerConv = Number(args.limitPerConv);
  const limitPerConv =
    Number.isFinite(rawLimitPerConv) && rawLimitPerConv > 0
      ? Math.min(15, Math.floor(rawLimitPerConv))
      : 5;

  const rawMaxResults = Number(args.maxResults);
  const maxResults =
    Number.isFinite(rawMaxResults) && rawMaxResults > 0
      ? Math.min(30, Math.floor(rawMaxResults))
      : 15;

  const maxChars = Number.isFinite(Number(args.maxChars)) && Number(args.maxChars) > 0
    ? Math.min(10000, Math.max(500, Math.floor(Number(args.maxChars))))
    : 5500;

  let targetNodes = [];
  if (conversationId && conversationId !== "*" && conversationId.toLowerCase() !== "all") {
    if (!UUID_RE.test(conversationId)) {
      throw new Error(`Invalid conversationId UUID: ${conversationId}`);
    }
    const chainRes = getChainForConversation(conversationId, preferredAppDir, {
      chainsPath,
      statePath,
    });
    targetNodes = chainRes.chain || [];
    if (targetNodes.length === 0) {
      targetNodes = [buildSingleNodeMeta(conversationId, preferredAppDir, { chainsPath, statePath })];
    }
  } else {
    const allRes = listAllChains({ preferredAppDir, chainsPath, statePath, language: lang });
    targetNodes = allRes.chains.flatMap((c) => c.nodes);
  }

  const indexed = await searchIndexedNodes({
    nodes: targetNodes,
    query,
    isRegex,
    includeFull,
    scope: args.scope || "all",
    types: args.types || null,
    order: args.order || "",
    reverse: Boolean(args.reverse),
    limitPerConv,
    maxResults,
    dbPath: args.dbPath || getHistoryIndexPath(),
  });

  const out = {
    scope: conversationId && conversationId !== "*" ? conversationId : "all",
    language: lang,
    searchScope: indexed.scope,
    order: indexed.order,
    engine: indexed.engine,
    query,
    searchedConversations: indexed.searchedConversations,
    totalNodesInScope: targetNodes.length,
    totalMatches: indexed.totalMatches,
    totalReturned: indexed.totalReturned,
    truncated: indexed.truncated,
    matches: indexed.matches,
  };
  out.compactText = formatCompactSearchText(out, maxChars, lang);
  return out;
}

// --- MCP JSON-RPC 2.0 Server -------------------------------------------------

export const SERVER_INSTRUCTIONS = [
  "Use Context Relay transcript tools instead of guessing whenever the user asks about earlier turns/sessions, a handoff summary omits needed specifics, or the current conversation suffered native compaction.",
  "Do NOT search transcripts for current repository code or file state—read workspace files directly.",
  "Recommended progressive funnel: 1) handoff_timeline (browse per-generation episode digests across a chain without guessing keywords, or view a session's turn skeleton) or handoff_list_chain; 2) handoff_search_chain / handoff_search (FTS5-indexed across digests, summaries, and transcripts, supporting scope='digests'|'all', types='chat_only', order='newest'); 3) handoff_slice on narrow line ranges.",
].join(" ");

export const TOOL_DEFINITIONS = [
  {
    name: "handoff_timeline",
    description:
      "Browse per-generation episode digests across a handoff chain (scope='chain', mode='digests'), inspect a single session's objective turn skeleton with exact line numbers (scope='single', mode='turns'), or read a full generation digest (mode='digest') without needing to guess keywords first.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Target conversation UUID (or any UUID in the chain). Omit to list all stored chains.",
        },
        scope: {
          type: "string",
          enum: ["chain", "single"],
          description: "Browse the full handoff chain ('chain', default) or a single conversation ('single').",
        },
        mode: {
          type: "string",
          enum: ["digests", "turns", "digest"],
          description: "'digests': chain overview of episode archives; 'turns': single-session user turns & milestone line numbers; 'digest': full episode archive text.",
        },
        reverse: {
          type: "boolean",
          description: "List newest generations/turns first (default: false).",
        },
        offset: {
          type: "integer",
          description: "Pagination offset for turns or digest text (default: 0).",
        },
        limit: {
          type: "integer",
          description: "Max items for turns mode (default: 25, max: 80).",
        },
        maxChars: {
          type: "integer",
          description: "Max output characters (default: 5500).",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format: 'compact' Markdown (default, avoids truncation) or 'json'.",
        },
      },
    },
  },
  {
    name: "handoff_search",
    description:
      "Search a single conversation (its episode digest, handoff summary, and transcript) via incremental SQLite FTS5 + weighted ranking without loading the whole file. Supports multi-term AND queries, type filtering (e.g. types='chat_only'), newest-first ordering, and compact anti-bloat output.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Target conversation UUID to search.",
        },
        query: {
          type: "string",
          description: "Search keywords (space-separated AND terms) or regex when isRegex=true.",
        },
        scope: {
          type: "string",
          enum: ["all", "digests", "transcript"],
          description: "Where to search: 'all' (default), 'digests' (archives + summaries only), or 'transcript'.",
        },
        types: {
          type: "string",
          description: "Filter step types: 'chat_only' (USER_INPUT, PLANNER_RESPONSE, CHECKPOINT, ERROR_MESSAGE) or comma-separated list.",
        },
        order: {
          type: "string",
          enum: ["relevance", "newest", "oldest"],
          description: "Result ordering: 'relevance' (default, digests/chat boosted), 'newest', or 'oldest'.",
        },
        isRegex: {
          type: "boolean",
          description: "Treat query as a case-insensitive regular expression (default: false).",
        },
        limit: {
          type: "integer",
          description: "Maximum number of matches to return (default: 10, max: 25).",
        },
        maxChars: {
          type: "integer",
          description: "Max compact output characters (default: 5500).",
        },
        includeFull: {
          type: "boolean",
          description: "Search transcript_full.jsonl instead of transcript.jsonl when available (default: false).",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format: 'compact' Markdown (default) or 'json'.",
        },
      },
      required: ["conversationId", "query"],
    },
  },
  {
    name: "handoff_slice",
    description:
      "Read a bounded line range from a conversation's transcript.jsonl after locating line numbers. Tool steps default to compact one-line summaries (includeTools='summary') and per-item truncation prevents huge dumps from exhausting maxChars.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Target conversation UUID to slice.",
        },
        startLine: {
          type: "integer",
          description: "1-based starting line number (default: 1).",
        },
        endLine: {
          type: "integer",
          description: "Optional 1-based inclusive ending line number.",
        },
        maxChars: {
          type: "integer",
          description: "Maximum output character budget (default: 4500, max: 12000).",
        },
        maxItemChars: {
          type: "integer",
          description: "Max characters per single step/tool output (default: 1500).",
        },
        includeTools: {
          type: "string",
          enum: ["summary", "none", "full"],
          description: "Tool display mode: 'summary' (default one-line summary), 'none', or 'full'.",
        },
        includeThinking: {
          type: "boolean",
          description: "Include model thinking blocks (default: false).",
        },
        includeFull: {
          type: "boolean",
          description: "Read from transcript_full.jsonl when available (default: false).",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format: 'compact' plain text (default) or 'json'.",
        },
      },
      required: ["conversationId"],
    },
  },
  {
    name: "handoff_list_chain",
    description:
      "Read the persistent handoff chain registry (chains.json + .state.json + digest/summary availability). Pass conversationId to trace a conversation's ordered lineage, or omit conversationId to list all stored chains.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Optional conversation UUID to trace. Omit to list all stored handoff chains.",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format: 'compact' Markdown (default) or 'json'.",
        },
      },
    },
  },
  {
    name: "handoff_search_chain",
    description:
      "Search across all generations in a handoff chain (or all stored chains if conversationId is omitted / '*') using SQLite FTS5 across per-generation episode digests, handoff summaries, and transcripts.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Any conversation UUID in the target chain (omit or pass '*' to search all recorded chains).",
        },
        query: {
          type: "string",
          description: "Search keywords (space-separated AND terms) or regex when isRegex=true.",
        },
        scope: {
          type: "string",
          enum: ["all", "digests", "transcript"],
          description: "Where to search: 'all' (default), 'digests' (archives + summaries only), or 'transcript'.",
        },
        types: {
          type: "string",
          description: "Filter step types: 'chat_only' or comma-separated list.",
        },
        order: {
          type: "string",
          enum: ["relevance", "newest", "oldest"],
          description: "Ordering: 'relevance' (default), 'newest', or 'oldest'.",
        },
        isRegex: {
          type: "boolean",
          description: "Treat query as a case-insensitive regular expression (default: false).",
        },
        limitPerConv: {
          type: "integer",
          description: "Max matches per conversation in the chain (default: 5, max: 15).",
        },
        maxResults: {
          type: "integer",
          description: "Max total matches across the chain (default: 15, max: 30).",
        },
        maxChars: {
          type: "integer",
          description: "Max compact output characters (default: 5500).",
        },
        includeFull: {
          type: "boolean",
          description: "Search transcript_full.jsonl when available (default: false).",
        },
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "Output format: 'compact' Markdown (default) or 'json'.",
        },
      },
      required: ["query"],
    },
  },
];

const TOOL_HANDLERS = {
  handoff_timeline: timelineHandoff,
  handoff_search: searchTranscript,
  handoff_slice: sliceTranscript,
  handoff_list_chain: listHandoffChain,
  handoff_search_chain: searchHandoffChain,
};

export async function handleJsonRpcMessage(msg) {
  const { id, method, params } = msg || {};

  // Notifications have no id
  if (id === undefined || id === null) {
    return null;
  }

  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: "context-relay",
              version: readPackageVersion(),
            },
            instructions: SERVER_INSTRUCTIONS,
          },
        };

      case "ping":
        return {
          jsonrpc: "2.0",
          id,
          result: {},
        };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOL_DEFINITIONS,
          },
        };

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const handler = TOOL_HANDLERS[toolName];
        if (!handler) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Unknown tool: ${toolName}`,
            },
          };
        }
        try {
          const result = await handler(toolArgs);
          const wantJson =
            String(toolArgs?.format || "").trim().toLowerCase() === "json";
          let textOut;
          if (typeof result === "string") {
            textOut = result;
          } else if (wantJson) {
            const { compactText, ...jsonOnly } = result || {};
            textOut = JSON.stringify(jsonOnly);
          } else {
            textOut =
              typeof result?.compactText === "string" && result.compactText
                ? result.compactText
                : typeof result?.text === "string" && result.text
                  ? result.text
                  : JSON.stringify(result, null, 2);
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: textOut,
                },
              ],
              isError: false,
            },
          };
        } catch (toolErr) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Tool error (${toolName}): ${toolErr?.message || String(toolErr)}`,
                },
              ],
              isError: true,
            },
          };
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`,
          },
        };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: "Internal server error",
        data: String(err),
      },
    };
  }
}

function sendJsonRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  let queue = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        sendJsonRpc({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error",
            data: String(err),
          },
        });
        return;
      }

      const response = await handleJsonRpcMessage(msg);
      if (response !== null) {
        sendJsonRpc(response);
      }
    }).catch((err) => {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32603,
          message: "Internal server error",
          data: String(err),
        },
      });
    });
  });

  const shutdown = () => {
    rl.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainEntry(import.meta.url)) {
  startStdioServer();
}
