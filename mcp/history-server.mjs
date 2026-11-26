#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_ROOT,
  UUID_RE,
  findTranscriptPaths,
  getChainsPath,
  getStatePath,
} from "../lib/paths.mjs";
import { getChainForConversation, listAllChains } from "../lib/chains.mjs";

const CONVERSATION_LINK_RE =
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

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

export async function searchTranscript(args = {}) {
  const conversationId = String(args.conversationId || "").trim();
  const query = String(args.query || "");
  const isRegex = Boolean(args.isRegex);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();
  const rawLimit = Number(args.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(25, Math.floor(rawLimit))
    : 8;

  if (!conversationId) {
    throw new Error("conversationId is required");
  }
  if (!query) {
    throw new Error("query is required");
  }

  let regex = null;
  if (isRegex) {
    try {
      regex = new RegExp(query, "i");
    } catch (err) {
      throw new Error(`Invalid regular expression: ${err.message}`);
    }
  }
  const queryLower = query.toLowerCase();

  const resolved = resolveTranscriptFile(conversationId, includeFull, preferredAppDir);
  if (!resolved.chosenExists) {
    return {
      conversationId,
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
  }

  const matches = [];
  let totalLines = 0;
  let totalMatches = 0;

  const stream = fs.createReadStream(resolved.chosenPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      totalLines++;
      if (!line || !line.trim()) continue;

      let rec = null;
      try {
        rec = JSON.parse(line);
      } catch {
        rec = null;
      }

      const fields = extractSearchFields(rec, line);
      let matched = null;
      for (const { field, text } of fields) {
        if (regex) {
          regex.lastIndex = 0;
          const m = regex.exec(text);
          if (m) {
            matched = {
              field,
              text,
              index: m.index,
              length: Math.max(1, m[0].length),
            };
            break;
          }
        } else {
          const idx = text.toLowerCase().indexOf(queryLower);
          if (idx !== -1) {
            matched = {
              field,
              text,
              index: idx,
              length: query.length,
            };
            break;
          }
        }
      }

      if (!matched) continue;
      totalMatches++;
      if (matches.length < limit) {
        matches.push({
          line: totalLines,
          step_index: rec && rec.step_index !== undefined ? rec.step_index : null,
          type: rec?.type || "UNKNOWN",
          source: rec?.source || "UNKNOWN",
          created_at: rec?.created_at || "",
          matched_field: matched.field,
          excerpt: buildExcerpt(matched.text, matched.index, matched.length, 450),
        });
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    conversationId,
    query,
    isRegex,
    includeFull,
    transcriptPath: resolved.chosenPath,
    exists: true,
    limit,
    totalLines,
    totalMatches,
    truncated: totalMatches > matches.length,
    matches,
  };
}

function formatSliceRecord(lineNumber, rec, rawLine, { includeTools, includeThinking }) {
  if (!rec || typeof rec !== "object") {
    return {
      skipAsTool: false,
      formatted: `[L${lineNumber} | RAW | UNKNOWN | ]\n${rawLine}`,
    };
  }

  const type = String(rec.type || "UNKNOWN");
  const source = String(rec.source || "UNKNOWN");
  const createdAt = String(rec.created_at || "");

  if (!includeTools && !NON_TOOL_STEP_TYPES.has(type)) {
    return { skipAsTool: true, formatted: "" };
  }

  const parts = [`[L${lineNumber} | ${type} | ${source} | ${createdAt}]`];
  if (typeof rec.content === "string" && rec.content) {
    parts.push(rec.content);
  }
  if (includeThinking && typeof rec.thinking === "string" && rec.thinking) {
    parts.push(`[thinking]\n${rec.thinking}`);
  }
  if (includeTools && rec.tool_calls !== undefined && rec.tool_calls !== null) {
    const tcText =
      typeof rec.tool_calls === "string"
        ? rec.tool_calls
        : JSON.stringify(rec.tool_calls);
    if (tcText) parts.push(`[tool_calls]\n${tcText}`);
  }
  if (includeTools && rec.tool_outputs !== undefined && rec.tool_outputs !== null) {
    const toText =
      typeof rec.tool_outputs === "string"
        ? rec.tool_outputs
        : JSON.stringify(rec.tool_outputs);
    if (toText) parts.push(`[tool_outputs]\n${toText}`);
  }
  if (rec.error !== undefined && rec.error !== null) {
    const errText =
      typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error);
    if (errText) parts.push(`[error]\n${errText}`);
  }

  return { skipAsTool: false, formatted: parts.join("\n") };
}

export async function sliceTranscript(args = {}) {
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
      : 4000;

  const includeTools = Boolean(args.includeTools);
  const includeThinking = Boolean(args.includeThinking);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();

  const resolved = resolveTranscriptFile(conversationId, includeFull, preferredAppDir);
  if (!resolved.chosenExists) {
    return {
      conversationId,
      transcriptPath: resolved.chosenPath,
      exists: false,
      startLine,
      endLine: Number.isFinite(endLine) ? endLine : null,
      lastIncludedLine: null,
      maxChars,
      charCount: 0,
      hasMore: false,
      nextStartLine: null,
      skippedToolLines: 0,
      text: "",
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
        includeTools,
        includeThinking,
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
  return {
    conversationId,
    transcriptPath: resolved.chosenPath,
    exists: true,
    startLine,
    endLine: Number.isFinite(endLine) ? endLine : null,
    lastIncludedLine,
    maxChars,
    charCount: text.length,
    hasMore,
    nextStartLine,
    skippedToolLines,
    text,
  };
}

function readStateJsonSafe() {
  try {
    const raw = fs.readFileSync(getStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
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
  CONVERSATION_LINK_RE.lastIndex = 0;
  let match;
  while ((match = CONVERSATION_LINK_RE.exec(text)) !== null) {
    const candidate = match[1];
    if (candidate && candidate.toLowerCase() !== selfId.toLowerCase()) {
      return candidate;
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

export async function listHandoffChain(args = {}) {
  const conversationId = String(args.conversationId || "").trim();
  const preferredAppDir = String(args.appDir || "").trim();
  const chainsPath = args.chainsPath || getChainsPath();
  const statePath = args.statePath || getStatePath();

  if (!conversationId) {
    return listAllChains({ preferredAppDir, chainsPath, statePath });
  }
  if (!UUID_RE.test(conversationId)) {
    throw new Error(`Invalid conversationId UUID: ${conversationId}`);
  }

  return getChainForConversation(conversationId, preferredAppDir, {
    chainsPath,
    statePath,
  });
}

export async function searchHandoffChain(args = {}) {
  const conversationId = String(args.conversationId || "").trim();
  const query = String(args.query || "");
  const isRegex = Boolean(args.isRegex);
  const includeFull = Boolean(args.includeFull);
  const preferredAppDir = String(args.appDir || "").trim();
  const chainsPath = args.chainsPath || getChainsPath();
  const statePath = args.statePath || getStatePath();

  if (!query) {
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

  let targetNodes = [];
  if (conversationId && conversationId !== "*" && conversationId.toLowerCase() !== "all") {
    if (!UUID_RE.test(conversationId)) {
      throw new Error(`Invalid conversationId UUID: ${conversationId}`);
    }
    const chainRes = getChainForConversation(conversationId, preferredAppDir, {
      chainsPath,
      statePath,
    });
    targetNodes = chainRes.chain;
  } else {
    const allRes = listAllChains({ preferredAppDir, chainsPath, statePath });
    targetNodes = allRes.chains.flatMap((c) => c.nodes);
  }

  const results = [];
  let searchedConversations = 0;

  for (const node of targetNodes) {
    if (results.length >= maxResults) break;
    if (!node.transcriptExists) continue;
    searchedConversations++;
    const searchOut = await searchTranscript({
      conversationId: node.conversationId,
      query,
      isRegex,
      includeFull,
      appDir: node.appDir || preferredAppDir,
      limit: Math.min(limitPerConv, maxResults - results.length),
    });
    for (const m of searchOut.matches) {
      results.push({
        conversationId: node.conversationId,
        url: node.url || `conversation://${node.conversationId}`,
        title: node.title || "",
        generation: node.generation ?? node.index ?? 0,
        ...m,
      });
      if (results.length >= maxResults) break;
    }
  }

  return {
    scope: conversationId && conversationId !== "*" ? conversationId : "all",
    query,
    searchedConversations,
    totalNodesInScope: targetNodes.length,
    totalReturned: results.length,
    matches: results,
  };
}

// --- MCP JSON-RPC 2.0 Server -------------------------------------------------

export const SERVER_INSTRUCTIONS = [
  "Use auto-handoff transcript tools instead of guessing whenever the user asks about earlier turns/sessions, a handoff summary omits needed specifics, or the current conversation suffered native compaction.",
  "Do NOT search transcripts for current repository code or file state—read workspace files directly.",
  "Follow the 3-step funnel: 1) handoff_list_chain (omit conversationId to list all chains, or pass current/parent id to inspect lineage); 2) handoff_search_chain (cross-generation) or handoff_search (single conversation; set includeFull=true if tool args/outputs are missing); 3) handoff_slice on narrow line ranges.",
].join(" ");

export const TOOL_DEFINITIONS = [
  {
    name: "handoff_search",
    description:
      "Search a single conversation's transcript.jsonl (or transcript_full.jsonl with includeFull=true) by substring or regex without loading the whole file into context. Use when recovering details omitted from a handoff summary or dropped by native compaction in the current conversation; do not use for current workspace code state (read files directly). Returns line numbers and focused excerpts.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Target conversation UUID to search.",
        },
        query: {
          type: "string",
          description: "Search string or regular expression pattern.",
        },
        isRegex: {
          type: "boolean",
          description: "Treat query as a case-insensitive regular expression (default: false).",
        },
        limit: {
          type: "integer",
          description: "Maximum number of matches to return (default: 8, max: 25).",
        },
        includeFull: {
          type: "boolean",
          description: "Search transcript_full.jsonl instead of transcript.jsonl when available (default: false).",
        },
      },
      required: ["conversationId", "query"],
    },
  },
  {
    name: "handoff_slice",
    description:
      "Read a bounded, formatted line range from a conversation's transcript.jsonl after locating lines via handoff_search or handoff_search_chain, with strict maxChars truncation and pagination hints.",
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
          description: "Maximum output character budget (default: 4000, max: 12000).",
        },
        includeTools: {
          type: "boolean",
          description: "Include tool steps and tool_calls payloads (default: false).",
        },
        includeThinking: {
          type: "boolean",
          description: "Include model thinking blocks (default: false).",
        },
        includeFull: {
          type: "boolean",
          description: "Read from transcript_full.jsonl when available (default: false).",
        },
      },
      required: ["conversationId"],
    },
  },
  {
    name: "handoff_list_chain",
    description:
      "Read the persistent handoff chain registry (chains.json + .state.json + transcript links). Pass conversationId to trace a conversation's full ordered lineage (root -> ... -> current -> descendants), or omit conversationId in a fresh session to discover all stored chains.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Optional conversation UUID to trace. Omit to list all stored handoff chains.",
        },
      },
    },
  },
  {
    name: "handoff_search_chain",
    description:
      "Proactively search across all generations in a handoff chain (or all stored chains if conversationId is omitted) when the user references earlier sessions, decisions, or details missing from the handoff summary. Locate line numbers first, then follow up with handoff_slice.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "Any conversation UUID in the target chain (omit or pass '*' to search all recorded chains).",
        },
        query: {
          type: "string",
          description: "Search string or regular expression pattern.",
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
        includeFull: {
          type: "boolean",
          description: "Search transcript_full.jsonl when available (default: false).",
        },
      },
      required: ["query"],
    },
  },
];

const TOOL_HANDLERS = {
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
              name: "auto-handoff",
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
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    typeof result === "string"
                      ? result
                      : JSON.stringify(result, null, 2),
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

const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
})();

if (isEntry) {
  startStdioServer();
}
