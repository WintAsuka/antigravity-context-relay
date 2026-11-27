import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { findTranscriptPaths, getHistoryIndexPath } from "./paths.mjs";
import { getRuntimeLanguage } from "./i18n.mjs";
import {
  buildEpisodeDigestDocument,
  extractObjectiveSkeleton,
  formatCompactToolLine,
  isHandoffSeedText,
} from "./digest.mjs";

const SCHEMA_VERSION = 2;
const MAX_DOC_BODY_CHARS = 32000;
const CHAT_ONLY_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

let sqliteModulePromise = null;

async function loadSqliteModule() {
  if (!sqliteModulePromise) {
    if (!process.emitWarning.__ahPatched) {
      const origEmitWarning = process.emitWarning;
      const wrapped = function (warning, ...args) {
        const msg = typeof warning === "string" ? warning : warning?.message || "";
        if (/SQLite is an experimental feature/i.test(msg)) return;
        return origEmitWarning.call(this, warning, ...args);
      };
      wrapped.__ahPatched = true;
      process.emitWarning = wrapped;
    }
    sqliteModulePromise = import("node:sqlite").catch(() => null);
  }
  return sqliteModulePromise;
}

function statSafe(filePath) {
  if (!filePath) return null;
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

export function computeHeadSignature(filePath) {
  if (!filePath) return "";
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(512);
    const bytesRead = fs.readSync(fd, buf, 0, 512, 0);
    if (bytesRead <= 0) return "";
    const slice = buf.subarray(0, bytesRead);
    return crypto.createHash("sha256").update(slice).digest("hex").slice(0, 16);
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  }
}

function endsWithNewlineAt(filePath, byteOffset) {
  if (!filePath || !Number.isFinite(byteOffset) || byteOffset <= 0) return false;
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(1);
    const bytesRead = fs.readSync(fd, buf, 0, 1, byteOffset - 1);
    return bytesRead === 1 && buf[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  }
}

export function normalizeTypeFilter(typesArg) {
  if (!typesArg) return null;
  let list = [];
  if (Array.isArray(typesArg)) {
    list = typesArg;
  } else if (typeof typesArg === "string") {
    const trimmed = typesArg.trim();
    if (!trimmed) return null;
    if (trimmed.toLowerCase() === "chat_only") {
      return new Set(CHAT_ONLY_TYPES);
    }
    list = trimmed.split(",");
  }
  const set = new Set();
  for (const item of list) {
    const t = String(item || "").trim().toUpperCase();
    if (!t) continue;
    if (t === "CHAT_ONLY") {
      for (const ct of CHAT_ONLY_TYPES) set.add(ct);
    } else if (t === "ERROR") {
      set.add("ERROR_MESSAGE");
    } else {
      set.add(t);
    }
  }
  return set.size > 0 ? set : null;
}

function normalizeScope(scopeArg) {
  const s = String(scopeArg || "all").trim().toLowerCase();
  if (s === "digests" || s === "digest" || s === "summaries") return "digests";
  if (s === "transcript" || s === "transcripts" || s === "raw") return "transcript";
  return "all";
}

function normalizeOrder(orderArg, reverseArg = false) {
  if (orderArg) {
    const o = String(orderArg).trim().toLowerCase();
    if (o === "newest" || o === "desc" || o === "recent") return "newest";
    if (o === "oldest" || o === "asc") return "oldest";
    if (o === "relevance" || o === "rank") return "relevance";
  }
  return reverseArg ? "newest" : "relevance";
}

function splitMarkdownSections(content, defaultTitle = "Summary") {
  const lines = String(content || "").split(/\r?\n/);
  const sections = [];
  let curTitle = defaultTitle;
  let curStart = 1;
  let buf = [];

  const flush = (endLine) => {
    const body = buf.join("\n").trim();
    if (!body) return;
    sections.push({
      section: curTitle,
      lineStart: curStart,
      lineEnd: Math.max(curStart, endLine),
      body: body.length > MAX_DOC_BODY_CHARS ? body.slice(0, MAX_DOC_BODY_CHARS) : body,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (headingMatch && buf.length > 0) {
      flush(lineNum - 1);
      curTitle = headingMatch[2];
      curStart = lineNum;
      buf = [line];
    } else {
      if (headingMatch && buf.length === 0) {
        curTitle = headingMatch[2];
      }
      buf.push(line);
    }
  }
  flush(lines.length);
  return sections;
}

function extractTranscriptRecordText(rec, rawLine) {
  if (!rec || typeof rec !== "object") {
    return {
      stepType: "RAW",
      createdAt: "",
      section: "raw",
      body: String(rawLine || "").slice(0, MAX_DOC_BODY_CHARS),
    };
  }
  const stepType = String(rec.type || "UNKNOWN").toUpperCase();
  const createdAt = String(rec.created_at || "");
  const parts = [];
  if (typeof rec.content === "string" && rec.content.trim()) {
    parts.push(rec.content.trim());
  }
  if (!CHAT_ONLY_TYPES.has(stepType)) {
    const compact = formatCompactToolLine(rec, rec.step_index ?? 0);
    if (compact) parts.push(compact);
  }
  if (rec.tool_calls !== undefined && rec.tool_calls !== null) {
    const tcText =
      typeof rec.tool_calls === "string"
        ? rec.tool_calls
        : JSON.stringify(rec.tool_calls);
    if (tcText) parts.push(`[tool_calls] ${tcText}`);
  }
  if (rec.tool_outputs !== undefined && rec.tool_outputs !== null) {
    const toText =
      typeof rec.tool_outputs === "string"
        ? rec.tool_outputs
        : JSON.stringify(rec.tool_outputs);
    if (toText) parts.push(`[tool_outputs] ${toText}`);
  }
  if (rec.output !== undefined && rec.output !== null) {
    const outText =
      typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output);
    if (outText) parts.push(`[output] ${outText}`);
  }
  if (rec.error !== undefined && rec.error !== null) {
    const errText =
      typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error);
    if (errText) parts.push(`[error] ${errText}`);
  }
  if (typeof rec.thinking === "string" && rec.thinking.trim()) {
    parts.push(`[thinking] ${rec.thinking.trim()}`);
  }

  let body = parts.join("\n").trim();
  if (!body && rawLine) body = String(rawLine).trim();
  if (body.length > MAX_DOC_BODY_CHARS) {
    body = body.slice(0, MAX_DOC_BODY_CHARS);
  }
  return { stepType, createdAt, section: stepType, body };
}

function ensureSchema(db) {
  const verRow = db.prepare("PRAGMA user_version").get();
  const curVer = Number(verRow?.user_version || 0);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
  `);
  if (curVer !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS docs_fts;
      DROP TABLE IF EXISTS docs;
      DROP TABLE IF EXISTS indexed_sources;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS indexed_sources (
      source_key TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      total_lines INTEGER NOT NULL DEFAULT 0,
      last_byte_offset INTEGER NOT NULL DEFAULT 0,
      head_sig TEXT NOT NULL DEFAULT '',
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      doc_kind TEXT NOT NULL,
      line_start INTEGER NOT NULL DEFAULT 1,
      line_end INTEGER NOT NULL DEFAULT 1,
      step_type TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      section TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_docs_source ON docs(source_key);
    CREATE INDEX IF NOT EXISTS idx_docs_conv ON docs(conversation_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      title, section, body,
      content='docs', content_rowid='id',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
      INSERT INTO docs_fts(rowid, title, section, body) VALUES (new.id, new.title, new.section, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
      INSERT INTO docs_fts(docs_fts, rowid, title, section, body) VALUES('delete', old.id, old.title, old.section, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
      INSERT INTO docs_fts(docs_fts, rowid, title, section, body) VALUES('delete', old.id, old.title, old.section, old.body);
      INSERT INTO docs_fts(rowid, title, section, body) VALUES (new.id, new.title, new.section, new.body);
    END;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

function collectNodeSources(node, includeFull = false) {
  const cid = node.conversationId;
  const gen = Number.isFinite(Number(node.generation))
    ? Number(node.generation)
    : Number(node.index || 0);
  const title = node.title || "";
  const tr = findTranscriptPaths(cid, node.appDir || "");
  const sources = [];

  if (node.digestPath && statSafe(node.digestPath)) {
    sources.push({
      sourceKey: `${cid}:digest`,
      conversationId: cid,
      generation: gen,
      title,
      kind: "digest",
      filePath: node.digestPath,
    });
  }
  if (node.summaryPath && statSafe(node.summaryPath)) {
    sources.push({
      sourceKey: `${cid}:summary`,
      conversationId: cid,
      generation: gen,
      title,
      kind: "summary",
      filePath: node.summaryPath,
    });
  }

  const hasExplicitTranscript = Boolean(
    node.transcriptPath &&
      !/transcript_full\.jsonl$/i.test(String(node.transcriptPath)) &&
      statSafe(node.transcriptPath)
  );

  if (includeFull && tr.fullExists) {
    sources.push({
      sourceKey: `${cid}:transcript_full`,
      conversationId: cid,
      generation: gen,
      title,
      kind: "transcript_full",
      filePath: tr.fullTranscriptPath,
    });
  } else if (tr.exists || hasExplicitTranscript) {
    sources.push({
      sourceKey: `${cid}:transcript`,
      conversationId: cid,
      generation: gen,
      title,
      kind: "transcript",
      filePath: tr.exists ? tr.transcriptPath : node.transcriptPath,
    });
  } else if (tr.fullExists || (node.transcriptPath && statSafe(node.transcriptPath))) {
    sources.push({
      sourceKey: `${cid}:transcript_full`,
      conversationId: cid,
      generation: gen,
      title,
      kind: "transcript_full",
      filePath: tr.fullExists ? tr.fullTranscriptPath : node.transcriptPath,
    });
  }

  return sources;
}

export async function readTranscriptRowsFromOffset(
  src,
  startByteOffset = 0,
  startLineNum = 0
) {
  const rows = [];
  let lineNum = Math.max(0, Number(startLineNum) || 0);
  const offset = Math.max(0, Number(startByteOffset) || 0);
  const stream = fs.createReadStream(src.filePath, {
    encoding: "utf8",
    start: offset,
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      lineNum++;
      if (!line || !line.trim()) continue;
      let rec = null;
      try {
        rec = JSON.parse(line);
      } catch {
        rec = null;
      }
      const { stepType, createdAt, section, body } = extractTranscriptRecordText(
        rec,
        line
      );
      if (!body) continue;
      rows.push({
        source_key: src.sourceKey,
        conversation_id: src.conversationId,
        generation: src.generation,
        doc_kind: src.kind,
        line_start: lineNum,
        line_end: lineNum,
        step_type: stepType,
        created_at: createdAt,
        title: src.title,
        section,
        body,
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { totalLines: lineNum, rows };
}

async function readSourceRows(src) {
  if (src.kind === "digest" || src.kind === "summary") {
    const content = fs.readFileSync(src.filePath, "utf8");
    const sections = splitMarkdownSections(
      content,
      src.kind === "digest"
        ? getRuntimeLanguage() === "zh"
          ? "本代历程档案"
          : "Episode Digest"
        : getRuntimeLanguage() === "zh"
          ? "交接大总结"
          : "Handoff Summary"
    );
    return {
      totalLines: content.split(/\r?\n/).length,
      rows: sections.map((sec) => ({
        source_key: src.sourceKey,
        conversation_id: src.conversationId,
        generation: src.generation,
        doc_kind: src.kind,
        line_start: sec.lineStart,
        line_end: sec.lineEnd,
        step_type: src.kind.toUpperCase(),
        created_at: "",
        title: src.title,
        section: sec.section,
        body: sec.body,
      })),
    };
  }

  return readTranscriptRowsFromOffset(src, 0, 0);
}

export async function syncIndexForNodes(
  nodes,
  { dbPath = getHistoryIndexPath(), includeFull = false } = {}
) {
  const sqlite = await loadSqliteModule();
  if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
    return {
      ok: false,
      engine: "fallback",
      indexedSources: 0,
      updatedSources: 0,
      incrementalUpdates: 0,
    };
  }

  let db = null;
  let updatedSources = 0;
  let incrementalUpdates = 0;
  let checkedSources = 0;

  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new sqlite.DatabaseSync(dbPath);
    ensureSchema(db);
    const getMeta = db.prepare(
      "SELECT mtime_ms, size, total_lines, last_byte_offset, head_sig FROM indexed_sources WHERE source_key = ?"
    );
    const delDocs = db.prepare("DELETE FROM docs WHERE source_key = ?");
    const delSourceMeta = db.prepare("DELETE FROM indexed_sources WHERE source_key = ?");
    const insDoc = db.prepare(`
      INSERT INTO docs (
        source_key, conversation_id, generation, doc_kind,
        line_start, line_end, step_type, created_at, title, section, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertMeta = db.prepare(`
      INSERT INTO indexed_sources (
        source_key, conversation_id, kind, file_path,
        mtime_ms, size, total_lines, last_byte_offset, head_sig, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        file_path = excluded.file_path,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        total_lines = excluded.total_lines,
        last_byte_offset = excluded.last_byte_offset,
        head_sig = excluded.head_sig,
        indexed_at = excluded.indexed_at
    `);

    // Self-heal legacy rows where a transcript_full file was previously indexed under :transcript
    db.exec(`
      DELETE FROM docs WHERE source_key LIKE '%:transcript' AND (
        doc_kind = 'transcript_full'
        OR source_key IN (
          SELECT source_key FROM indexed_sources
          WHERE source_key LIKE '%:transcript' AND (kind = 'transcript_full' OR file_path LIKE '%transcript_full.jsonl')
        )
      );
      DELETE FROM indexed_sources WHERE source_key LIKE '%:transcript' AND (kind = 'transcript_full' OR file_path LIKE '%transcript_full.jsonl');
    `);

    // Lightweight orphan GC for deleted files
    const indexedRows = db
      .prepare("SELECT source_key, file_path FROM indexed_sources")
      .all();
    const orphanKeys = [];
    for (const row of indexedRows) {
      if (!statSafe(row.file_path)) {
        orphanKeys.push(row.source_key);
      }
    }
    if (orphanKeys.length > 0) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const orphanKey of orphanKeys) {
          delDocs.run(orphanKey);
          delSourceMeta.run(orphanKey);
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    }

    const seenKeys = new Set();
    const toUpdate = [];
    for (const node of nodes) {
      const sources = collectNodeSources(node, includeFull);
      for (const src of sources) {
        if (seenKeys.has(src.sourceKey)) continue;
        seenKeys.add(src.sourceKey);
        const st = statSafe(src.filePath);
        if (!st) continue;
        checkedSources++;
        const existing = getMeta.get(src.sourceKey);
        const curHeadSig = computeHeadSignature(src.filePath);
        if (
          existing &&
          Math.abs(Number(existing.mtime_ms) - st.mtimeMs) < 1 &&
          Number(existing.size) === st.size &&
          existing.head_sig === curHeadSig
        ) {
          continue;
        }
        const prevSize = existing ? Number(existing.size) : 0;
        const prevOffset = existing ? Number(existing.last_byte_offset) : 0;
        const prevLines = existing ? Number(existing.total_lines) : 0;
        const incremental = Boolean(
          (src.kind === "transcript" || src.kind === "transcript_full") &&
            existing &&
            prevSize > 0 &&
            st.size > prevSize &&
            prevOffset === prevSize &&
            existing.head_sig &&
            existing.head_sig === curHeadSig &&
            prevLines > 0 &&
            endsWithNewlineAt(src.filePath, prevSize)
        );
        toUpdate.push({
          src,
          st,
          curHeadSig,
          incremental,
          startByteOffset: prevSize,
          startLineNum: prevLines,
        });
      }
    }

    for (const item of toUpdate) {
      const { src, st, curHeadSig, incremental, startByteOffset, startLineNum } = item;
      const { totalLines, rows } = incremental
        ? await readTranscriptRowsFromOffset(src, startByteOffset, startLineNum)
        : await readSourceRows(src);
      const now = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!incremental) {
          delDocs.run(src.sourceKey);
        }
        for (const r of rows) {
          insDoc.run(
            r.source_key,
            r.conversation_id,
            r.generation,
            r.doc_kind,
            r.line_start,
            r.line_end,
            r.step_type,
            r.created_at,
            r.title,
            r.section,
            r.body
          );
        }
        upsertMeta.run(
          src.sourceKey,
          src.conversationId,
          src.kind,
          src.filePath,
          st.mtimeMs,
          st.size,
          totalLines,
          st.size,
          curHeadSig,
          now
        );
        db.exec("COMMIT");
        updatedSources++;
        if (incremental) incrementalUpdates++;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    }

    return {
      ok: true,
      engine: "sqlite-fts5",
      dbPath,
      checkedSources,
      updatedSources,
      incrementalUpdates,
    };
  } catch (err) {
    return {
      ok: false,
      engine: "fallback",
      error: err?.message || String(err),
      indexedSources: 0,
      updatedSources: 0,
      incrementalUpdates: 0,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failure
      }
    }
  }
}

function buildFocusedExcerpt(text, query, isRegex, regexObj, maxLen = 210) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  if (raw.length <= maxLen) return raw;

  let matchIdx = -1;
  let matchLen = 1;
  if (isRegex && regexObj) {
    regexObj.lastIndex = 0;
    const m = regexObj.exec(raw);
    if (m) {
      matchIdx = m.index;
      matchLen = Math.max(1, m[0].length);
    }
  } else {
    const terms = String(query || "").trim().split(/\s+/).filter(Boolean);
    const lower = raw.toLowerCase();
    for (const term of terms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        matchIdx = idx;
        matchLen = term.length;
        break;
      }
    }
  }

  if (matchIdx === -1) return raw.slice(0, maxLen - 3) + "...";
  const half = Math.floor((maxLen - Math.min(matchLen, maxLen)) / 2);
  let start = Math.max(0, matchIdx - half);
  let end = Math.min(raw.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);
  let slice = raw.slice(start, end);
  if (start > 0 && slice.length > 3) slice = "..." + slice.slice(3);
  if (end < raw.length && slice.length > 3) slice = slice.slice(0, -3) + "...";
  return slice;
}

function docKindAndTypeScore(docKind, stepType, { line = 1, body = "" } = {}) {
  if (
    (docKind === "transcript" || docKind === "transcript_full") &&
    stepType === "USER_INPUT" &&
    isHandoffSeedText(body, line)
  ) {
    return 12;
  }
  let score = 0;
  if (docKind === "digest") score += 100;
  else if (docKind === "summary") score += 75;
  else if (stepType === "USER_INPUT") score += 50;
  else if (stepType === "PLANNER_RESPONSE") score += 35;
  else if (stepType === "ERROR_MESSAGE" || stepType === "CHECKPOINT") score += 28;
  else score += 8;
  return score;
}

function getMatchedTerms(text, terms) {
  if (!text || !terms.length) return [];
  const lower = String(text).toLowerCase();
  const matched = [];
  const seen = new Set();
  for (const t of terms) {
    const lt = t.toLowerCase();
    if (!lt || seen.has(lt)) continue;
    if (lower.includes(lt)) {
      seen.add(lt);
      matched.push(t);
    }
  }
  return matched;
}

function matchesQuery(text, query, terms, isRegex, regexObj) {
  if (!text) return false;
  if (isRegex && regexObj) {
    regexObj.lastIndex = 0;
    return regexObj.test(text);
  }
  const lower = text.toLowerCase();
  if (terms.length <= 1) {
    return lower.includes(String(query || "").trim().toLowerCase());
  }
  return terms.every((t) => lower.includes(t.toLowerCase()));
}

function buildFtsMatchQuery(terms) {
  const quoted = terms.map((t) => `"${t.replace(/"/g, '""')}"`);
  return quoted.join(" AND ");
}

function buildFtsOrMatchQuery(terms) {
  const quoted = terms.map((t) => `"${t.replace(/"/g, '""')}"`);
  return quoted.join(" OR ");
}

function allowedDocKinds(scope, includeFull, allowFullFallback = false) {
  const allowFull = Boolean(includeFull || allowFullFallback);
  if (scope === "digests") return ["digest", "summary"];
  if (scope === "transcript") {
    return allowFull ? ["transcript_full", "transcript"] : ["transcript"];
  }
  return allowFull
    ? ["digest", "summary", "transcript_full", "transcript"]
    : ["digest", "summary", "transcript"];
}

function filterNodeRow(row, nodeInfo, typeSet, scope, includeFull) {
  const kind = row.doc_kind;
  if (scope === "digests" && kind !== "digest" && kind !== "summary") return false;
  if (scope === "transcript" && kind !== "transcript" && kind !== "transcript_full") return false;
  if (kind === "transcript_full" && !includeFull && nodeInfo?.hasTranscript !== false) return false;
  if (kind === "transcript" && includeFull && nodeInfo?.hasFull) return false;
  if (typeSet && (kind === "transcript" || kind === "transcript_full")) {
    if (!typeSet.has(String(row.step_type || "").toUpperCase())) return false;
  }
  return true;
}

function sortMatches(matches, order) {
  if (order === "newest") {
    matches.sort((a, b) => {
      if (b.generation !== a.generation) return b.generation - a.generation;
      if (b.line !== a.line) return b.line - a.line;
      return b._score - a._score;
    });
  } else if (order === "oldest") {
    matches.sort((a, b) => {
      if (a.generation !== b.generation) return a.generation - b.generation;
      return a.line - b.line;
    });
  } else {
    matches.sort((a, b) => {
      if (b._score !== a._score) return b._score - a._score;
      if (b.generation !== a.generation) return b.generation - a.generation;
      return a.line - b.line;
    });
  }
}

function applyPerConvAndTotalLimit(sortedMatches, limitPerConv, maxResults) {
  const counts = new Map();
  const selected = [];
  for (const m of sortedMatches) {
    const key = m.conversationId.toLowerCase();
    const cur = counts.get(key) || 0;
    if (cur >= limitPerConv) continue;
    counts.set(key, cur + 1);
    const { _score, ...clean } = m;
    selected.push(clean);
    if (selected.length >= maxResults) break;
  }
  return selected;
}

async function fallbackStreamSearch({
  nodes,
  query,
  terms,
  isRegex,
  regexObj,
  scope,
  typeSet,
  includeFull,
}) {
  const strictMatches = [];
  const orMatches = [];
  const allowOrFallback = !isRegex && terms.length >= 2;

  for (const node of nodes) {
    const sources = collectNodeSources(node, includeFull);
    for (const src of sources) {
      if (scope === "digests" && src.kind !== "digest" && src.kind !== "summary") continue;
      if (scope === "transcript" && src.kind !== "transcript" && src.kind !== "transcript_full") continue;
      const { rows } = await readSourceRows(src);
      for (const r of rows) {
        if (
          typeSet &&
          (r.doc_kind === "transcript" || r.doc_kind === "transcript_full") &&
          !typeSet.has(r.step_type)
        ) {
          continue;
        }
        const combined = `${r.title}\n${r.section}\n${r.body}`;
        const base = docKindAndTypeScore(r.doc_kind, r.step_type, {
          line: r.line_start,
          body: r.body,
        });
        if (matchesQuery(combined, query, terms, isRegex, regexObj)) {
          const secBonus = matchesQuery(`${r.title}\n${r.section}`, query, terms, isRegex, regexObj) ? 20 : 0;
          strictMatches.push({
            conversationId: node.conversationId,
            url: node.url || `conversation://${node.conversationId}`,
            title: node.title || "",
            generation: r.generation,
            docKind: r.doc_kind,
            section: r.section,
            line: r.line_start,
            lineEnd: r.line_end,
            step_index: null,
            type: r.step_type,
            source: r.doc_kind,
            created_at: r.created_at,
            matched_field: r.doc_kind === "transcript" || r.doc_kind === "transcript_full" ? "content" : r.doc_kind,
            excerpt: buildFocusedExcerpt(r.body, query, isRegex, regexObj, 210),
            _score: base + secBonus,
          });
        } else if (allowOrFallback && strictMatches.length === 0) {
          const matchedTermsList = getMatchedTerms(combined, terms);
          if (matchedTermsList.length === 0) continue;
          const secBonus = getMatchedTerms(`${r.title}\n${r.section}`, terms).length > 0 ? 20 : 0;
          orMatches.push({
            conversationId: node.conversationId,
            url: node.url || `conversation://${node.conversationId}`,
            title: node.title || "",
            generation: r.generation,
            docKind: r.doc_kind,
            section: r.section,
            line: r.line_start,
            lineEnd: r.line_end,
            step_index: null,
            type: r.step_type,
            source: r.doc_kind,
            created_at: r.created_at,
            matched_field: r.doc_kind === "transcript" || r.doc_kind === "transcript_full" ? "content" : r.doc_kind,
            excerpt: buildFocusedExcerpt(r.body, matchedTermsList.join(" "), false, null, 210),
            _score: matchedTermsList.length * 30 + base + secBonus,
          });
        }
      }
    }
  }
  if (strictMatches.length > 0 || !allowOrFallback) {
    return {
      matches: strictMatches,
      matchMode: isRegex ? "regex" : "and",
    };
  }
  return {
    matches: orMatches,
    matchMode: "or_fallback",
  };
}

export async function searchIndexedNodes({
  nodes,
  query,
  isRegex = false,
  includeFull = false,
  scope: scopeArg = "all",
  types: typesArg = null,
  order: orderArg = "",
  reverse = false,
  limitPerConv = 6,
  maxResults = 15,
  dbPath = getHistoryIndexPath(),
}) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) {
    throw new Error("query is required and must be non-empty");
  }
  let regexObj = null;
  if (isRegex) {
    try {
      regexObj = new RegExp(cleanQuery, "i");
    } catch (err) {
      throw new Error(`Invalid regular expression: ${err.message}`);
    }
  }

  const scope = normalizeScope(scopeArg);
  const typeSet = normalizeTypeFilter(typesArg);
  const order = normalizeOrder(orderArg, reverse);
  const terms = isRegex ? [] : cleanQuery.split(/\s+/).filter(Boolean);

  const nodeMap = new Map();
  let allowFullFallback = false;
  for (const n of nodes) {
    const tr = findTranscriptPaths(n.conversationId, n.appDir || "");
    const hasTranscript = Boolean(
      tr.exists ||
        (n.transcriptPath &&
          !String(n.transcriptPath).endsWith("transcript_full.jsonl") &&
          statSafe(n.transcriptPath))
    );
    const hasFull = Boolean(tr.fullExists);
    if (!hasTranscript && hasFull) allowFullFallback = true;
    nodeMap.set(n.conversationId.toLowerCase(), {
      ...n,
      hasTranscript,
      hasFull,
    });
  }

  let syncRes;
  try {
    syncRes = await syncIndexForNodes(nodes, { dbPath, includeFull });
  } catch {
    syncRes = { ok: false, engine: "fallback" };
  }
  let candidates = null;
  let matchMode = isRegex ? "regex" : "and";

  if (syncRes.ok) {
    const sqlite = await loadSqliteModule();
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      let db = null;
      try {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        const convIds = nodes.map((n) => n.conversationId);
        if (convIds.length === 0) {
          return {
            engine: "sqlite-fts5",
            query: cleanQuery,
            matchMode,
            scope,
            order,
            searchedConversations: 0,
            totalNodesInScope: 0,
            totalMatches: 0,
            totalReturned: 0,
            truncated: false,
            matches: [],
          };
        }

        const convPlaceholders = convIds.map(() => "?").join(",");
        const kinds = allowedDocKinds(scope, includeFull, allowFullFallback);
        const kindPlaceholders = kinds.map(() => "?").join(",");
        const typeList = typeSet ? [...typeSet] : [];
        const typePlaceholders = typeList.map(() => "?").join(",");
        const stepTypeSqlAliased =
          typeList.length > 0
            ? ` AND (d.doc_kind NOT IN ('transcript', 'transcript_full') OR d.step_type IN (${typePlaceholders}))`
            : "";
        const stepTypeSqlUnaliased =
          typeList.length > 0
            ? ` AND (doc_kind NOT IN ('transcript', 'transcript_full') OR step_type IN (${typePlaceholders}))`
            : "";
        const canUseTrigramFts =
          !isRegex && terms.length > 0 && terms.every((t) => [...t].length >= 3);

        let rows = [];
        if (canUseTrigramFts) {
          const matchExpr = buildFtsMatchQuery(terms);
          try {
            rows = db
              .prepare(
                `SELECT d.conversation_id, d.generation, d.doc_kind, d.line_start, d.line_end,
                        d.step_type, d.created_at, d.title, d.section, d.body,
                        bm25(docs_fts, 2.0, 2.0, 1.0) AS fts_rank
                 FROM docs_fts
                 JOIN docs d ON d.id = docs_fts.rowid
                 WHERE docs_fts MATCH ?
                   AND d.conversation_id IN (${convPlaceholders})
                   AND d.doc_kind IN (${kindPlaceholders})${stepTypeSqlAliased}
                 LIMIT 400`
              )
              .all(matchExpr, ...convIds, ...kinds, ...typeList);
          } catch {
            rows = [];
          }
        }

        if (!canUseTrigramFts || rows.length === 0) {
          const relevanceOrder =
            "ORDER BY CASE WHEN doc_kind = 'digest' THEN 0 WHEN doc_kind = 'summary' THEN 1 ELSE 2 END ASC, generation DESC, line_start DESC";
          if (!isRegex && terms.length > 0) {
            const termClauses = [];
            const termParams = [];
            for (const t of terms) {
              const lt = t.toLowerCase();
              termClauses.push(
                "(instr(lower(body), ?) > 0 OR instr(lower(section), ?) > 0 OR instr(lower(title), ?) > 0)"
              );
              termParams.push(lt, lt, lt);
            }
            rows = db
              .prepare(
                `SELECT conversation_id, generation, doc_kind, line_start, line_end,
                        step_type, created_at, title, section, body, 0.0 AS fts_rank
                 FROM docs
                 WHERE conversation_id IN (${convPlaceholders})
                   AND doc_kind IN (${kindPlaceholders})${stepTypeSqlUnaliased}
                   AND ${termClauses.join(" AND ")}
                 ${relevanceOrder}
                 LIMIT 600`
              )
              .all(...convIds, ...kinds, ...typeList, ...termParams);
          } else {
            rows = db
              .prepare(
                `SELECT conversation_id, generation, doc_kind, line_start, line_end,
                        step_type, created_at, title, section, body, 0.0 AS fts_rank
                 FROM docs
                 WHERE conversation_id IN (${convPlaceholders})
                   AND doc_kind IN (${kindPlaceholders})${stepTypeSqlUnaliased}
                 ${relevanceOrder}
                 LIMIT 1500`
              )
              .all(...convIds, ...kinds, ...typeList);
          }
        }

        candidates = [];
        for (const r of rows) {
          const nodeInfo = nodeMap.get(String(r.conversation_id).toLowerCase());
          if (!filterNodeRow(r, nodeInfo, typeSet, scope, includeFull)) continue;
          const combined = `${r.title}\n${r.section}\n${r.body}`;
          if (!matchesQuery(combined, cleanQuery, terms, isRegex, regexObj)) continue;

          const base = docKindAndTypeScore(r.doc_kind, r.step_type, {
            line: r.line_start,
            body: r.body,
          });
          const ftsBonus = Number.isFinite(Number(r.fts_rank))
            ? Math.min(25, Math.max(0, -Number(r.fts_rank) * 4))
            : 0;
          const secBonus = matchesQuery(`${r.title}\n${r.section}`, cleanQuery, terms, isRegex, regexObj)
            ? 20
            : 0;

          candidates.push({
            conversationId: nodeInfo?.conversationId || r.conversation_id,
            url: nodeInfo?.url || `conversation://${r.conversation_id}`,
            title: nodeInfo?.title || r.title || "",
            generation: Number.isFinite(Number(r.generation)) ? Number(r.generation) : 0,
            docKind: r.doc_kind,
            section: r.section,
            line: r.line_start,
            lineEnd: r.line_end,
            step_index: null,
            type: r.step_type,
            source: r.doc_kind,
            created_at: r.created_at,
            matched_field:
              r.doc_kind === "transcript" || r.doc_kind === "transcript_full"
                ? "content"
                : r.doc_kind,
            excerpt: buildFocusedExcerpt(r.body, cleanQuery, isRegex, regexObj, 210),
            _score: base + ftsBonus + secBonus,
          });
        }

        if (!isRegex && terms.length >= 2 && candidates.length === 0) {
          matchMode = "or_fallback";
          const collectOrCandidates = (orRows) => {
            const out = [];
            for (const r of orRows) {
              const nodeInfo = nodeMap.get(String(r.conversation_id).toLowerCase());
              if (!filterNodeRow(r, nodeInfo, typeSet, scope, includeFull)) continue;
              const combined = `${r.title}\n${r.section}\n${r.body}`;
              const matchedTermsList = getMatchedTerms(combined, terms);
              if (matchedTermsList.length === 0) continue;

              const base = docKindAndTypeScore(r.doc_kind, r.step_type, {
                line: r.line_start,
                body: r.body,
              });
              const ftsBonus = Number.isFinite(Number(r.fts_rank))
                ? Math.min(25, Math.max(0, -Number(r.fts_rank) * 4))
                : 0;
              const secBonus =
                getMatchedTerms(`${r.title}\n${r.section}`, terms).length > 0 ? 20 : 0;

              out.push({
                conversationId: nodeInfo?.conversationId || r.conversation_id,
                url: nodeInfo?.url || `conversation://${r.conversation_id}`,
                title: nodeInfo?.title || r.title || "",
                generation: Number.isFinite(Number(r.generation)) ? Number(r.generation) : 0,
                docKind: r.doc_kind,
                section: r.section,
                line: r.line_start,
                lineEnd: r.line_end,
                step_index: null,
                type: r.step_type,
                source: r.doc_kind,
                created_at: r.created_at,
                matched_field:
                  r.doc_kind === "transcript" || r.doc_kind === "transcript_full"
                    ? "content"
                    : r.doc_kind,
                excerpt: buildFocusedExcerpt(
                  r.body,
                  matchedTermsList.join(" "),
                  false,
                  null,
                  210
                ),
                _score: matchedTermsList.length * 30 + base + ftsBonus + secBonus,
              });
            }
            return out;
          };

          if (canUseTrigramFts) {
            let ftsOrRows = [];
            try {
              ftsOrRows = db
                .prepare(
                  `SELECT d.conversation_id, d.generation, d.doc_kind, d.line_start, d.line_end,
                          d.step_type, d.created_at, d.title, d.section, d.body,
                          bm25(docs_fts, 2.0, 2.0, 1.0) AS fts_rank
                   FROM docs_fts
                   JOIN docs d ON d.id = docs_fts.rowid
                   WHERE docs_fts MATCH ?
                     AND d.conversation_id IN (${convPlaceholders})
                     AND d.doc_kind IN (${kindPlaceholders})${stepTypeSqlAliased}
                   LIMIT 400`
                )
                .all(buildFtsOrMatchQuery(terms), ...convIds, ...kinds, ...typeList);
            } catch {
              ftsOrRows = [];
            }
            candidates = collectOrCandidates(ftsOrRows);
          }

          if (!canUseTrigramFts || candidates.length === 0) {
            const relevanceOrder =
              "ORDER BY CASE WHEN doc_kind = 'digest' THEN 0 WHEN doc_kind = 'summary' THEN 1 ELSE 2 END ASC, generation DESC, line_start DESC";
            const orTermClauses = [];
            const orTermParams = [];
            for (const t of terms) {
              const lt = t.toLowerCase();
              orTermClauses.push(
                "(instr(lower(body), ?) > 0 OR instr(lower(section), ?) > 0 OR instr(lower(title), ?) > 0)"
              );
              orTermParams.push(lt, lt, lt);
            }
            const sqlOrRows = db
              .prepare(
                `SELECT conversation_id, generation, doc_kind, line_start, line_end,
                        step_type, created_at, title, section, body, 0.0 AS fts_rank
                 FROM docs
                 WHERE conversation_id IN (${convPlaceholders})
                   AND doc_kind IN (${kindPlaceholders})${stepTypeSqlUnaliased}
                   AND (${orTermClauses.join(" OR ")})
                 ${relevanceOrder}
                 LIMIT 600`
              )
              .all(...convIds, ...kinds, ...typeList, ...orTermParams);
            candidates = collectOrCandidates(sqlOrRows);
          }
        }
      } catch {
        candidates = null;
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // Ignore close failure
          }
        }
      }
    }
  }

  let usedFallback = !syncRes.ok;
  if (candidates === null) {
    usedFallback = true;
    const streamRes = await fallbackStreamSearch({
      nodes,
      query: cleanQuery,
      terms,
      isRegex,
      regexObj,
      scope,
      typeSet,
      includeFull,
    });
    candidates = streamRes.matches;
    matchMode = streamRes.matchMode;
  }

  sortMatches(candidates, order);
  const selected = applyPerConvAndTotalLimit(candidates, limitPerConv, maxResults);
  const searchedCount = nodes.filter(
    (n) => n.transcriptExists || n.digestExists || n.summaryExists
  ).length;

  return {
    engine: usedFallback ? "stream-fallback" : "sqlite-fts5",
    query: cleanQuery,
    matchMode,
    scope,
    order,
    searchedConversations: searchedCount,
    totalNodesInScope: nodes.length,
    totalMatches: candidates.length,
    totalReturned: selected.length,
    truncated: candidates.length > selected.length,
    matches: selected,
  };
}

function kindLabel(m, lang = "en") {
  if (m.docKind === "digest") return lang === "zh" ? "本代档案" : "Episode Digest";
  if (m.docKind === "summary") return lang === "zh" ? "交接包" : "Handoff Brief";
  return m.type || "MSG";
}

/**
 * Format search results as compact, conversation-grouped Markdown capped safely below
 * the 8KB context-mode cutoff so single calls return cleanly without secondary reads.
 */
export function formatCompactSearchText(result, maxChars = 5500, language = "") {
  const lang = getRuntimeLanguage(language || result?.language);
  const isZh = lang === "zh";
  const matches = result?.matches || [];
  const fallbackNote =
    result?.matchMode === "or_fallback"
      ? isZh
        ? " · 部分词命中降级 (OR)"
        : " · partial-term OR fallback"
      : "";
  const header = [
    isZh
      ? `🔍 检索 \`${result?.query || ""}\` | 范围: ${result?.searchedConversations || 0} 个会话 | 总命中 ${result?.totalMatches ?? matches.length} 条，展示 ${matches.length} 条 (${result?.engine || "index"})${fallbackNote}`
      : `🔍 Query \`${result?.query || ""}\` | Scope: ${result?.searchedConversations || 0} session(s) | ${result?.totalMatches ?? matches.length} total match(es), showing ${matches.length} (${result?.engine || "index"})${fallbackNote}`,
  ];
  if (matches.length === 0) {
    header.push(
      "",
      isZh
        ? "（未命中匹配记录；可尝试缩短关键词、去掉类型限制或切换 `includeFull: true`）"
        : "(No matches found; try shorter keywords, dropping type filters, or setting `includeFull: true`)"
    );
    return header.join("\n");
  }

  const groups = new Map();
  for (const m of matches) {
    const key = m.conversationId;
    if (!groups.has(key)) {
      groups.set(key, {
        conversationId: key,
        generation: m.generation ?? 0,
        title: m.title || (isZh ? "未命名对话" : "Untitled Conversation"),
        items: [],
      });
    }
    groups.get(key).items.push(m);
  }

  const out = [...header];
  let len = out.join("\n").length;
  let clipped = false;

  for (const g of groups.values()) {
    const groupHeader = isZh
      ? `\n### [第${g.generation}代] ${g.title} (\`${g.conversationId.slice(0, 8)}\`)`
      : `\n### [Gen ${g.generation}] ${g.title} (\`${g.conversationId.slice(0, 8)}\`)`;
    if (len + groupHeader.length + 60 > maxChars) {
      clipped = true;
      break;
    }
    out.push(groupHeader);
    len += groupHeader.length + 1;

    for (const m of g.items) {
      const loc =
        m.lineEnd && m.lineEnd > m.line ? `L${m.line}-L${m.lineEnd}` : `L${m.line}`;
      const sec = m.section && (m.docKind === "digest" || m.docKind === "summary")
        ? ` (${m.section})`
        : "";
      const lineStr = `- **[${kindLabel(m, lang)} · ${loc}]**${sec}: ${m.excerpt}`;
      if (len + lineStr.length + 1 > maxChars - 80) {
        clipped = true;
        break;
      }
      out.push(lineStr);
      len += lineStr.length + 1;
    }
    if (clipped) break;
  }

  if (clipped || result?.truncated) {
    out.push(
      isZh
        ? "\n> 💡 提示：如需查看原始片段，可传对应 `conversationId` 与 `L` 行号给 `handoff_slice`；或加 `types=\"chat_only\"` / `scope=\"digests\"` 进一步聚焦。"
        : "\n> 💡 Tip: Pass `conversationId` and `L` line numbers to `handoff_slice` to inspect raw turns, or filter with `types=\"chat_only\"` / `scope=\"digests\"`."
    );
  }
  return out.join("\n");
}

function summarizeMarkdownDigest(text, perNodeBudget = 750, lang = "en") {
  const lines = String(text || "").split(/\r?\n/);
  const kept = [];
  for (const l of lines) {
    if (/^#\s+(?:本代历程档案|Episode Digest)/i.test(l)) continue;
    if (/^-\s+\*\*(?:对话 ID|模型|交接时间|对应接手包|Conversation ID|Model|Handoff Time|Handoff Summary)\*\*/i.test(l)) {
      continue;
    }
    kept.push(l);
  }
  const clean = kept.join("\n").trim();
  if (clean.length <= perNodeBudget) return clean;
  const suffix =
    lang === "zh"
      ? "\n... [可用 mode=\"digest\" 看全文]"
      : "\n... [use mode=\"digest\" for full archive]";
  return clean.slice(0, Math.max(0, perNodeBudget - suffix.length)).trimEnd() + suffix;
}

export async function getHandoffTimeline({
  nodes = [],
  targetNode = null,
  scope = "chain",
  mode = "",
  reverse = false,
  offset = 0,
  limit = 25,
  maxChars = 5500,
  language = "",
} = {}) {
  const lang = getRuntimeLanguage(language);
  const isZh = lang === "zh";
  const effectiveScope = scope === "single" ? "single" : "chain";
  const effectiveMode = mode || (effectiveScope === "single" ? "turns" : "digests");

  if (effectiveMode === "digest" && targetNode) {
    const filePath =
      (targetNode.digestPath && statSafe(targetNode.digestPath) && targetNode.digestPath) ||
      (targetNode.summaryPath && statSafe(targetNode.summaryPath) && targetNode.summaryPath) ||
      "";
    let content = "";
    let sourceKind = "none";
    if (filePath) {
      content = fs.readFileSync(filePath, "utf8");
      sourceKind = filePath === targetNode.digestPath ? "digest" : "summary";
    } else if (targetNode.transcriptPath && statSafe(targetNode.transcriptPath)) {
      const sk = await extractObjectiveSkeleton(targetNode.transcriptPath, {
        language: lang,
      });
      content = buildEpisodeDigestDocument({
        conversationId: targetNode.conversationId,
        title: targetNode.title,
        generation: targetNode.generation ?? 0,
        model: targetNode.model || targetNode.modelId,
        modelDigestText: "",
        skeleton: sk,
        language: lang,
      });
      sourceKind = "auto_skeleton";
    }
    if (!content.trim()) {
      const emptyMsg = isZh
        ? "（该会话尚未生成历程档案、交接包或转录文件）"
        : "(No episode digest, summary, or transcript available yet for this session)";
      return {
        scope: "single",
        mode: "digest",
        conversationId: targetNode.conversationId,
        title: targetNode.title || "",
        generation: targetNode.generation ?? 0,
        sourceKind,
        totalChars: 0,
        hasMore: false,
        nextOffset: null,
        text: emptyMsg,
      };
    }
    const startIdx = Math.max(0, Number(offset) || 0);
    const slice = content.slice(startIdx, startIdx + maxChars);
    return {
      scope: "single",
      mode: "digest",
      conversationId: targetNode.conversationId,
      title: targetNode.title || "",
      generation: targetNode.generation ?? 0,
      sourceKind,
      totalChars: content.length,
      hasMore: startIdx + slice.length < content.length,
      nextOffset: startIdx + slice.length < content.length ? startIdx + slice.length : null,
      text: slice,
    };
  }

  if (effectiveMode === "turns") {
    const node = targetNode || nodes[nodes.length - 1];
    if (!node) {
      return {
        scope: "single",
        mode: "turns",
        totalItems: 0,
        items: [],
        text: isZh ? "未找到目标对话。" : "Target conversation not found.",
      };
    }
    const tr = findTranscriptPaths(node.conversationId, node.appDir || "");
    const tPath = tr.exists
      ? tr.transcriptPath
      : node.transcriptPath && statSafe(node.transcriptPath)
        ? node.transcriptPath
        : tr.fullExists
          ? tr.fullTranscriptPath
          : "";
    const sk = await extractObjectiveSkeleton(tPath, { language: lang });
    const allItems = reverse ? [...sk.timelineItems].reverse() : sk.timelineItems;
    const start = Math.max(0, Number(offset) || 0);
    const count = Math.min(80, Math.max(1, Number(limit) || 25));
    const page = allItems.slice(start, start + count);

    const lines = [
      isZh
        ? `🕒 **[第${node.generation ?? 0}代] ${node.title || node.conversationId}** (\`${node.conversationId.slice(0, 8)}\`) 时间线`
        : `🕒 **[Gen ${node.generation ?? 0}] ${node.title || node.conversationId}** (\`${node.conversationId.slice(0, 8)}\`) Timeline`,
      isZh
        ? `共 ${sk.stats.totalLines} 行 · 用户 ${sk.stats.userTurnCount} 轮 · 回复 ${sk.stats.plannerTurnCount} 轮 · 工具 ${sk.stats.toolStepCount} 步 · 错误 ${sk.stats.errorCount}`
        : `${sk.stats.totalLines} lines · ${sk.stats.userTurnCount} user turn(s) · ${sk.stats.plannerTurnCount} reply(s) · ${sk.stats.toolStepCount} tool step(s) · ${sk.stats.errorCount} error(s)`,
    ];
    if (sk.editedFiles.length > 0) {
      const filesText = sk.editedFiles
        .slice(0, 10)
        .map(
          (f) =>
            `${path.basename(f.path)}(L${f.firstLine}${f.lastLine !== f.firstLine ? "-" + f.lastLine : ""})`
        )
        .join(", ");
      lines.push(isZh ? `改动文件: ${filesText}` : `Edited files: ${filesText}`);
    }
    lines.push("");

    let len = lines.join("\n").length;
    const returned = [];
    for (const item of page) {
      const ts = item.createdAt ? ` ${item.createdAt.slice(11, 19)}` : "";
      let rowStr = `- \`L${item.line}\`${ts} **[${item.type}]** ${item.preview}`;
      if (len + rowStr.length + 1 > maxChars - 80) {
        if (returned.length === 0) {
          // Guarantee forward pagination progress even when maxChars is tight
          const room = Math.max(60, maxChars - 80 - len);
          rowStr = rowStr.length > room ? rowStr.slice(0, room - 3) + "..." : rowStr;
        } else {
          break;
        }
      }
      lines.push(rowStr);
      len += rowStr.length + 1;
      returned.push(item);
    }

    const nextOffset = start + returned.length < allItems.length ? start + returned.length : null;
    if (nextOffset !== null) {
      lines.push(
        isZh
          ? `\n> 下一页可用 \`offset: ${nextOffset}\`（共 ${allItems.length} 条里程碑）`
          : `\n> Next page: \`offset: ${nextOffset}\` (${allItems.length} total milestones)`
      );
    }

    return {
      scope: "single",
      mode: "turns",
      conversationId: node.conversationId,
      title: node.title || "",
      generation: node.generation ?? 0,
      stats: sk.stats,
      editedFiles: sk.editedFiles,
      totalItems: allItems.length,
      offset: start,
      nextOffset,
      items: returned,
      text: lines.join("\n"),
    };
  }

  // Chain overview mode ("digests")
  const ordered = reverse ? [...nodes].reverse() : [...nodes];
  const perBudget = Math.max(380, Math.floor((maxChars - 300) / Math.max(1, ordered.length)));
  const header = isZh
    ? `📚 **交接链历程总览**（共 ${ordered.length} 代）`
    : `📚 **Handoff Chain Timeline** (${ordered.length} generation(s))`;
  const sections = [header];
  const nodeSummaries = [];
  let len = header.length;

  for (const n of ordered) {
    let preview = "";
    let sourceKind = "none";
    if (n.digestPath && statSafe(n.digestPath)) {
      preview = summarizeMarkdownDigest(
        fs.readFileSync(n.digestPath, "utf8"),
        perBudget,
        lang
      );
      sourceKind = "digest";
    } else if (n.summaryPath && statSafe(n.summaryPath)) {
      preview = summarizeMarkdownDigest(
        fs.readFileSync(n.summaryPath, "utf8"),
        perBudget,
        lang
      );
      sourceKind = "summary";
    } else if (n.transcriptPath && statSafe(n.transcriptPath)) {
      const sk = await extractObjectiveSkeleton(n.transcriptPath, {
        maxTurns: 8,
        language: lang,
      });
      const turnsTxt = sk.userTurns.map((u) => `- L${u.line}: ${u.preview}`).join("\n");
      const editTxt = sk.editedFiles.length
        ? `\n${isZh ? "编辑文件" : "Edited files"}: ${sk.editedFiles.slice(0, 6).map((f) => path.basename(f.path)).join(", ")}`
        : "";
      const statLine = isZh
        ? `${sk.stats.totalLines} 行 · 用户 ${sk.stats.userTurnCount} 轮`
        : `${sk.stats.totalLines} lines · ${sk.stats.userTurnCount} user turn(s)`;
      preview = `${statLine}\n${turnsTxt}${editTxt}`.slice(0, perBudget);
      sourceKind = "auto_skeleton";
    } else {
      preview = isZh
        ? "（尚未生成历程档案或转录文件）"
        : "(No episode digest or transcript available yet)";
    }

    const genNum = n.generation ?? n.index ?? 0;
    const tag = n.isCurrent ? (isZh ? " · 当前会话" : " · current") : "";
    const badge = isZh
      ? sourceKind === "digest"
        ? "档案"
        : sourceKind === "summary"
          ? "交接包"
          : "骨架"
      : sourceKind === "digest"
        ? "digest"
        : sourceKind === "summary"
          ? "summary"
          : "skeleton";
    const untitled = isZh ? "未命名" : "Untitled";
    const block = isZh
      ? `\n### [第${genNum}代${tag}] ${n.title || untitled} (\`${n.conversationId.slice(0, 8)}\` · ${badge})\n${preview}`
      : `\n### [Gen ${genNum}${tag}] ${n.title || untitled} (\`${n.conversationId.slice(0, 8)}\` · ${badge})\n${preview}`;
    if (len + block.length > maxChars - 60 && nodeSummaries.length > 0) {
      sections.push(
        isZh
          ? `\n> 其余代次已按 ${maxChars} 字符预算省略，可传具体 \`conversationId\` 与 \`mode="digest"\` 查看全文。`
          : `\n> Remaining generations omitted under ${maxChars}-char budget; pass \`conversationId\` with \`mode="digest"\` to view in full.`
      );
      break;
    }
    sections.push(block);
    len += block.length;
    nodeSummaries.push({
      conversationId: n.conversationId,
      generation: genNum,
      title: n.title || "",
      sourceKind,
      preview,
    });
  }

  return {
    scope: "chain",
    mode: "digests",
    totalGenerations: ordered.length,
    nodes: nodeSummaries,
    text: sections.join("\n"),
  };
}
