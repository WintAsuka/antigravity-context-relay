#!/usr/bin/env node
/**
 * Context window usage report for Antigravity conversations.
 *
 * Ported to pure Node.js ESM and extended with live tail-step accounting from
 * antigravity-desktop-context (https://github.com/dimitr-io/antigravity-desktop-context),
 * Copyright (c) 2026 Dimitrios Ioannidis, licensed under the MIT License.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  UUID_RE,
  findConversationDb,
  findExistingModelCatalogPath,
  findLatestConversationId,
  findTranscriptPaths,
  getAppDirs,
  getGeminiDir,
  inferAppDirFromPath,
} from "./paths.mjs";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const UTF8_ENCODER = new TextEncoder();

// --- SQLite dynamic loader (with ExperimentalWarning suppression) ------------

let sqliteModPromise = null;
let warningPatched = false;

function ensureSqliteWarningSuppressed() {
  if (warningPatched) return;
  warningPatched = true;
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(warning, ...args) {
    const message =
      typeof warning === "string"
        ? warning
        : warning && typeof warning.message === "string"
          ? warning.message
          : "";
    const typeArg = args[0];
    const type =
      typeof typeArg === "string"
        ? typeArg
        : typeArg && typeof typeArg.type === "string"
          ? typeArg.type
          : warning && typeof warning.name === "string"
            ? warning.name
            : "";
    if (type === "ExperimentalWarning" && /sqlite/i.test(message)) {
      return;
    }
    return origEmitWarning.call(this, warning, ...args);
  };
}

async function loadSqliteModule() {
  if (!sqliteModPromise) {
    ensureSqliteWarningSuppressed();
    sqliteModPromise = import("node:sqlite").catch(() => null);
  }
  return sqliteModPromise;
}

// --- Protobuf decoder (BigInt varint for 64-bit / signed32 correctness) ------

export function decodeVarint(buf, pos = 0) {
  let val = 0n;
  let shift = 0n;
  let i = pos;
  const len = buf ? buf.length : 0;
  while (i < len) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [val, i];
    }
    shift += 7n;
    if (shift > 70n) {
      throw new Error("Varint overflow");
    }
  }
  throw new Error("Truncated varint");
}

function encodeVarintBytes(n) {
  let v = BigInt(n);
  const bytes = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) {
      bytes.push(b | 0x80);
    } else {
      bytes.push(b);
      return Buffer.from(bytes);
    }
  }
}

export class Msg {
  /** Lazily decoded protobuf message: field number -> list of raw values. */
  constructor(buf) {
    this.fields = new Map();
    if (!buf || buf.length === 0) return;
    const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
    let pos = 0;
    const n = bytes.length;
    while (pos < n) {
      try {
        const [tag, p1] = decodeVarint(bytes, pos);
        pos = p1;
        const fn = Number(tag >> 3n);
        const wt = Number(tag & 7n);
        let val;
        if (wt === 0) {
          [val, pos] = decodeVarint(bytes, pos);
        } else if (wt === 2) {
          const [lnBig, p2] = decodeVarint(bytes, pos);
          const ln = Number(lnBig);
          if (!Number.isSafeInteger(ln) || ln < 0 || p2 + ln > n) break;
          val = bytes.subarray(p2, p2 + ln);
          pos = p2 + ln;
        } else if (wt === 1) {
          if (pos + 8 > n) break;
          val = bytes.subarray(pos, pos + 8);
          pos += 8;
        } else if (wt === 5) {
          if (pos + 4 > n) break;
          val = bytes.subarray(pos, pos + 4);
          pos += 4;
        } else {
          break;
        }
        let bucket = this.fields.get(fn);
        if (!bucket) {
          bucket = [];
          this.fields.set(fn, bucket);
        }
        bucket.push(val);
      } catch {
        break;
      }
    }
  }

  has(fn) {
    return this.fields.has(fn);
  }

  int(fn, signed32 = false) {
    const list = this.fields.get(fn);
    if (!list || list.length === 0) return 0;
    let v = list[list.length - 1];
    if (typeof v !== "bigint") {
      if (typeof v === "number") v = BigInt(v);
      else return 0;
    }
    if (signed32 && v >= 1n << 63n) {
      v -= 1n << 64n;
    }
    return Number(v);
  }

  bytes(fn) {
    const list = this.fields.get(fn);
    if (!list || list.length === 0) return new Uint8Array(0);
    const v = list[list.length - 1];
    return v instanceof Uint8Array ? v : new Uint8Array(0);
  }

  str(fn) {
    return UTF8_DECODER.decode(this.bytes(fn));
  }

  msg(fn) {
    return this.has(fn) ? new Msg(this.bytes(fn)) : null;
  }

  msgs(fn) {
    const list = this.fields.get(fn);
    if (!list) return [];
    const out = [];
    for (const v of list) {
      if (v instanceof Uint8Array) {
        out.push(new Msg(v));
      }
    }
    return out;
  }
}

export function parseProtoMsg(buf) {
  return new Msg(buf);
}

// --- Constants & Step definitions --------------------------------------------

const STEP_CODE_ACTION = 10;
const STEP_VIEW_FILE = 14;
const STEP_USER_INPUT = 19;
const STEP_PLANNER_RESPONSE = 20;
const STEP_CHECKPOINT = 30;
const STEP_GENERIC = 140;

const STATUS_DONE = 3;
const GENERIC_TYPE = 132;
const ORIGINAL_STEP_TYPE_URL = "/gemini_coder.Step";

const TOKEN_SYSTEM_PROMPT = 1;
const TOKEN_TOOLS = 2;
const TOKEN_RULES = 3;
const TOKEN_MCP_TOOLS = 4;
const TOKEN_SKILLS = 5;
const TOKEN_SUBAGENTS = 6;
const TOKEN_CHAT_MESSAGES = 7;
const TOKEN_WORKFLOWS = 8;
const TOKEN_PLUGINS = 9;
const TOKEN_FLOWS = 10;

const STEP_TYPES = {
  UNSPECIFIED: 0,
  DUMMY: 1,
  FINISH: 2,
  PLAN_INPUT: 3,
  MQUERY: 4,
  CODE_ACTION: 5,
  GIT_COMMIT: 6,
  GREP_SEARCH: 7,
  VIEW_FILE: 8,
  LIST_DIRECTORY: 9,
  COMPILE: 10,
  VIEW_CODE_ITEM: 13,
  USER_INPUT: 14,
  PLANNER_RESPONSE: 15,
  ERROR_MESSAGE: 17,
  RUN_COMMAND: 21,
  CHECKPOINT: 23,
  PROPOSE_CODE: 24,
  FIND: 25,
  SUGGESTED_RESPONSES: 27,
  COMMAND_STATUS: 28,
  MEMORY: 29,
  READ_URL_CONTENT: 31,
  VIEW_CONTENT_CHUNK: 32,
  SEARCH_WEB: 33,
  RETRIEVE_MEMORY: 34,
  MCP_TOOL: 38,
  MANAGER_FEEDBACK: 39,
  TOOL_CALL_PROPOSAL: 40,
  TOOL_CALL_CHOICE: 41,
  TRAJECTORY_CHOICE: 42,
  CLIPBOARD: 45,
  VIEW_FILE_OUTLINE: 47,
  POST_PR_REVIEW: 49,
  LIST_RESOURCES: 51,
  READ_RESOURCE: 52,
  LINT_DIFF: 53,
  FIND_ALL_REFERENCES: 54,
  BRAIN_UPDATE: 55,
  OPEN_BROWSER_URL: 56,
  RUN_EXTENSION_CODE: 57,
  PROPOSAL_FEEDBACK: 59,
  TRAJECTORY_SEARCH: 60,
  EXECUTE_BROWSER_JAVASCRIPT: 61,
  LIST_BROWSER_PAGES: 62,
  CAPTURE_BROWSER_SCREENSHOT: 63,
  CLICK_BROWSER_PIXEL: 64,
  READ_TERMINAL: 65,
  CAPTURE_BROWSER_CONSOLE_LOGS: 66,
  READ_BROWSER_PAGE: 67,
  BROWSER_GET_DOM: 68,
  CODE_SEARCH: 73,
  BROWSER_INPUT: 74,
  BROWSER_MOVE_MOUSE: 75,
  BROWSER_SELECT_OPTION: 76,
  BROWSER_SCROLL_UP: 77,
  BROWSER_SCROLL_DOWN: 78,
  BROWSER_CLICK_ELEMENT: 79,
  BROWSER_PRESS_KEY: 80,
  TASK_BOUNDARY: 81,
  NOTIFY_USER: 82,
  CODE_ACKNOWLEDGEMENT: 83,
  INTERNAL_SEARCH: 84,
  BROWSER_SUBAGENT: 85,
  FILE_CHANGE: 86,
  MOVE: 87,
  BROWSER_SCROLL: 88,
  KNOWLEDGE_GENERATION: 89,
  EPHEMERAL_MESSAGE: 90,
  GENERATE_IMAGE: 91,
  DELETE_DIRECTORY: 92,
  COMPILE_APPLET: 93,
  INSTALL_APPLET_DEPENDENCIES: 94,
  INSTALL_APPLET_PACKAGE: 95,
  BROWSER_RESIZE_WINDOW: 96,
  BROWSER_DRAG_PIXEL_TO_PIXEL: 97,
  CONVERSATION_HISTORY: 98,
  KNOWLEDGE_ARTIFACTS: 99,
  SEND_COMMAND_INPUT: 100,
  SYSTEM_MESSAGE: 101,
  WAIT: 102,
  AGENCY_TOOL_CALL: 103,
  CIDER_AGENT_DUMMY: 104,
  BUILD_CLEANER: 105,
  BLAZE_BUILD_TARGETS: 106,
  BLAZE_TEST_TARGETS: 107,
  SET_UP_FIREBASE: 108,
  MOMA: 109,
  RESTART_DEV_SERVER: 110,
  DEPLOY_FIREBASE: 111,
  SHELL_EXEC: 112,
  BROWSER_MOUSE_WHEEL: 113,
  LINT_APPLET: 114,
  KI_INSERTION: 116,
  RETRIEVE_CONTENT: 117,
  CRITIQUE: 118,
  FINDINGS: 119,
  BROWSER_MOUSE_UP: 120,
  BROWSER_MOUSE_DOWN: 121,
  WORKSPACE_API: 122,
  BROWSER_LIST_NETWORK_REQUESTS: 123,
  BROWSER_GET_NETWORK_REQUEST: 124,
  BROWSER_REFRESH_PAGE: 125,
  EDIT_NOTEBOOK: 126,
  INVOKE_SUBAGENT: 127,
  WRITE_BLOB: 128,
  READ_NOTEBOOK: 129,
  PROPOSE_AI_COMMENTS: 130,
  START_CODE_REVIEW: 131,
  GENERIC: 132,
  SET_UP_CLOUD_SQL: 133,
  EXECUTE_NOTEBOOK: 134,
  CLOUD_SQL_UPDATE_SCHEMA: 135,
  RPC_ACTION: 136,
  CLOUD_SQL_EXECUTE_SQL: 137,
  ASK_QUESTION: 138,
  DIRECTORY_RULES: 139,
  TOOL_SEARCH: 140,
};

const CAT_USER = 0;
const CAT_AGENT = 1;
const CAT_TOOL = 2;
const CAT_CHECKPOINT = 3;
const CAT_SYSTEM = 4;

// --- Formatting helpers ------------------------------------------------------

function fmtTok(n) {
  if (n >= 1_000_000) {
    const v = n / 1_000_000.0;
    return Number.isInteger(v) ? `${v.toFixed(0)}M` : `${v.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000.0).toFixed(1)}k`;
  }
  return String(n);
}

function fmtCtxLimit(n) {
  return fmtTok(n);
}

function goDiv4(n) {
  return Math.trunc(n / 4);
}

function shortenPath(uri) {
  let p = String(uri || "");
  if (p.startsWith("file:")) {
    try {
      const parsed = new URL(p);
      p = decodeURIComponent(parsed.pathname || "");
    } catch {
      // Keep original URI on parse error
    }
    if (p.length > 2 && p[0] === "/" && p[2] === ":") {
      p = p.slice(1);
    }
  }
  p = p.replace(/\\/g, "/");
  const home = os.homedir().replace(/\\/g, "/");
  if (home && p.startsWith(home)) {
    return "~" + p.slice(home.length);
  }
  return p;
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function truncateUtf8Bytes(text, maxBytes = 70, prefixBytes = 67) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return String(text || "");
  let cut = Math.min(prefixBytes, buf.length);
  // Find valid UTF-8 boundary <= cut (matches Python errors="ignore")
  let i = 0;
  let validEnd = 0;
  while (i < cut) {
    const b = buf[i];
    let step = 1;
    if ((b & 0x80) === 0) step = 1;
    else if ((b & 0xe0) === 0xc0) step = 2;
    else if ((b & 0xf0) === 0xe0) step = 3;
    else if ((b & 0xf8) === 0xf0) step = 4;
    if (i + step > cut) break;
    validEnd = i + step;
    i += step;
  }
  return buf.subarray(0, validEnd).toString("utf8") + "...";
}

// --- Step rehydration & stats collection -------------------------------------

function stepCategory(stepType) {
  if (stepType === 14) return CAT_USER;
  if (stepType === 15) return CAT_AGENT;
  if (stepType === 23) return CAT_CHECKPOINT;
  if (stepType === 0 || stepType === 2 || stepType === 101) return CAT_SYSTEM;
  return CAT_TOOL;
}

function packedOriginalStep(generic) {
  const result = generic.msg(2);
  if (!result) return null;
  const payload = result.msg(6);
  if (payload && payload.str(1).endsWith(ORIGINAL_STEP_TYPE_URL)) {
    return payload.bytes(2);
  }
  for (const entry of result.msgs(5)) {
    if (entry.str(1) === "__original_cortex_step") {
      const value = entry.msg(2);
      if (value && value.str(1).endsWith(ORIGINAL_STEP_TYPE_URL)) {
        return value.bytes(2);
      }
    }
  }
  return null;
}

function isSkillFile(filePath) {
  return String(filePath || "").replace(/\\/g, "/").endsWith("/SKILL.md");
}

class Step {
  constructor(pos, payload, stepType, status, metadata) {
    this.pos = pos;
    this.pb = new Msg(payload);
    this.type = this.pb.has(1) ? this.pb.int(1) : stepType;
    this.status = this.pb.has(4) ? this.pb.int(4) : status;
    this.md = this.pb.msg(5) || new Msg(metadata);
    this.viewFileOverride = null;
    if (this.type === GENERIC_TYPE) {
      this.rehydrate();
    }
  }

  rehydrate() {
    const generic = this.pb.msg(STEP_GENERIC);
    if (!generic) return;
    const original = packedOriginalStep(generic);
    if (original !== null) {
      this.pb = new Msg(original);
      this.type = this.pb.int(1);
      this.md = this.pb.msg(5) || new Msg(null);
      return;
    }
    const tc = this.md.msg(4);
    const toolName = tc ? tc.str(2) : "";
    if (!tc || (toolName !== "view_file" && toolName !== "read_file")) {
      return;
    }
    let args;
    try {
      args = JSON.parse(tc.str(3) || "{}");
    } catch {
      return;
    }
    let foundPath = "";
    for (const k of ["AbsolutePath", "Path", "FilePath"]) {
      if (typeof args?.[k] === "string" && args[k]) {
        foundPath = args[k];
        break;
      }
    }
    if (foundPath) {
      this.type = 8; // VIEW_FILE
      const pathBytes = UTF8_ENCODER.encode(foundPath);
      const parts = [
        Buffer.from([0x0a]),
        encodeVarintBytes(pathBytes.length),
        pathBytes,
      ];
      if (isSkillFile(foundPath)) {
        parts.push(Buffer.from([0x88, 0x01, 0x01]));
      }
      this.viewFileOverride = new Msg(Buffer.concat(parts));
    }
  }

  payload(fn) {
    if (fn === STEP_VIEW_FILE && this.viewFileOverride !== null) {
      return this.viewFileOverride;
    }
    return this.pb.msg(fn);
  }
}

function estimateStepTokens(step) {
  const ui = step.payload(STEP_USER_INPUT);
  const pr = step.payload(STEP_PLANNER_RESPONSE);
  let n;
  if (ui !== null) {
    n = ui.bytes(2).length;
  } else if (pr !== null) {
    n = pr.bytes(1).length;
  } else {
    const out = step.md.int(23, true);
    if (out > 0) return out;
    const tc = step.md.msg(4);
    n = tc ? tc.bytes(3).length : 0;
    const genMsg = step.pb.msg(STEP_GENERIC);
    const genRes = genMsg ? genMsg.msg(2) : null;
    if (genRes !== null) {
      n += genRes.bytes(1).length;
    }
    if (n === 0 && step.type === STEP_TYPES.SYSTEM_MESSAGE) {
      const sysLen = step.pb.bytes(114).length;
      if (sysLen > 0) n = sysLen;
    }
  }
  if (n === 0) return 0;
  return Math.max(1, goDiv4(n));
}

function stepTokens(step) {
  const usage = step.md.msg(9);
  if (usage !== null) {
    return usage.int(3);
  }
  return estimateStepTokens(step);
}

function compactionTokens(step) {
  const retries = step.md.msgs(28);
  for (let i = retries.length - 1; i >= 0; i--) {
    const usage = retries[i].msg(2);
    if (!usage) continue;
    const resp = usage.int(10);
    if (resp) return resp;
    const out = usage.int(3);
    const thinking = usage.int(9);
    return thinking < out ? out - thinking : 0;
  }
  return 0;
}

function checkpointSummaryTokens(step) {
  const t = compactionTokens(step);
  if (t) return t;
  const ck = step.payload(STEP_CHECKPOINT) || new Msg(null);
  return goDiv4(ck.bytes(4).length + ck.bytes(5).length + ck.bytes(6).length);
}

function checkpointNewerThanGeneration(steps, chatStart) {
  let i = steps.length - 1;
  while (i >= 0) {
    const s = steps[i];
    if (s.payload(STEP_CHECKPOINT) !== null && s.status === STATUS_DONE) {
      break;
    }
    i--;
  }
  if (i < 0) return [-1, null];
  for (let j = i + 1; j < steps.length; j++) {
    const s = steps[j];
    if (s.payload(STEP_PLANNER_RESPONSE) !== null && s.status === STATUS_DONE) {
      return [-1, null];
    }
  }
  const genCk = chatStart ? chatStart.int(2, true) : -1;
  const ckIdx = steps[i].payload(STEP_CHECKPOINT).int(1);
  if (genCk >= ckIdx) return [-1, null];
  return [i, steps[i]];
}

function chatTokensByCategory(items) {
  const out = [0, 0, 0, 0];
  let maxStepIdx = -1;
  if (!items || items.length === 0) return [false, out, maxStepIdx];
  for (const it of items) {
    const raw = it.str(1);
    const sepIdx = raw.indexOf(": ");
    if (sepIdx === -1) return [false, [0, 0, 0, 0], -1];
    const left = raw.slice(0, sepIdx);
    const right = raw.slice(sepIdx + 2);
    if (!/^[+-]?[0-9]+$/.test(left) || !Object.hasOwn(STEP_TYPES, right)) {
      return [false, [0, 0, 0, 0], -1];
    }
    const stepIdx = Number.parseInt(left, 10);
    if (Number.isFinite(stepIdx) && stepIdx > maxStepIdx) {
      maxStepIdx = stepIdx;
    }
    const cat = stepCategory(STEP_TYPES[right]);
    const tok = it.int(3, true);
    if (cat === CAT_USER) out[0] += tok;
    else if (cat === CAT_AGENT || cat === CAT_CHECKPOINT) out[1] += tok;
    else if (cat === CAT_TOOL) out[2] += tok;
    else out[3] += tok;
  }
  return [true, out, maxStepIdx];
}

function existsFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function existsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function detectSystemFiles(geminiDir, workspace, appDir) {
  if (!geminiDir) return [];
  const disp = "~/" + path.basename(geminiDir);
  const found = [];
  const rootGeminiMd = path.join(geminiDir, "GEMINI.md");
  if (existsFile(rootGeminiMd)) {
    found.push(`${disp}/GEMINI.md`);
  }
  for (const sub of ["skills", "rules", "agents", "global_workflows"]) {
    if (existsDir(path.join(geminiDir, sub))) {
      found.push(`${disp}/${sub}/`);
    }
  }
  if (appDir) {
    for (const sub of ["rules", "skills", "agents", "global_workflows"]) {
      if (existsDir(path.join(geminiDir, appDir, sub))) {
        found.push(`${disp}/${appDir}/${sub}/`);
      }
    }
  }
  if (workspace) {
    for (const root of [".agents", "_agents"]) {
      for (const sub of ["rules", "skills", "agents", "workflows"]) {
        if (existsDir(path.join(workspace, root, sub))) {
          found.push(`${root}/${sub}/`);
        }
      }
      const hooks = path.join(workspace, root, "hooks.json");
      if (existsFile(hooks)) {
        found.push(`${root}/hooks.json`);
      }
    }
  }
  return found.map((p) => [p, 0]);
}

function createEmptyStats(limit) {
  return {
    user: 0,
    agent: 0,
    tool: 0,
    checkpoint: 0,
    system_messages: 0,
    system_prompt: 0,
    system_tools: 0,
    system_overhead: 0,
    rules: 0,
    skills: 0,
    subagents: 0,
    legacy_workflows: 0,
    workflows: 0,
    plugins: 0,
    mcp_tools: 0,
    has_breakdown: false,
    active_checkpoint: -1,
    compacted: false,
    total: 0,
    limit,
    checkpoints: [],
    knowledge_files: [],
    artifact_files: [],
    skill_files: [],
  };
}

function sumTotalTokens(st) {
  return (
    st.user +
    st.agent +
    st.tool +
    st.system_messages +
    st.system_prompt +
    st.system_tools +
    st.system_overhead +
    st.rules +
    st.skills +
    st.subagents +
    st.legacy_workflows +
    st.workflows +
    st.plugins +
    st.mcp_tools
  );
}

function collectStats(steps, gen, limit) {
  const st = createEmptyStats(limit);
  const checkpoints = [];
  const knowledge = [];
  const artifacts = [];
  const skillFiles = [];
  const seenK = new Set();
  const seenA = new Set();
  const seenS = new Set();

  const chat = gen ? gen.msg(1) : null;
  const chatStart = chat ? chat.msg(9) : null;
  const [newerPos, newerStep] = checkpointNewerThanGeneration(steps, chatStart);
  const hasNewer = newerStep !== null;
  st.compacted = hasNewer;

  for (let pos = 0; pos < steps.length; pos++) {
    const step = steps[pos];
    const cat = stepCategory(step.type);
    const tok = stepTokens(step);
    const counted = hasNewer && newerPos > pos ? 0 : tok;
    if (cat === CAT_USER) {
      st.user += counted;
    } else if (cat === CAT_AGENT) {
      st.agent += counted;
    } else if (cat === CAT_TOOL) {
      st.tool += counted;
    } else if (cat === CAT_CHECKPOINT) {
      st.checkpoint += tok;
      const ck = step.payload(STEP_CHECKPOINT);
      if (ck !== null) {
        checkpoints.push({
          index: ck.int(1),
          start: ck.int(11),
          end: ck.int(12),
          intent: ck.str(4),
        });
      }
    } else {
      st.system_messages += counted;
    }

    const ca = step.payload(STEP_CODE_ACTION);
    const result = ca ? ca.msg(2) : null;
    const edit = result ? result.msg(1) : null;
    if (edit !== null) {
      const uri = edit.str(8);
      const short = shortenPath(uri);
      if (ca.int(21) && !seenA.has(uri)) {
        seenA.add(uri);
        artifacts.push([short, tok]);
      }
      if (ca.int(24) && !seenK.has(uri)) {
        seenK.add(uri);
        knowledge.push([short, tok]);
      }
    }

    const vf = step.payload(STEP_VIEW_FILE);
    if (vf !== null && vf.int(17)) {
      const uri = vf.str(1);
      if (!seenS.has(uri)) {
        seenS.add(uri);
        skillFiles.push([shortenPath(uri), tok]);
      }
    }
  }

  const cwm = chatStart ? chatStart.msg(10) : null;
  const breakdown = cwm ? cwm.msg(3) : null;
  if (breakdown !== null) {
    st.has_breakdown = true;
    let seenPrompt = false;
    let seenTools = false;
    let chatTok = 0;
    let chatItems = [];
    for (const g of breakdown.msgs(1)) {
      const gtype = g.int(2);
      const gtok = g.int(4, true);
      if (gtype === TOKEN_SYSTEM_PROMPT) {
        let extracted = 0;
        for (const child of g.msgs(5)) {
          const name = child.str(1);
          const ctok = child.int(3, true);
          if (name === "flows") st.workflows += ctok;
          else if (name === "skills") st.skills += ctok;
          else if (name === "subagents") st.subagents += ctok;
          else continue;
          extracted += ctok;
        }
        st.system_prompt = gtok - extracted;
        seenPrompt = true;
      } else if (gtype === TOKEN_TOOLS) {
        st.system_tools = gtok;
        seenTools = true;
      } else if (gtype === TOKEN_RULES) {
        st.rules += gtok;
      } else if (gtype === TOKEN_MCP_TOOLS) {
        st.mcp_tools += gtok;
      } else if (gtype === TOKEN_SKILLS) {
        st.skills += gtok;
      } else if (gtype === TOKEN_SUBAGENTS) {
        st.subagents += gtok;
      } else if (gtype === TOKEN_CHAT_MESSAGES) {
        chatTok = gtok;
        chatItems = g.msgs(5);
      } else if (gtype === TOKEN_WORKFLOWS) {
        st.legacy_workflows += gtok;
      } else if (gtype === TOKEN_PLUGINS) {
        st.plugins += gtok;
      } else if (gtype === TOKEN_FLOWS) {
        st.workflows += gtok;
      }
    }

    if (!seenPrompt && !seenTools && chatTok) {
      const usage = chat ? chat.msg(4) : null;
      const apiInput = usage ? usage.int(2) + usage.int(5) : 0;
      if (chatTok < apiInput) {
        st.system_overhead = apiInput - chatTok;
      }
    }

    if (chatTok && !hasNewer) {
      const [ok, cats, maxChatStepIdx] = chatTokensByCategory(chatItems);
      if (ok) {
        [st.user, st.agent, st.tool, st.system_messages] = cats;
        // Antigravity writes cwm snapshot when starting a model call, so steps added
        // afterwards (just-finished planner response + tool outputs) would otherwise
        // lag by 1 invocation during mid-task checks and Stop checks.
        if (maxChatStepIdx >= 0) {
          for (let pos = 0; pos < steps.length; pos++) {
            const step = steps[pos];
            const stepIdx = typeof step.dbIdx === "number" ? step.dbIdx : pos;
            if (stepIdx <= maxChatStepIdx) continue;
            const cat = stepCategory(step.type);
            if (cat === CAT_CHECKPOINT) continue;
            const tok = stepTokens(step);
            if (tok <= 0) continue;
            if (cat === CAT_USER) st.user += tok;
            else if (cat === CAT_AGENT) st.agent += tok;
            else if (cat === CAT_TOOL) st.tool += tok;
            else st.system_messages += tok;
          }
        }
      } else {
        const est = st.user + st.agent + st.tool;
        if (est === 0) {
          st.agent = chatTok;
        } else {
          const f = chatTok / est;
          st.user = Math.trunc(st.user * f);
          st.agent = Math.trunc(st.agent * f);
          st.tool = Math.trunc(st.tool * f);
        }
      }
    }
  }

  if (chatStart !== null) {
    st.active_checkpoint = chatStart.int(2, true);
  }
  if (hasNewer) {
    st.agent += checkpointSummaryTokens(newerStep);
    st.active_checkpoint = newerStep.payload(STEP_CHECKPOINT).int(1);
  }

  st.total = sumTotalTokens(st);
  st.checkpoints = checkpoints;
  st.knowledge_files = knowledge;
  st.artifact_files = artifacts;
  st.skill_files = skillFiles;
  return st;
}

// --- Rendering ---------------------------------------------------------------

const CATEGORIES = [
  ["◉", "User messages", "user", true],
  ["◉", "Agent responses", "agent", true],
  ["◉", "Tool calls", "tool", true],
  ["⛁", "System prompt", "system_prompt", false],
  ["⛁", "System tools", "system_tools", false],
  ["⛁", "System overhead", "system_overhead", false],
  ["⛁", "Rules", "rules", false],
  ["⛁", "Skills", "skills", false],
  ["⛁", "Subagents", "subagents", false],
  ["⛁", "Legacy workflows", "legacy_workflows", false],
  ["⛁", "Workflows", "workflows", false],
  ["⛁", "Plugins", "plugins", false],
  ["⛁", "MCP tools", "mcp_tools", false],
  ["◉", "System messages", "system_messages", false],
];

const GRID_COLORS = [
  "\x1b[90m",
  "\x1b[36m",
  "\x1b[35m",
  "\x1b[33m",
  "\x1b[34m",
  "\x1b[2m",
];

function pct(n, limit) {
  return limit ? (n / limit) * 100.0 : 0.0;
}

function statsHeading(st) {
  if (st.compacted) {
    return "Estimated after compaction · updates next turn";
  }
  if (st.has_breakdown) {
    return "Token usage by category";
  }
  return "Estimated usage (awaiting generation)";
}

function renderStats(st, model) {
  const used = st.total;
  const limit = st.limit;
  const out = [];
  if (limit) {
    out.push(
      `${model} · ${fmtTok(used)}/${fmtCtxLimit(limit)} tokens\n (${Math.min(100.0, pct(used, limit)).toFixed(1)}%)\n`
    );
  } else {
    out.push(`${model} · ${fmtTok(used)}/Unknown tokens\n`);
  }
  out.push(`${statsHeading(st)}\n`);
  for (const [icon, name, key, always] of CATEGORIES) {
    const tok = st[key];
    if (always || tok) {
      out.push(`${icon} ${name}: ${fmtTok(tok)} tokens (${pct(tok, limit).toFixed(1)}%)\n`);
    }
  }
  const free = used < limit ? limit - used : 0;
  out.push(`□ Free space: ${fmtTok(free)} (${pct(free, limit).toFixed(1)}%)\n`);
  if (st.checkpoint) {
    out.push(
      `⊠ Checkpoint buffer: ${fmtTok(st.checkpoint)} tokens (not counted in usage)\n`
    );
  }
  return out.join("");
}

function gridSegments(st) {
  return [
    st.system_prompt + st.system_tools + st.system_overhead,
    st.user,
    st.agent,
    st.tool,
    st.rules +
      st.skills +
      st.subagents +
      st.legacy_workflows +
      st.workflows +
      st.plugins +
      st.mcp_tools,
  ];
}

function renderGrid(st, width, rows, color) {
  const cols = Math.max(10, Math.trunc(width / 2));
  const totalCells = Math.max(1, rows) * cols;
  const limit = st.limit;
  let counts = gridSegments(st).map((tok) =>
    !tok || !limit ? 0 : Math.max(1, Math.trunc((tok / limit) * totalCells))
  );
  const used = counts.reduce((a, b) => a + b, 0);
  if (used > totalCells) {
    const f = totalCells / used;
    counts = counts.map((c) => Math.trunc(c * f));
  }
  counts.push(totalCells - counts.reduce((a, b) => a + b, 0));

  const cells = [];
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i];
    const glyph = i === 5 ? "□" : "◉";
    const cell = color ? `${GRID_COLORS[i]}${glyph}\x1b[0m` : glyph;
    for (let k = 0; k < n; k++) {
      cells.push(cell);
    }
  }
  const lines = [];
  const rowCount = Math.trunc(cells.length / cols);
  for (let r = 0; r < rowCount; r++) {
    lines.push(cells.slice(r * cols, (r + 1) * cols).join(" "));
  }
  return lines;
}

function checkpointView(st) {
  const cks = st.checkpoints;
  if (!cks || cks.length === 0) return null;
  let active = null;
  let historical = 0;
  for (const ck of cks) {
    if (st.active_checkpoint >= 0 && ck.index === st.active_checkpoint) {
      active = ck;
    } else {
      historical++;
    }
  }
  if (active === null) {
    active = cks[cks.length - 1];
    historical = cks.length - 1;
  }
  let text = truncateUtf8Bytes(active.intent || "", 70, 67);
  if (!text) {
    text = `steps ${active.start}–${active.end}`;
  }
  return {
    count: cks.length,
    active_number: active.index + 1,
    active_text: text,
    historical,
  };
}

function renderCheckpoints(st) {
  const view = checkpointView(st);
  if (view === null) return "";
  const out = [
    `Checkpoints (${view.count}) · /rewind\n`,
    `└ Checkpoint ${view.active_number} (active, in context): ${view.active_text}\n`,
  ];
  if (view.historical) {
    out.push(
      `  ${view.historical} historical checkpoint(s) (summarized, not in context)\n`
    );
  }
  return out.join("");
}

function renderFileSection(title, subtitle, items) {
  if (!items || items.length === 0) return "";
  const out = [`\n${title} · ${subtitle}\n`];
  for (const [p, tok] of items) {
    out.push(tok > 0 ? ` └ ${p}: ${fmtTok(tok)} tokens\n` : ` └ ${p}\n`);
  }
  return out.join("");
}

function renderTelemetryLine(telemetry, quota) {
  const parts = [];
  const latest = telemetry?.latest_turn;
  const totals = telemetry?.session_totals;
  const rawHitPct =
    totals &&
    totals.avg_cache_hit_pct !== null &&
    totals.avg_cache_hit_pct !== undefined &&
    Number.isFinite(Number(totals.avg_cache_hit_pct))
      ? Number(totals.avg_cache_hit_pct)
      : latest &&
          latest.cache_hit_pct !== null &&
          latest.cache_hit_pct !== undefined &&
          Number.isFinite(Number(latest.cache_hit_pct))
        ? Number(latest.cache_hit_pct)
        : null;
  if (rawHitPct !== null) {
    parts.push(`Cache ${rawHitPct.toFixed(1)}%`);
  }
  if (latest && latest.tps !== null && latest.tps !== undefined) {
    parts.push(`${Number(latest.tps).toFixed(1)} tok/s`);
  }
  if (totals && typeof totals.est_cost_usd === "number") {
    const costStr =
      totals.est_cost_usd >= 0.01 || totals.est_cost_usd === 0
        ? totals.est_cost_usd.toFixed(2)
        : totals.est_cost_usd.toFixed(4);
    parts.push(`Est. $${costStr}`);
  }
  if (quota && Number.isFinite(Number(quota.remaining_pct))) {
    parts.push(`Quota ${Number(quota.remaining_pct).toFixed(1)}%`);
  }
  return parts.length > 0 ? `\nTelemetry: ${parts.join(" · ")}` : "";
}

function render(st, model, systemFiles, termWidth, color, telemetry = null, quota = null) {
  const stats = renderStats(st, model);
  const gridWidth = Math.max(20, Math.trunc((2 * termWidth) / 5));
  let body;
  if (termWidth >= 70 && termWidth - gridWidth - 6 >= 40) {
    const newlineCount = (stats.match(/\n/g) || []).length;
    const grid = renderGrid(st, gridWidth, Math.max(3, newlineCount), color);
    const statLines = stats.replace(/\n+$/, "").split("\n");
    const pad = Math.max(10, Math.trunc(gridWidth / 2)) * 2 - 1;
    const lines = [];
    const total = Math.max(grid.length, statLines.length);
    for (let i = 0; i < total; i++) {
      const g = i < grid.length ? grid[i] : " ".repeat(pad);
      const s = i < statLines.length ? statLines[i] : "";
      lines.push(`${g}   ${s}`.replace(/\s+$/, ""));
    }
    body = lines.join("\n") + "\n";
  } else {
    const grid = renderGrid(st, termWidth >= 20 ? termWidth : 40, 3, color);
    body = `${stats}\n${grid.join("\n")}\n`;
  }

  const parts = ["└ Context Usage\n", "\n", body];
  const ck = renderCheckpoints(st);
  if (ck) {
    parts.push("\n", ck);
  }
  parts.push(renderFileSection("Knowledge files", "/rules", st.knowledge_files));
  parts.push(renderFileSection("Artifact files", "/artifact", st.artifact_files));
  parts.push(renderFileSection("Skill files", "/skill", st.skill_files));
  parts.push(renderFileSection("System files", "auto-loaded", systemFiles));
  parts.push("\nRelated: /artifact · /skill · /rewind");
  const telemetryLine = renderTelemetryLine(telemetry, quota);
  if (telemetryLine) {
    parts.push(telemetryLine);
  }
  return parts.join("");
}

// --- Model metadata helpers --------------------------------------------------

const NATIVE_CONTEXT_WINDOWS = [
  ["claude-opus-4-6", 250_000],
  ["claude-sonnet-4-6", 250_000],
  ["claude-", 1_000_000],
  ["gpt-oss-", 131_072],
  ["gemini-", 1_048_576],
];

const EFFORT_LEVELS = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const WORD_LABELS = { gpt: "GPT", oss: "OSS" };

function nativeWindowForSlug(slug) {
  for (const [prefix, tokens] of NATIVE_CONTEXT_WINDOWS) {
    if (slug.startsWith(prefix)) return tokens;
  }
  return 0;
}

function modelId(gen) {
  const planner = gen ? gen.msg(3) : null;
  return planner ? planner.str(28) : "";
}

function capitalize(str) {
  return str ? str[0].toUpperCase() + str.slice(1).toLowerCase() : "";
}

function modelLabel(slug) {
  const parts = String(slug || "").split("-");
  const effort =
    parts.length > 1 && EFFORT_LEVELS.has(parts[parts.length - 1])
      ? capitalize(parts.pop())
      : "";
  const words = [];
  for (const p of parts) {
    if (/^\d+$/.test(p) && words.length > 0 && /\d$/.test(words[words.length - 1])) {
      words[words.length - 1] += `.${p}`;
    } else if (Object.hasOwn(WORD_LABELS, p)) {
      words.push(WORD_LABELS[p]);
    } else if (p && /^\d/.test(p)) {
      words.push(p.toUpperCase());
    } else {
      words.push(capitalize(p));
    }
  }
  const label = words.join(" ").replace("GPT OSS", "GPT-OSS");
  return effort ? `${label} (${effort})` : label;
}

function modelName(gen) {
  const chat = gen ? gen.msg(1) : null;
  if (chat && chat.str(21)) return chat.str(21);
  const slug = modelId(gen);
  if (slug) return modelLabel(slug);
  if (chat && chat.str(19)) return chat.str(19);
  return "Unknown Model";
}

function requestBudget(gen) {
  const chat = gen ? gen.msg(1) : null;
  const start = chat ? chat.msg(9) : null;
  const cwm = start ? start.msg(10) : null;
  return cwm ? cwm.int(4, true) : 0;
}

function contextLimit(gen) {
  const slug = modelId(gen);
  const nativeWin = nativeWindowForSlug(slug);
  if (nativeWin) return nativeWin;
  return requestBudget(gen);
}

// --- Data loading (SQLite + Transcript fallback) -----------------------------

function parseTrajectoryMetadata(data, conversationId = "") {
  if (!data) {
    return {
      isSubagent: false,
      parentConversationId: "",
      rootConversationId: "",
      subagentDepth: 0,
      available: true,
    };
  }
  const m = new Msg(data);
  const rawParent = m.has(5) ? m.str(5).trim() : "";
  const rawRoot = m.has(6) ? m.str(6).trim() : "";
  const subagentDepth = m.has(17) ? m.int(17, true) : 0;
  const convLower = String(conversationId || "").trim().toLowerCase();
  const parentConversationId =
    UUID_RE.test(rawParent) && rawParent.toLowerCase() !== convLower ? rawParent : "";
  const rootConversationId = UUID_RE.test(rawRoot) ? rawRoot : "";
  const isSubagent = Boolean(
    parentConversationId ||
      (rootConversationId && convLower && rootConversationId.toLowerCase() !== convLower) ||
      m.has(4) ||
      m.has(8) ||
      subagentDepth > 0
  );
  return {
    isSubagent,
    parentConversationId,
    rootConversationId,
    subagentDepth,
    available: true,
  };
}

function readTrajectoryMetaFromDb(db, conversationId = "") {
  let row = null;
  try {
    row = db
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .get();
  } catch {
    row = null;
  }
  if (!row || !row.data) {
    return {
      isSubagent: false,
      parentConversationId: "",
      rootConversationId: "",
      subagentDepth: 0,
      available: true,
    };
  }
  return parseTrajectoryMetadata(row.data, conversationId);
}

/**
 * Inspect trajectory_metadata_blob in a conversation SQLite DB to detect subagent metadata.
 */
export async function inspectConversationMeta(dbPath, conversationId = "") {
  const unavailable = {
    isSubagent: false,
    parentConversationId: "",
    rootConversationId: "",
    subagentDepth: 0,
    available: false,
  };
  const sqlite = await loadSqliteModule();
  if (!sqlite || typeof sqlite.DatabaseSync !== "function" || !dbPath || !existsFile(dbPath)) {
    return unavailable;
  }
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    return readTrajectoryMetaFromDb(db, conversationId);
  } catch {
    return unavailable;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Locate a conversation DB by ID and inspect whether it belongs to a subagent.
 */
export async function inspectConversationSubagent(conversationId, preferredAppDir = "") {
  const found = findConversationDb(conversationId, preferredAppDir);
  if (!found) {
    return {
      isSubagent: false,
      parentConversationId: "",
      rootConversationId: "",
      subagentDepth: 0,
      available: false,
    };
  }
  return inspectConversationMeta(found.dbPath, conversationId);
}

// --- Telemetry, Cost & Quota helpers -----------------------------------------

export function parseProtoDurationMs(durMsg) {
  if (!durMsg || (!durMsg.has(1) && !durMsg.has(2))) return null;
  const sec = durMsg.int(1, true);
  const nanos = durMsg.int(2, true);
  const ms = sec * 1000 + nanos / 1e6;
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms);
}

export function parseUsageFromGenMetadata(genMsg) {
  const msg =
    genMsg instanceof Msg
      ? genMsg
      : genMsg instanceof Uint8Array
        ? new Msg(genMsg)
        : null;
  if (!msg) return null;
  const chat = msg.msg(1);
  if (!chat) return null;
  const usage = chat.msg(4);
  if (!usage) return null;

  const uncached_input_tokens = Math.max(0, usage.int(2));
  const output_tokens = Math.max(0, usage.int(3));
  const cache_creation_tokens = Math.max(0, usage.int(4));
  const cache_read_tokens = Math.max(0, usage.int(5));
  const visible_output_tokens = Math.max(0, usage.int(9));
  const thinking_tokens = Math.max(0, usage.int(10));
  const total_input_tokens =
    uncached_input_tokens + cache_creation_tokens + cache_read_tokens;

  if (
    total_input_tokens === 0 &&
    output_tokens === 0 &&
    visible_output_tokens === 0 &&
    thinking_tokens === 0
  ) {
    return null;
  }

  const ttft_ms = parseProtoDurationMs(chat.msg(11));
  const duration_ms = parseProtoDurationMs(chat.msg(12));
  const cache_hit_ratio =
    total_input_tokens > 0 ? cache_read_tokens / total_input_tokens : null;
  const cache_hit_pct =
    cache_hit_ratio !== null ? Number((cache_hit_ratio * 100).toFixed(1)) : null;
  const tps =
    output_tokens > 0 && duration_ms !== null && duration_ms > 0
      ? Number((output_tokens / (duration_ms / 1000)).toFixed(1))
      : null;

  return {
    uncached_input_tokens,
    cache_creation_tokens,
    cache_read_tokens,
    total_input_tokens,
    output_tokens,
    visible_output_tokens,
    thinking_tokens,
    cache_hit_ratio,
    cache_hit_pct,
    ttft_ms,
    duration_ms,
    tps,
  };
}

export function estimateApiCostUsd(
  slug,
  { uncachedInput = 0, cacheRead = 0, cacheCreation = 0, output = 0 } = {}
) {
  const s = String(slug || "").trim().toLowerCase();
  let rates;
  if (
    s.startsWith("claude-opus-4-5") ||
    s.startsWith("claude-opus-4-6") ||
    s.startsWith("claude-opus-5")
  ) {
    rates = { input: 5, cacheRead: 0.5, cacheCreation: 6.25, output: 25 };
  } else if (s.startsWith("claude-opus")) {
    rates = { input: 15, cacheRead: 1.5, cacheCreation: 18.75, output: 75 };
  } else if (s.startsWith("claude-sonnet")) {
    rates = { input: 3, cacheRead: 0.3, cacheCreation: 3.75, output: 15 };
  } else if (s.startsWith("claude-haiku")) {
    rates = { input: 0.8, cacheRead: 0.08, cacheCreation: 1.0, output: 4 };
  } else if (/^gemini-[^/]*flash/i.test(s) || s.startsWith("gemini-3-flash")) {
    rates = { input: 0.3, cacheRead: 0.03, cacheCreation: 0.375, output: 2.5 };
  } else if (s.startsWith("gemini-")) {
    rates = { input: 1.25, cacheRead: 0.125, cacheCreation: 1.56, output: 10 };
  } else if (s.startsWith("gpt-")) {
    rates = { input: 2.5, cacheRead: 0.25, cacheCreation: 2.5, output: 10 };
  } else {
    rates = { input: 2.0, cacheRead: 0.2, cacheCreation: 2.5, output: 10 };
  }

  const uIn = Math.max(0, Number(uncachedInput) || 0);
  const cRead = Math.max(0, Number(cacheRead) || 0);
  const cCreate = Math.max(0, Number(cacheCreation) || 0);
  const outTok = Math.max(0, Number(output) || 0);
  const perM = 1_000_000;

  const estCostUsd = Number(
    (
      (uIn * rates.input +
        cRead * rates.cacheRead +
        cCreate * rates.cacheCreation +
        outTok * rates.output) /
      perM
    ).toFixed(4)
  );
  const estNoCacheCostUsd = Number(
    (((uIn + cRead + cCreate) * rates.input + outTok * rates.output) / perM).toFixed(4)
  );
  const estCacheSavedUsd = Number(
    Math.max(0, estNoCacheCostUsd - estCostUsd).toFixed(4)
  );
  return { estCostUsd, estNoCacheCostUsd, estCacheSavedUsd };
}

export function collectTelemetryFromGenRows(
  genRows,
  { slug = "", lastActivityMs = 0, cacheTtlMs = 5 * 60 * 1000, nowMs = Date.now() } = {}
) {
  if (!Array.isArray(genRows) || genRows.length === 0) return null;
  const parsedTurns = [];
  for (let i = 0; i < genRows.length; i++) {
    const row = genRows[i];
    if (!row) continue;
    const msg = row.msg || (row.data ? new Msg(row.data) : null);
    const parsed = parseUsageFromGenMetadata(msg);
    if (!parsed) continue;
    const idx = Number.isFinite(Number(row.idx)) ? Number(row.idx) : i;
    parsedTurns.push({ idx, ...parsed });
  }
  if (parsedTurns.length === 0) return null;

  let uncachedSum = 0;
  let cacheCreateSum = 0;
  let cacheReadSum = 0;
  let totalInSum = 0;
  let outSum = 0;
  let visibleOutSum = 0;
  let thinkingSum = 0;
  let tpsOutSum = 0;
  let tpsDurSum = 0;

  for (const t of parsedTurns) {
    uncachedSum += t.uncached_input_tokens;
    cacheCreateSum += t.cache_creation_tokens;
    cacheReadSum += t.cache_read_tokens;
    totalInSum += t.total_input_tokens;
    outSum += t.output_tokens;
    visibleOutSum += t.visible_output_tokens;
    thinkingSum += t.thinking_tokens;
    if (t.output_tokens > 0 && t.duration_ms !== null && t.duration_ms > 0) {
      tpsOutSum += t.output_tokens;
      tpsDurSum += t.duration_ms;
    }
  }

  const latest_turn = parsedTurns[parsedTurns.length - 1];
  const avg_cache_hit_pct =
    totalInSum > 0 ? Number(((cacheReadSum / totalInSum) * 100).toFixed(1)) : null;
  const avg_tps =
    tpsOutSum > 0 && tpsDurSum > 0
      ? Number((tpsOutSum / (tpsDurSum / 1000)).toFixed(1))
      : null;
  const cost = estimateApiCostUsd(slug, {
    uncachedInput: uncachedSum,
    cacheRead: cacheReadSum,
    cacheCreation: cacheCreateSum,
    output: outSum,
  });

  const session_totals = {
    turns: parsedTurns.length,
    uncached_input_tokens: uncachedSum,
    cache_creation_tokens: cacheCreateSum,
    cache_read_tokens: cacheReadSum,
    total_input_tokens: totalInSum,
    output_tokens: outSum,
    visible_output_tokens: visibleOutSum,
    thinking_tokens: thinkingSum,
    avg_cache_hit_pct,
    avg_tps,
    est_cost_usd: cost.estCostUsd,
    est_no_cache_cost_usd: cost.estNoCacheCostUsd,
    est_cache_saved_usd: cost.estCacheSavedUsd,
  };

  const cache_trend = parsedTurns.slice(-12).map((t) => ({
    idx: t.idx,
    hit_pct: t.cache_hit_pct,
    total_input: t.total_input_tokens,
    cache_read: t.cache_read_tokens,
  }));

  const safeLastMs =
    Number.isFinite(Number(lastActivityMs)) && Number(lastActivityMs) > 0
      ? Number(lastActivityMs)
      : 0;
  const safeTtlMs =
    Number.isFinite(Number(cacheTtlMs)) && Number(cacheTtlMs) > 0
      ? Number(cacheTtlMs)
      : 5 * 60 * 1000;
  const elapsedMs = safeLastMs > 0 ? Math.max(0, nowMs - safeLastMs) : Infinity;
  const cache_warm = {
    ttl_ms: safeTtlMs,
    last_activity_at: safeLastMs > 0 ? new Date(safeLastMs).toISOString() : "",
    remaining_ms: safeLastMs > 0 ? Math.max(0, safeTtlMs - elapsedMs) : 0,
    is_warm: safeLastMs > 0 ? elapsedMs < safeTtlMs : false,
  };

  return {
    latest_turn,
    session_totals,
    cache_trend,
    cache_warm,
  };
}

function parseProtoTimestampMs(tsMsg) {
  if (!tsMsg) return 0;
  const sec = tsMsg.int(1, true);
  const nanos = tsMsg.int(2, true);
  if (!Number.isFinite(sec) || sec < 1_500_000_000 || sec > 4_100_000_000) {
    return 0;
  }
  const safeNanos =
    Number.isFinite(nanos) && nanos >= 0 && nanos < 1_000_000_000 ? nanos : 0;
  return Math.round(sec * 1000 + safeNanos / 1e6);
}

function extractQuotaFromCatalogEntry(catalogEntry, slug, model) {
  const qi = catalogEntry?.quotaInfo;
  if (!qi || !Number.isFinite(Number(qi.remainingFraction))) {
    return null;
  }
  const remaining_fraction = Number(qi.remainingFraction);
  return {
    remaining_fraction,
    remaining_pct: round1(remaining_fraction * 100),
    reset_time: String(qi.resetTime || ""),
    model_id: slug || "",
    display_name: model || "",
  };
}

function loadFromSqlite(DatabaseSync, dbPath, conversationId = "") {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx"
      )
      .all();
    let latestStepMs = 0;
    const steps = rows.map((r, pos) => {
      const step = new Step(
        pos,
        r.step_payload || null,
        r.step_type || 0,
        r.status || 0,
        r.metadata || null
      );
      step.dbIdx = Number.isFinite(Number(r.idx)) ? Number(r.idx) : pos;
      const tsMs = parseProtoTimestampMs(step.md ? step.md.msg(1) : null);
      if (tsMs > latestStepMs) latestStepMs = tsMs;
      return step;
    });

    let genRows = [];
    let latestGen = null;
    try {
      const allGenRows = db
        .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")
        .all();
      genRows = allGenRows.map((r, pos) => ({
        idx: Number.isFinite(Number(r.idx)) ? Number(r.idx) : pos,
        data: r.data || null,
      }));
      const lastRow = genRows.length > 0 ? genRows[genRows.length - 1] : null;
      latestGen = lastRow && lastRow.data ? new Msg(lastRow.data) : null;
    } catch {
      const genRow = db
        .prepare("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
        .get();
      if (genRow && genRow.data) {
        genRows = [{ idx: 0, data: genRow.data }];
        latestGen = new Msg(genRow.data);
      }
    }

    let lastActivityMs = latestStepMs;
    if (!lastActivityMs) {
      try {
        lastActivityMs = Math.round(fs.statSync(dbPath).mtimeMs || 0);
      } catch {
        lastActivityMs = 0;
      }
    }

    const meta = readTrajectoryMetaFromDb(db, conversationId);
    return [steps, latestGen, meta, genRows, lastActivityMs];
  } finally {
    db.close();
  }
}

function loadFromTranscriptFallback(transcriptPath, catalog, limitOverride) {
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);

  const entries = [];
  let lastModelId = "";
  let lastCheckpointIdx = -1;
  let lastDonePlannerAfterCk = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const idx = entries.length;
    entries.push(rec);
    if (rec.type === "PLANNER_RESPONSE" && rec.model) {
      lastModelId = String(rec.model).trim();
    }
    if (rec.type === "CHECKPOINT" && (!rec.status || rec.status === "DONE")) {
      lastCheckpointIdx = idx;
      lastDonePlannerAfterCk = false;
    } else if (
      lastCheckpointIdx >= 0 &&
      rec.type === "PLANNER_RESPONSE" &&
      (!rec.status || rec.status === "DONE")
    ) {
      lastDonePlannerAfterCk = true;
    }
  }

  const catalogEntry = (catalog && lastModelId && catalog[lastModelId]) || {};
  const limit =
    limitOverride > 0
      ? limitOverride
      : Number(catalogEntry.maxTokens || 0) || nativeWindowForSlug(lastModelId);

  const st = createEmptyStats(limit);
  const hasNewerCheckpoint = lastCheckpointIdx >= 0 && !lastDonePlannerAfterCk;
  st.compacted = hasNewerCheckpoint;

  const checkpoints = [];
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    const typeName = String(rec.type || "GENERIC");
    const stepType = Object.hasOwn(STEP_TYPES, typeName) ? STEP_TYPES[typeName] : GENERIC_TYPE;
    const cat = stepCategory(stepType);

    let byteCount = 0;
    if (typeof rec.content === "string") {
      byteCount += Buffer.byteLength(rec.content, "utf8");
    }
    if (typeof rec.thinking === "string") {
      byteCount += Buffer.byteLength(rec.thinking, "utf8");
    }
    if (rec.tool_calls !== undefined) {
      byteCount += Buffer.byteLength(JSON.stringify(rec.tool_calls), "utf8");
    }
    if (rec.error !== undefined) {
      byteCount += Buffer.byteLength(JSON.stringify(rec.error), "utf8");
    }

    let tok = byteCount === 0 ? 0 : Math.max(1, goDiv4(byteCount));
    if (cat === CAT_AGENT && Number(rec.output_tokens) > 0) {
      tok = Math.floor(Number(rec.output_tokens));
    }

    const counted = hasNewerCheckpoint && lastCheckpointIdx > i ? 0 : tok;
    if (cat === CAT_USER) st.user += counted;
    else if (cat === CAT_AGENT) st.agent += counted;
    else if (cat === CAT_TOOL) st.tool += counted;
    else if (cat === CAT_CHECKPOINT) {
      st.checkpoint += tok;
      const ckIndex = checkpoints.length;
      checkpoints.push({
        index: ckIndex,
        start: 0,
        end: Number.isFinite(Number(rec.step_index)) ? Number(rec.step_index) : i,
        intent: typeof rec.content === "string" ? rec.content : "",
      });
      if (hasNewerCheckpoint && i === lastCheckpointIdx) {
        st.agent += tok;
        st.active_checkpoint = ckIndex;
      }
    } else {
      st.system_messages += counted;
    }
  }

  if (!hasNewerCheckpoint && checkpoints.length > 0) {
    st.active_checkpoint = checkpoints[checkpoints.length - 1].index;
  }

  st.total = sumTotalTokens(st);
  st.checkpoints = checkpoints;

  const displayModel =
    catalogEntry.displayName ||
    (lastModelId ? modelLabel(lastModelId) : "Unknown Model");

  const quota = extractQuotaFromCatalogEntry(catalogEntry, lastModelId, displayModel);

  return {
    st,
    slug: lastModelId,
    model: displayModel,
    budget: 0,
    limit,
    quota,
  };
}

function buildReportObject({
  convId,
  model,
  slug,
  budget,
  limit,
  st,
  systemFiles,
  width,
  color,
  appDir,
  isSubagent = false,
  parentConversationId = "",
  estimated,
  source,
  telemetry = null,
  quota = null,
}) {
  return {
    conversation_id: convId,
    model,
    heading: statsHeading(st),
    grid_segments: gridSegments(st),
    checkpoint_view: checkpointView(st),
    text: render(st, model, systemFiles, width, color, telemetry, quota),
    model_id: slug,
    request_budget_tokens: budget,
    used_tokens: st.total,
    limit_tokens: limit,
    used_pct: round1(Math.min(100.0, pct(st.total, limit))),
    free_tokens: st.total < limit ? limit - st.total : 0,
    has_breakdown: st.has_breakdown,
    compacted: st.compacted,
    checkpoint_buffer: st.checkpoint,
    categories: CATEGORIES.filter(([, , key, always]) => always || st[key]).map(
      ([icon, name, key]) => ({
        icon,
        name,
        key,
        tokens: st[key],
        pct: round1(pct(st[key], limit)),
      })
    ),
    active_checkpoint: st.active_checkpoint,
    checkpoints: st.checkpoints,
    knowledge_files: st.knowledge_files.map(([p, t]) => ({ path: p, tokens: t })),
    artifact_files: st.artifact_files.map(([p, t]) => ({ path: p, tokens: t })),
    skill_files: st.skill_files.map(([p, t]) => ({ path: p, tokens: t })),
    system_files: systemFiles.map(([p]) => ({ path: p })),
    app_dir: appDir,
    is_subagent: Boolean(isSubagent),
    parent_conversation_id: parentConversationId || "",
    estimated,
    source,
    telemetry: telemetry || null,
    quota: quota || null,
  };
}

export async function generateContextReport(opts = {}) {
  const preferredAppDir = String(opts.appDir || opts.app_dir || "").trim();
  const workspace = opts.workspace || null;
  const width = Number(opts.width) > 0 ? Number(opts.width) : 100;
  const color = Boolean(opts.color);
  const limitOverride = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : 0;

  let catalog = null;
  const catalogPath =
    opts.modelCatalog || opts.modelCatalogPath || findExistingModelCatalogPath();
  if (catalogPath && existsFile(catalogPath)) {
    try {
      catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    } catch {
      catalog = null;
    }
  }

  let dbPath = opts.db || opts.dbPath ? path.resolve(opts.db || opts.dbPath) : "";
  let convId = String(opts.conversationId || opts.conversation_id || "").trim();
  let appDir = preferredAppDir || "";

  if (dbPath) {
    if (!convId) {
      convId = path.basename(dbPath, ".db");
    }
    if (!appDir) {
      appDir = inferAppDirFromPath(dbPath) || getAppDirs("")[0] || "antigravity";
    }
    if (!existsFile(dbPath)) {
      const tr = findTranscriptPaths(convId, appDir);
      const chosenTranscript = tr.exists
        ? tr.transcriptPath
        : tr.fullExists
          ? tr.fullTranscriptPath
          : "";
      if (!chosenTranscript) {
        return { error: "no-database", conversation_id: convId };
      }
      const fb = loadFromTranscriptFallback(chosenTranscript, catalog, limitOverride);
      const systemFiles = detectSystemFiles(getGeminiDir(), workspace, tr.appDir);
      return buildReportObject({
        convId,
        model: fb.model,
        slug: fb.slug,
        budget: fb.budget,
        limit: fb.limit,
        st: fb.st,
        systemFiles,
        width,
        color,
        appDir: tr.appDir,
        estimated: true,
        source: "transcript_fallback",
        telemetry: null,
        quota: fb.quota || null,
      });
    }
  } else {
    if (!appDir) {
      appDir = getAppDirs("")[0] || "antigravity";
    }
    if (!convId) {
      convId = findLatestConversationId(preferredAppDir);
      if (!convId) {
        return { error: "no-conversation" };
      }
    }
    const foundDb = findConversationDb(convId, preferredAppDir);
    if (foundDb) {
      dbPath = foundDb.dbPath;
      appDir = foundDb.appDir;
    }
  }

  const tr = findTranscriptPaths(convId, preferredAppDir || appDir);
  const chosenTranscript = tr.exists
    ? tr.transcriptPath
    : tr.fullExists
      ? tr.fullTranscriptPath
      : "";

  if (!dbPath) {
    if (chosenTranscript) {
      const fb = loadFromTranscriptFallback(chosenTranscript, catalog, limitOverride);
      const systemFiles = detectSystemFiles(getGeminiDir(), workspace, tr.appDir);
      return buildReportObject({
        convId,
        model: fb.model,
        slug: fb.slug,
        budget: fb.budget,
        limit: fb.limit,
        st: fb.st,
        systemFiles,
        width,
        color,
        appDir: tr.appDir,
        estimated: true,
        source: "transcript_fallback",
        telemetry: null,
        quota: fb.quota || null,
      });
    }
    return UUID_RE.test(convId)
      ? { error: "no-database", conversation_id: convId }
      : { error: "no-conversation", conversation_id: convId };
  }

  const sqlite = await loadSqliteModule();
  if (sqlite && typeof sqlite.DatabaseSync === "function") {
    try {
      const [steps, gen, meta, genRows, lastActivityMs] = loadFromSqlite(
        sqlite.DatabaseSync,
        dbPath,
        convId
      );
      const slug = modelId(gen);
      const catalogEntry = (catalog && slug && catalog[slug]) || {};
      const limit =
        limitOverride > 0
          ? limitOverride
          : Number(catalogEntry.maxTokens || 0) || contextLimit(gen);
      const st = collectStats(steps, gen, limit);
      const model = catalogEntry.displayName || modelName(gen);
      const systemFiles = detectSystemFiles(getGeminiDir(), workspace, appDir);
      const telemetry = collectTelemetryFromGenRows(genRows, {
        slug,
        lastActivityMs,
      });
      const quota = extractQuotaFromCatalogEntry(catalogEntry, slug, model);

      return buildReportObject({
        convId,
        model,
        slug,
        budget: requestBudget(gen),
        limit,
        st,
        systemFiles,
        width,
        color,
        appDir,
        isSubagent: Boolean(meta?.isSubagent),
        parentConversationId: meta?.parentConversationId || "",
        estimated: false,
        source: "sqlite",
        telemetry,
        quota,
      });
    } catch (err) {
      if (chosenTranscript) {
        const fb = loadFromTranscriptFallback(chosenTranscript, catalog, limitOverride);
        const systemFiles = detectSystemFiles(getGeminiDir(), workspace, tr.appDir);
        return buildReportObject({
          convId,
          model: fb.model,
          slug: fb.slug,
          budget: fb.budget,
          limit: fb.limit,
          st: fb.st,
          systemFiles,
          width,
          color,
          appDir: tr.appDir,
          estimated: true,
          source: "transcript_fallback",
          telemetry: null,
          quota: fb.quota || null,
        });
      }
      return {
        error: "sqlite-error",
        conversation_id: convId,
        detail: err?.message || String(err),
      };
    }
  }

  if (chosenTranscript) {
    const fb = loadFromTranscriptFallback(chosenTranscript, catalog, limitOverride);
    const systemFiles = detectSystemFiles(getGeminiDir(), workspace, tr.appDir);
    return buildReportObject({
      convId,
      model: fb.model,
      slug: fb.slug,
      budget: fb.budget,
      limit: fb.limit,
      st: fb.st,
      systemFiles,
      width,
      color,
      appDir: tr.appDir,
      estimated: true,
      source: "transcript_fallback",
      telemetry: null,
      quota: fb.quota || null,
    });
  }

  return { error: "sqlite-unavailable", conversation_id: convId };
}

// --- CLI entrypoint ----------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    conversationId: "",
    db: "",
    workspace: "",
    limit: 0,
    appDir: "",
    width: 100,
    color: false,
    json: false,
    modelCatalog: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--conversation-id" && i + 1 < argv.length) {
      opts.conversationId = argv[++i];
    } else if (arg === "--db" && i + 1 < argv.length) {
      opts.db = argv[++i];
    } else if (arg === "--workspace" && i + 1 < argv.length) {
      opts.workspace = argv[++i];
    } else if (arg === "--limit" && i + 1 < argv.length) {
      opts.limit = Number(argv[++i]) || 0;
    } else if (arg === "--app-dir" && i + 1 < argv.length) {
      opts.appDir = argv[++i];
    } else if (arg === "--width" && i + 1 < argv.length) {
      opts.width = Number(argv[++i]) || 100;
    } else if (arg === "--color") {
      opts.color = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--model-catalog" && i + 1 < argv.length) {
      opts.modelCatalog = argv[++i];
    }
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = await generateContextReport(opts);
  if (report.error) {
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stderr.write(`Error (${report.error}): ${report.detail || report.conversation_id || ""}\n`);
    }
    process.exitCode = 1;
    return;
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(report.text + "\n");
  }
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
  runCli().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
