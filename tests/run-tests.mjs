#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  PLUGIN_ROOT,
  findConversationDb,
  findTranscriptPaths,
} from "../lib/paths.mjs";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  readConfig,
  writeConfig,
  resolveThreshold,
} from "../lib/config.mjs";
import {
  BUILTIN_PRESETS,
  getActivePromptInfo,
  savePromptTemplate,
  selectPromptTemplate,
  bindConversationTemplate,
  deletePromptTemplate,
  saveCustomPrompt,
  resetCustomPrompt,
} from "../lib/prompt-loader.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import {
  searchTranscript,
  sliceTranscript,
  listHandoffChain,
  searchHandoffChain,
} from "../mcp/history-server.mjs";
import { recordHandoffLink, listAllChains } from "../lib/chains.mjs";
import {
  evaluateHandoffTrigger,
  evaluateHookDecision,
  buildHookOutput,
  buildSystemMessage,
} from "../hooks/check-threshold.js";
import { inspectToolCall } from "../hooks/guard-transcript.js";
import { computeNextTitle, buildHandoffPrompt } from "../scripts/handoff.mjs";
import { installPlugin } from "../scripts/install.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSubprocess(scriptPath, { args = [], stdin = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

async function testConfigAndThresholds() {
  assert.equal(DEFAULT_CONFIG.mode, "continue");
  assert.equal(DEFAULT_CONFIG.thresholdMode, "budget_ratio");
  assert.equal(DEFAULT_CONFIG.budgetRatio, 0.75);

  const tmpDir = makeTempDir("ah-cfg-");
  try {
    const cfgPath = path.join(tmpDir, "config.json");
    const saved = writeConfig(
      { mode: "remind_only", budgetRatio: 0.65, modelOverrides: { "claude-opus": 320000 } },
      cfgPath
    );
    assert.equal(saved.mode, "remind_only");
    assert.equal(saved.budgetRatio, 0.65);
    const loaded = readConfig(cfgPath);
    assert.deepEqual(loaded, saved);

    // Invalid mode falls back safely
    const norm = normalizeConfig({ mode: "replace_delete", budgetRatio: 5 });
    assert.equal(norm.mode, "continue");
    assert.equal(norm.budgetRatio, 0.75);

    const sampleReport = {
      model_id: "claude-opus-5-5-medium",
      model: "Claude Opus 5.5 (Medium)",
      request_budget_tokens: 840000,
      limit_tokens: 1000000,
    };

    assert.equal(resolveThreshold(sampleReport, DEFAULT_CONFIG, "").threshold, 630000);
    assert.equal(
      resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, thresholdMode: "limit_ratio", budgetRatio: 0.5 }, "").threshold,
      500000
    );
    assert.equal(
      resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, thresholdMode: "fixed", fixedThresholdTokens: 250000 }, "").threshold,
      250000
    );
    assert.equal(
      resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, modelOverrides: { "claude-opus": 320000 } }, "").threshold,
      320000
    );
    assert.equal(
      resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, modelOverrides: { "claude-opus": 320000 } }, "150000").threshold,
      150000
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testPromptLoader() {
  const fakeGemini = makeTempDir("ah-prompt-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const customPath = path.join(ROOT, "prompts", "custom.md");
  const hadCustomBefore = fs.existsSync(customPath);
  const backup = hadCustomBefore ? fs.readFileSync(customPath, "utf8") : "";

  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    if (hadCustomBefore) fs.unlinkSync(customPath);

    // 1) 4 built-in presets & new structured sections
    assert.equal(BUILTIN_PRESETS.length, 4);
    const defInfo = getActivePromptInfo();
    assert.equal(defInfo.id, "default");
    assert.equal(defInfo.isCustom, false);
    assert.equal(defInfo.templates.length, 4);
    assert.ok(defInfo.content.includes("最后一次用户输入（完整转载）"));
    assert.ok(defInfo.content.includes("规划大纲"));
    assert.ok(defInfo.content.includes("参考文献"));

    // 2) Legacy save/reset compatibility
    const customInfo = saveCustomPrompt("# 自定义总结\n- 项目状态");
    assert.equal(customInfo.isCustom, true);
    assert.ok(customInfo.content.includes("自定义总结"));

    const resetInfo = resetCustomPrompt();
    assert.equal(resetInfo.isCustom, false);
    assert.equal(resetInfo.id, "default");

    // 3) Multiple user templates + explicit selection + chain inheritance
    const savedResearch = savePromptTemplate({
      name: "我的论文版",
      description: "专门用于论文调研",
      content: "# 论文交接\n- 完整转载最后输入",
    });
    assert.ok(savedResearch.savedId);
    assert.equal(savedResearch.templates.length, 5);

    const rootConv = "11111111-1111-1111-1111-111111111111";
    const childConv = "22222222-2222-2222-2222-222222222222";
    const grandChildConv = "33333333-3333-3333-3333-333333333333";

    selectPromptTemplate({
      scope: "conversation",
      conversationId: rootConv,
      templateId: "research-writing",
    });
    recordHandoffLink({
      oldId: rootConv,
      newId: childConv,
      origTitle: "论文调研",
      newTitle: "论文调研 (续1)",
      templateId: "research-writing",
      templateName: "调研与文档写作版",
    });
    recordHandoffLink({
      oldId: childConv,
      newId: grandChildConv,
      origTitle: "论文调研 (续1)",
      newTitle: "论文调研 (续2)",
    });

    // Even if global default is changed to coding-strict, grandChildConv still inherits rootConv's research-writing!
    selectPromptTemplate({ scope: "global", templateId: "coding-strict" });
    assert.equal(getActivePromptInfo().id, "coding-strict");

    const inheritedInfo = getActivePromptInfo({ conversationId: grandChildConv });
    assert.equal(inheritedInfo.id, "research-writing");
    assert.equal(inheritedInfo.scope, "chain");
    assert.equal(inheritedInfo.inheritedFrom, rootConv);

    // Explicit query by Chinese name overrides conversation setting
    const explicitInfo = getActivePromptInfo({
      conversationId: grandChildConv,
      templateQuery: "我的论文版",
    });
    assert.equal(explicitInfo.id, savedResearch.savedId);
    assert.equal(explicitInfo.scope, "explicit");

    // Delete custom template cleanly
    bindConversationTemplate(childConv, savedResearch.savedId);
    const afterDelete = deletePromptTemplate(savedResearch.savedId, {
      conversationId: childConv,
    });
    assert.equal(afterDelete.templates.length, 4);
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (hadCustomBefore) {
      fs.writeFileSync(customPath, backup, "utf8");
    } else if (fs.existsSync(customPath)) {
      fs.unlinkSync(customPath);
    }
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }
}

async function testContextReportAndFallback() {
  // 1) Synthetic transcript-only fallback test
  const fakeGemini = makeTempDir("ah-gemini-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    const convId = "11111111-2222-3333-4444-555555555555";
    const logsDir = path.join(fakeGemini, "antigravity", "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Hello world ".repeat(40) }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", model: "gemini-4-hydrogen-xhigh", input_tokens: 12000, output_tokens: 400, content: "Reply ".repeat(50) }),
        JSON.stringify({ step_index: 2, type: "CHECKPOINT", source: "SYSTEM", content: "Checkpoint summary" }),
      ].join("\n") + "\n",
      "utf8"
    );

    const fbReport = await generateContextReport({ conversationId: convId });
    assert.equal(fbReport.error, undefined);
    assert.equal(fbReport.estimated, true);
    assert.equal(fbReport.source, "transcript_fallback");
    assert.equal(fbReport.compacted, true);
    assert.ok(fbReport.used_tokens > 0);
    assert.ok(Array.isArray(fbReport.categories) && fbReport.categories.length >= 3);

    const missingReport = await generateContextReport({ conversationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    assert.equal(missingReport.error, "no-database");
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }

  // 2) Synthetic SQLite DB tail-step real-time accounting test
  const pbVarint = (n) => {
    let v = BigInt(n);
    const out = [];
    while (true) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) out.push(b | 0x80);
      else {
        out.push(b);
        return Buffer.from(out);
      }
    }
  };
  const pbBytes = (fn, buf) => Buffer.concat([pbVarint((fn << 3) | 2), pbVarint(buf.length), buf]);
  const pbStr = (fn, s) => pbBytes(fn, Buffer.from(s, "utf8"));
  const pbInt = (fn, v) => Buffer.concat([pbVarint((fn << 3) | 0), pbVarint(v)]);

  const tailDir = makeTempDir("ah-sql-");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const dbFile = path.join(tailDir, "tail-test.db");
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)");
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");

    const chatItem0 = Buffer.concat([pbStr(1, "0: USER_INPUT"), pbInt(3, 100)]);
    const grp7 = Buffer.concat([pbInt(2, 7), pbInt(4, 100), pbBytes(5, chatItem0)]);
    const genBlob = pbBytes(1, pbBytes(9, pbBytes(10, pbBytes(3, pbBytes(1, grp7)))));
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, genBlob);

    db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      0, 14, 3, Buffer.alloc(0), Buffer.alloc(0)
    );
    const md1 = pbBytes(9, pbInt(3, 500));
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      1, 15, 3, md1, Buffer.alloc(0)
    );
    const md2 = pbBytes(4, pbStr(3, "a".repeat(400)));
    const pay2 = pbBytes(140, pbBytes(2, pbStr(1, "b".repeat(4000))));
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      2, 132, 3, md2, pay2
    );
    db.close();

    const tailRep = await generateContextReport({ db: dbFile });
    assert.equal(tailRep.error, undefined);
    assert.equal(tailRep.source, "sqlite");
    assert.equal(tailRep.used_tokens, 1700);
  } finally {
    fs.rmSync(tailDir, { recursive: true, force: true });
  }

  // 3) Live SQLite DB parity test (if existing conversation DB exists on machine)
  const sampleId = "5a61eb08-edac-423d-8f2d-9a236ba12a70";
  if (findConversationDb(sampleId)) {
    const live = await generateContextReport({ conversationId: sampleId });
    assert.equal(live.error, undefined);
    assert.equal(live.source, "sqlite");
    assert.equal(live.estimated, false);
    assert.ok(live.used_tokens > 50000);
    assert.ok(live.request_budget_tokens > 0);
    assert.equal(live.grid_segments.length, 5);
  }
}

async function testMcpSearchSliceAndChain() {
  const fakeGemini = makeTempDir("ah-mcp-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    const oldId = "11111111-1111-1111-1111-111111111111";
    const newId = "22222222-2222-2222-2222-222222222222";
    const oldLogs = path.join(fakeGemini, "antigravity", "brain", oldId, ".system_generated", "logs");
    const newLogs = path.join(fakeGemini, "antigravity", "brain", newId, ".system_generated", "logs");
    fs.mkdirSync(oldLogs, { recursive: true });
    fs.mkdirSync(newLogs, { recursive: true });

    const lines = [];
    for (let i = 0; i < 10; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: i % 3 === 2 ? "GENERIC" : i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
          source: i % 2 === 0 ? "USER_EXPLICIT" : "MODEL",
          created_at: `2026-11-25T10:00:0${i}Z`,
          content: i === 6 ? "Secret architectural decision: MAGIC_TOKEN_ALPHA is enabled." : `Normal turn ${i} ` + "x".repeat(300),
          tool_outputs: i === 2 ? "HUGE_TOOL_DUMP ".repeat(100) : undefined,
        })
      );
    }
    fs.writeFileSync(path.join(oldLogs, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(newLogs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `延续自 conversation://${oldId}`,
      }) + "\n",
      "utf8"
    );

    const searchRes = await searchTranscript({ conversationId: oldId, query: "MAGIC_TOKEN_ALPHA" });
    assert.equal(searchRes.totalMatches, 1);
    assert.equal(searchRes.matches[0].line, 7);
    assert.ok(searchRes.matches[0].excerpt.includes("MAGIC_TOKEN_ALPHA"));

    const sliceRes = await sliceTranscript({
      conversationId: oldId,
      startLine: 1,
      endLine: 10,
      maxChars: 900,
      includeTools: false,
    });
    assert.ok(sliceRes.text.length <= 900);
    assert.equal(sliceRes.hasMore, true);
    assert.ok(sliceRes.skippedToolLines >= 1);

    const gen3Id = "33333333-3333-3333-3333-333333333333";
    const gen3Logs = path.join(fakeGemini, "antigravity", "brain", gen3Id, ".system_generated", "logs");
    fs.mkdirSync(gen3Logs, { recursive: true });
    fs.writeFileSync(
      path.join(gen3Logs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `续接自 conversation://${newId}`,
      }) + "\n",
      "utf8"
    );

    // Persist 3-generation chain in chains.json
    recordHandoffLink({
      oldId,
      newId,
      origTitle: "核心任务",
      newTitle: "核心任务 (续1)",
      modelId: "claude-opus-5-5-medium",
      model: "Claude Opus 5.5 (Medium)",
    });
    recordHandoffLink({
      oldId: newId,
      newId: gen3Id,
      origTitle: "核心任务 (续1)",
      newTitle: "核心任务 (续2)",
      modelId: "claude-opus-5-5-medium",
      model: "Claude Opus 5.5 (Medium)",
    });

    const allChains = listAllChains();
    assert.equal(allChains.totalChains, 1);
    assert.equal(allChains.totalNodes, 3);

    const chainRes = await listHandoffChain({ conversationId: gen3Id });
    assert.equal(chainRes.chainLength, 3);
    assert.equal(chainRes.chain[0].conversationId, oldId);
    assert.equal(chainRes.chain[1].conversationId, newId);
    assert.equal(chainRes.chain[2].conversationId, gen3Id);
    assert.equal(chainRes.chain[0].url, `conversation://${oldId}`);

    // Cross-generation search starting from gen3 finds gen0 MAGIC_TOKEN_ALPHA
    const crossSearch = await searchHandoffChain({
      conversationId: gen3Id,
      query: "MAGIC_TOKEN_ALPHA",
    });
    assert.equal(crossSearch.totalReturned, 1);
    assert.equal(crossSearch.matches[0].conversationId, oldId);
    assert.equal(crossSearch.matches[0].generation, 0);

    // Stdio JSON-RPC round-trip
    const rpcInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "handoff_search",
          arguments: { conversationId: oldId, query: "MAGIC_TOKEN_ALPHA" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "handoff_search_chain",
          arguments: { conversationId: gen3Id, query: "MAGIC_TOKEN_ALPHA" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "handoff_list_chain",
          arguments: {},
        },
      }),
    ].join("\n") + "\n";

    const mcpRun = await runSubprocess(path.join(ROOT, "mcp", "history-server.mjs"), {
      stdin: rpcInput,
      env: { ANTIGRAVITY_GEMINI_DIR: fakeGemini },
    });
    assert.equal(mcpRun.code, 0);
    assert.equal(mcpRun.stderr.trim(), "");
    const rpcLines = mcpRun.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(rpcLines.length, 5);
    assert.equal(typeof rpcLines[0].result.instructions, "string");
    assert.ok(rpcLines[0].result.instructions.includes("handoff_search_chain"));
    assert.ok(rpcLines[0].result.instructions.includes("handoff_slice"));
    assert.equal(rpcLines[1].result.tools.length, 4);
    const callPayload = JSON.parse(rpcLines[2].result.content[0].text);
    assert.equal(callPayload.totalMatches, 1);
    const chainSearchPayload = JSON.parse(rpcLines[3].result.content[0].text);
    assert.equal(chainSearchPayload.matches[0].conversationId, oldId);
    const listAllPayload = JSON.parse(rpcLines[4].result.content[0].text);
    assert.equal(listAllPayload.totalChains, 1);
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }
}

async function testHooksAndHandoffScripts() {
  // 1) Guard PreToolUse hook
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
      },
    }).decision,
    "deny"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: {
          Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript_full.jsonl",
          StartLine: 1,
          EndLine: 100,
        },
      },
    }).decision,
    "deny"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: {
          Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript_full.jsonl",
          StartLine: 42,
          EndLine: 45,
        },
      },
    }).decision,
    "allow"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "run_command",
        args: { CommandLine: "Get-Content C:\\temp\\transcript.jsonl" },
      },
    }).decision,
    "deny"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "run_command",
        args: { CommandLine: "git status" },
      },
    }).decision,
    "allow"
  );

  // Subprocess PreToolUse guard test
  const guardRes = await runSubprocess(path.join(ROOT, "hooks", "guard-transcript.js"), {
    stdin: JSON.stringify({
      toolCall: {
        name: "view_file",
        args: { Path: "/home/u/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
      },
    }),
  });
  assert.equal(guardRes.code, 0);
  assert.equal(JSON.parse(guardRes.stdout).decision, "deny");

  // 2) Threshold hook evaluation
  const fakeReport = {
    model: "Claude Opus 5.5 (Medium)",
    model_id: "claude-opus-5-5-medium",
    request_budget_tokens: 840000,
    limit_tokens: 1000000,
    used_tokens: 120000,
    compacted: true,
    app_dir: "antigravity",
  };
  const evCompacted = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    config: DEFAULT_CONFIG,
    state: {},
    envThresholdRaw: "",
  });
  assert.equal(evCompacted.shouldTrigger, true);
  assert.equal(evCompacted.triggerReason, "compacted");

  const remindMsg = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: { ...DEFAULT_CONFIG, mode: "remind_only" },
    triggerReason: "compacted",
    promptInfo: getActivePromptInfo(),
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(remindMsg.includes("[AUTO_HANDOFF_REMINDER]"));
  assert.ok(remindMsg.includes("handoff_search"));

  // Stop hook evaluation & loop guards
  const stopReport = {
    ...fakeReport,
    used_tokens: 700000,
    compacted: false,
  };
  const stopShouldRun = evaluateHookDecision({
    payload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false },
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: stopReport,
    config: DEFAULT_CONFIG,
    state: {},
    envThresholdRaw: "",
  });
  assert.equal(stopShouldRun.shouldTrigger, true);
  assert.equal(stopShouldRun.isStop, true);
  const stopOut = buildHookOutput({ isStop: true, systemMessage: "pause and handoff" });
  assert.deepEqual(stopOut, { decision: "continue", reason: "pause and handoff" });

  assert.equal(
    evaluateHookDecision({
      payload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: true },
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: stopReport,
      config: DEFAULT_CONFIG,
      state: {},
      envThresholdRaw: "",
    }).shouldTrigger,
    false
  );
  assert.equal(
    evaluateHookDecision({
      payload: { hookEventName: "Stop", terminationReason: "USER_CANCELED", continuationActive: false },
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: stopReport,
      config: DEFAULT_CONFIG,
      state: {},
      envThresholdRaw: "",
    }).shouldTrigger,
    false
  );
  assert.equal(
    evaluateHookDecision({
      payload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: stopReport,
      config: DEFAULT_CONFIG,
      state: { "11111111-1111-1111-1111-111111111111": { handoffAt: "2026-11-26T00:00:00Z" } },
      envThresholdRaw: "",
    }).shouldTrigger,
    false
  );
  assert.equal(
    evaluateHookDecision({
      payload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: stopReport,
      config: { ...DEFAULT_CONFIG, mode: "remind_only" },
      state: {},
      envThresholdRaw: "",
    }).shouldTrigger,
    false
  );

  // Dry-run threshold hook subprocess on live conversation if present
  const sampleId = "5a61eb08-edac-423d-8f2d-9a236ba12a70";
  if (findConversationDb(sampleId)) {
    const preRes = await runSubprocess(path.join(ROOT, "hooks", "check-threshold.js"), {
      stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: sampleId }),
      env: { AUTO_HANDOFF_DRY_RUN: "1", AUTO_HANDOFF_THRESHOLD: "1000" },
    });
    assert.equal(preRes.code, 0);
    assert.equal(preRes.stderr.trim(), "");
    const parsed = JSON.parse(preRes.stdout);
    assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
    assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes("[AUTO_HANDOFF_TRIGGERED]"));
    assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes("立即暂停"));

    const stopRes = await runSubprocess(path.join(ROOT, "hooks", "check-threshold.js"), {
      stdin: JSON.stringify({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        conversationId: sampleId,
      }),
      env: { AUTO_HANDOFF_DRY_RUN: "1", AUTO_HANDOFF_THRESHOLD: "1000" },
    });
    assert.equal(stopRes.code, 0);
    assert.equal(stopRes.stderr.trim(), "");
    const stopParsed = JSON.parse(stopRes.stdout);
    assert.equal(stopParsed.decision, "continue");
    assert.ok(stopParsed.reason.includes("[AUTO_HANDOFF_TRIGGERED]"));
  }

  // 3) handoff.mjs dry-run & title/prompt builders
  assert.equal(computeNextTitle("项目A"), "项目A (续1)");
  assert.equal(computeNextTitle("项目A (续2)"), "项目A (续3)");
  const promptPreview = buildHandoffPrompt({
    origTitle: "Demo",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/summary.md",
    summaryContent: "# Summary",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: false,
    compacted: false,
  });
  assert.ok(promptPreview.includes("handoff_search"));
  assert.ok(promptPreview.includes("handoff_search_chain"));
  assert.ok(promptPreview.includes("handoff_list_chain"));
  assert.ok(promptPreview.includes("请勿凭记忆猜测"));
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "handoff.mjs"), "--dry-run"], {
    stdio: "pipe",
  });
  const resolveRes = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
    args: ["--resolve-prompt", "--template", "调研"],
  });
  assert.equal(resolveRes.code, 0);
  const resolvedPrompt = JSON.parse(resolveRes.stdout);
  assert.equal(resolvedPrompt.id, "research-writing");
  assert.equal(resolvedPrompt.scope, "explicit");

  // 4) install.mjs copy + preserve config + presets + uninstall in temp target
  const tmpTarget = path.join(makeTempDir("ah-inst-"), "auto-handoff");
  try {
    const res1 = installPlugin({ targetDir: tmpTarget });
    assert.equal(res1.action, "copy");
    assert.ok(fs.existsSync(path.join(tmpTarget, "plugin.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "config.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "coding-strict.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "research-writing.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "creative-rp.md")));
    fs.writeFileSync(path.join(tmpTarget, "config.json"), JSON.stringify({ mode: "remind_only" }), "utf8");
    installPlugin({ targetDir: tmpTarget, force: false });
    const preserved = JSON.parse(fs.readFileSync(path.join(tmpTarget, "config.json"), "utf8"));
    assert.equal(preserved.mode, "remind_only");
    const un = installPlugin({ targetDir: tmpTarget, uninstall: true });
    assert.equal(un.existed, true);
    assert.equal(fs.existsSync(tmpTarget), false);
  } finally {
    fs.rmSync(path.dirname(tmpTarget), { recursive: true, force: true });
  }
}

async function testStaticHygieneAndSyntax() {
  const jsonFiles = [
    "package.json",
    "plugin.json",
    "hooks.json",
    "mcp_config.json",
    "config.json",
    "sidecars/handoff/sidecar.json",
    "sidecars/handoff/package.json",
  ];
  for (const rel of jsonFiles) {
    JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  }

  const jsFiles = [
    "lib/paths.mjs",
    "lib/chains.mjs",
    "lib/config.mjs",
    "lib/prompt-loader.mjs",
    "lib/context-report.mjs",
    "mcp/history-server.mjs",
    "hooks/check-threshold.js",
    "hooks/guard-transcript.js",
    "scripts/handoff.mjs",
    "scripts/install.mjs",
    "sidecars/handoff/main.mjs",
    "tests/run-tests.mjs",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }

  const html = fs.readFileSync(path.join(ROOT, "sidecars", "handoff", "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 1);
  for (const m of scripts) {
    new vm.Script(m[1], { filename: "sidecars/handoff/index.html" });
  }

  // Ensure no machine-specific paths leaked into repo files
  const forbidden = [/C:\\\\?Users\\\\?/i, /C:\/Users\//i, /E:\\\\?AGENT/i, /E:\/AGENT/i];
  const scanDirs = ["lib", "hooks", "mcp", "scripts", "sidecars", "prompts", "rules", "skills", "assets"];
  for (const dir of scanDirs) {
    const stack = [path.join(ROOT, dir)];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const text = fs.readFileSync(full, "utf8");
          for (const re of forbidden) {
            assert.equal(re.test(text), false, `Forbidden hardcoded path ${re} found in ${full}`);
          }
        }
      }
    }
  }
}

async function main() {
  const suites = [
    ["config & thresholds", testConfigAndThresholds],
    ["prompt loader", testPromptLoader],
    ["context report & fallback", testContextReportAndFallback],
    ["MCP search, slice & chain", testMcpSearchSliceAndChain],
    ["hooks, handoff & installer", testHooksAndHandoffScripts],
    ["static hygiene & syntax", testStaticHygieneAndSyntax],
  ];

  for (const [name, fn] of suites) {
    await fn();
    console.log(`PASS: ${name}`);
  }
  console.log(JSON.stringify({ ok: true, suitesPassed: suites.length }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
