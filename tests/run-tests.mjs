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
  getDigestPath,
} from "../lib/paths.mjs";
import {
  DEFAULT_CONFIG,
  normalizeLanguage,
  normalizeConfig,
  readConfig,
  writeConfig,
  resolveThreshold,
} from "../lib/config.mjs";
import {
  BUILTIN_PRESETS,
  GLOBAL_OVERRIDE_SENTINEL,
  getActivePromptInfo,
  readPromptRegistry,
  savePromptTemplate,
  selectPromptTemplate,
  bindConversationTemplate,
  deletePromptTemplate,
  saveCustomPrompt,
  resetCustomPrompt,
} from "../lib/prompt-loader.mjs";
import { getBuiltinPresets, getApiErrorMessages } from "../lib/i18n.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import {
  splitSummaryAndDigest,
  extractObjectiveSkeleton,
  buildEpisodeDigestDocument,
} from "../lib/digest.mjs";
import {
  formatCompactSearchText,
  getHandoffTimeline,
  searchIndexedNodes,
} from "../lib/history-index.mjs";
import {
  searchTranscript,
  sliceTranscript,
  listHandoffChain,
  searchHandoffChain,
  timelineHandoff,
  handleJsonRpcMessage,
} from "../mcp/history-server.mjs";
import { recordHandoffLink, listAllChains } from "../lib/chains.mjs";
import {
  evaluateHandoffTrigger,
  evaluateHookDecision,
  buildHookOutput,
  buildSystemMessage,
} from "../hooks/check-threshold.js";
import { inspectToolCall } from "../hooks/guard-transcript.js";
import {
  computeNextTitle,
  buildHandoffPrompt,
  archivePreviousConversation,
} from "../scripts/handoff.mjs";
import { installPlugin, resolvePluginTargetDir } from "../scripts/install.mjs";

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
  assert.equal(DEFAULT_CONFIG.language, "en");
  assert.equal(DEFAULT_CONFIG.mode, "continue");
  assert.equal(DEFAULT_CONFIG.thresholdMode, "budget_ratio");
  assert.equal(DEFAULT_CONFIG.softBudgetRatio, 0.8);
  assert.equal(DEFAULT_CONFIG.budgetRatio, 0.9);
  assert.equal(DEFAULT_CONFIG.fixedSoftThresholdTokens, 160000);
  assert.equal(DEFAULT_CONFIG.fixedThresholdTokens, 200000);
  assert.equal(DEFAULT_CONFIG.seamlessMode, false);
  assert.equal(DEFAULT_CONFIG.autoArchivePrevious, false);

  assert.equal(normalizeLanguage(undefined), "en");
  assert.equal(normalizeLanguage(""), "en");
  assert.equal(normalizeLanguage("en-US"), "en");
  assert.equal(normalizeLanguage("zh"), "zh");
  assert.equal(normalizeLanguage("zh-CN"), "zh");
  assert.equal(normalizeLanguage("fr"), "en");

  const tmpDir = makeTempDir("ah-cfg-");
  try {
    const cfgPath = path.join(tmpDir, "config.json");
    const saved = writeConfig(
      {
        language: "zh",
        mode: "remind_only",
        softBudgetRatio: 0.72,
        budgetRatio: 0.85,
        seamlessMode: true,
        autoArchivePrevious: true,
        modelOverrides: {
          "claude-opus": 320000,
          "gemini-pro": { soft: 260000, hard: 300000 },
        },
      },
      cfgPath
    );
    assert.equal(saved.language, "zh");
    assert.equal(saved.mode, "remind_only");
    assert.equal(saved.softBudgetRatio, 0.72);
    assert.equal(saved.budgetRatio, 0.85);
    assert.equal(saved.seamlessMode, true);
    assert.equal(saved.autoArchivePrevious, true);
    assert.deepEqual(saved.modelOverrides["gemini-pro"], { soft: 260000, hard: 300000 });
    const loaded = readConfig(cfgPath);
    assert.deepEqual(loaded, saved);

    // Invalid values fall back safely and soft <= hard is enforced
    const norm = normalizeConfig({
      language: "unknown",
      mode: "replace_delete",
      softBudgetRatio: 0.95,
      budgetRatio: 5,
      seamlessMode: "yes",
      autoArchivePrevious: 1,
    });
    assert.equal(norm.language, "en");
    assert.equal(norm.mode, "continue");
    assert.equal(norm.budgetRatio, 0.9);
    assert.equal(norm.softBudgetRatio, 0.9);
    assert.equal(norm.seamlessMode, false);
    assert.equal(norm.autoArchivePrevious, false);

    // Legacy single-point config compatibility
    const legacy = normalizeConfig({ budgetRatio: 0.75 });
    assert.equal(legacy.language, "en");
    assert.equal(legacy.budgetRatio, 0.75);
    assert.equal(legacy.softBudgetRatio, 0.75);
    assert.equal(legacy.seamlessMode, false);
    assert.equal(legacy.autoArchivePrevious, false);

    const sampleReport = {
      model_id: "claude-opus-5-5-medium",
      model: "Claude Opus 5.5 (Medium)",
      request_budget_tokens: 840000,
      limit_tokens: 1000000,
    };

    const defResolved = resolveThreshold(sampleReport, DEFAULT_CONFIG, "");
    assert.equal(defResolved.language, "en");
    assert.equal(defResolved.softThreshold, 672000);
    assert.equal(defResolved.threshold, 756000);
    assert.equal(defResolved.hasSoftZone, true);
    assert.equal(defResolved.seamlessMode, false);
    assert.equal(defResolved.autoArchivePrevious, false);

    const seamlessResolved = resolveThreshold(
      sampleReport,
      { ...DEFAULT_CONFIG, seamlessMode: true, autoArchivePrevious: true },
      ""
    );
    assert.equal(seamlessResolved.seamlessMode, true);
    assert.equal(seamlessResolved.autoArchivePrevious, true);

    const zhResolved = resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, language: "zh" }, "");
    assert.equal(zhResolved.language, "zh");

    const limResolved = resolveThreshold(
      sampleReport,
      { ...DEFAULT_CONFIG, thresholdMode: "limit_ratio", softBudgetRatio: 0.4, budgetRatio: 0.5 },
      ""
    );
    assert.equal(limResolved.softThreshold, 400000);
    assert.equal(limResolved.threshold, 500000);

    const fixedResolved = resolveThreshold(
      sampleReport,
      {
        ...DEFAULT_CONFIG,
        thresholdMode: "fixed",
        fixedSoftThresholdTokens: 210000,
        fixedThresholdTokens: 250000,
      },
      ""
    );
    assert.equal(fixedResolved.softThreshold, 210000);
    assert.equal(fixedResolved.threshold, 250000);

    const numOverride = resolveThreshold(
      sampleReport,
      { ...DEFAULT_CONFIG, modelOverrides: { "claude-opus": 320000 } },
      ""
    );
    assert.equal(numOverride.threshold, 320000);
    assert.equal(numOverride.softThreshold, Math.floor(320000 * (0.8 / 0.9)));

    const objOverride = resolveThreshold(
      sampleReport,
      { ...DEFAULT_CONFIG, modelOverrides: { "claude-opus": { soft: 280000, hard: 340000 } } },
      ""
    );
    assert.equal(objOverride.softThreshold, 280000);
    assert.equal(objOverride.threshold, 340000);

    assert.equal(
      resolveThreshold(sampleReport, { ...DEFAULT_CONFIG, modelOverrides: { "claude-opus": 320000 } }, "150000").threshold,
      150000
    );
    const rangeEnv = resolveThreshold(sampleReport, DEFAULT_CONFIG, "120000-150000");
    assert.equal(rangeEnv.softThreshold, 120000);
    assert.equal(rangeEnv.threshold, 150000);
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

    // 1) 5 built-in presets & bilingual structured sections
    assert.equal(BUILTIN_PRESETS.length, 5);
    const defInfo = getActivePromptInfo();
    assert.equal(defInfo.id, "default");
    assert.equal(defInfo.language, "en");
    assert.equal(defInfo.isCustom, false);
    assert.equal(defInfo.templates.length, 5);
    assert.ok(defInfo.content.includes("Last User Input (Verbatim)"));
    assert.ok(defInfo.content.includes("Plan Outline & Progress Checklist"));
    assert.ok(defInfo.content.includes("References, Links & External Sources"));
    assert.equal(/[\u4e00-\u9fff]/.test(defInfo.content), false);
    assert.equal(/[\u4e00-\u9fff]/.test(defInfo.name), false);
    assert.equal(/[\u4e00-\u9fff]/.test(defInfo.description), false);

    const zhDefInfo = getActivePromptInfo({ language: "zh" });
    assert.equal(zhDefInfo.id, "default");
    assert.equal(zhDefInfo.language, "zh");
    assert.ok(zhDefInfo.content.includes("最后一次用户输入（完整转载）"));
    assert.ok(zhDefInfo.content.includes("规划大纲"));
    assert.ok(zhDefInfo.content.includes("参考文献"));

    // Seamless mode defaults to codex-seamless when global is default
    const seamlessInfoEn = getActivePromptInfo({ seamlessMode: true, language: "en" });
    assert.equal(seamlessInfoEn.id, "codex-seamless");
    assert.equal(seamlessInfoEn.scope, "seamless");
    assert.ok(seamlessInfoEn.content.includes("Exact Code / Artifact Anchors"));
    assert.equal(/[\u4e00-\u9fff]/.test(seamlessInfoEn.content), false);
    assert.equal(/[\u4e00-\u9fff]/.test(seamlessInfoEn.name), false);
    assert.equal(/[\u4e00-\u9fff]/.test(seamlessInfoEn.description), false);

    const seamlessInfoZh = getActivePromptInfo({ seamlessMode: true, language: "zh" });
    assert.equal(seamlessInfoZh.id, "codex-seamless");
    assert.equal(seamlessInfoZh.scope, "seamless");
    assert.ok(seamlessInfoZh.content.includes("精确代码/文件锚点"));

    const enSeamlessAlias = getActivePromptInfo({ templateQuery: "无感", language: "en" });
    assert.equal(enSeamlessAlias.id, "codex-seamless");
    assert.equal(/[\u4e00-\u9fff]/.test(enSeamlessAlias.content), false);

    const zhSeamlessAlias = getActivePromptInfo({ templateQuery: "codex", language: "zh" });
    assert.equal(zhSeamlessAlias.id, "codex-seamless");
    assert.ok(/[\u4e00-\u9fff]/.test(zhSeamlessAlias.content));

    // Cross-language alias resolution respects target runtime language
    const enByZhAlias = getActivePromptInfo({ templateQuery: "调研", language: "en" });
    assert.equal(enByZhAlias.id, "research-writing");
    assert.equal(enByZhAlias.language, "en");
    assert.equal(/[\u4e00-\u9fff]/.test(enByZhAlias.content), false);

    const zhByEnAlias = getActivePromptInfo({ templateQuery: "engineering", language: "zh" });
    assert.equal(zhByEnAlias.id, "coding-strict");
    assert.equal(zhByEnAlias.language, "zh");
    assert.ok(/[\u4e00-\u9fff]/.test(zhByEnAlias.content));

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
    assert.equal(savedResearch.templates.length, 6);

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
    assert.equal(getActivePromptInfo({ seamlessMode: true }).id, "coding-strict");

    const inheritedInfo = getActivePromptInfo({ conversationId: grandChildConv, seamlessMode: true });
    assert.equal(inheritedInfo.id, "research-writing");
    assert.equal(inheritedInfo.scope, "chain");
    assert.equal(inheritedInfo.inheritedFrom, rootConv);

    // Explicit query by Chinese name overrides conversation setting and seamless mode
    const explicitInfo = getActivePromptInfo({
      conversationId: grandChildConv,
      templateQuery: "我的论文版",
      seamlessMode: true,
    });
    assert.equal(explicitInfo.id, savedResearch.savedId);
    assert.equal(explicitInfo.scope, "explicit");

    // Conversation clearing (templateId: "") on a child with ancestor binding stores @global sentinel and falls back to global
    const clearedGrandChild = selectPromptTemplate({
      scope: "conversation",
      conversationId: grandChildConv,
      templateId: "",
    });
    assert.equal(clearedGrandChild.id, "coding-strict");
    assert.equal(clearedGrandChild.scope, "global");
    assert.equal(clearedGrandChild.inheritedFrom, "");
    assert.equal(
      readPromptRegistry().conversationTemplates[grandChildConv],
      GLOBAL_OVERRIDE_SENTINEL
    );

    selectPromptTemplate({ scope: "global", templateId: "default" });
    const afterGlobalReset = getActivePromptInfo({ conversationId: grandChildConv });
    assert.equal(afterGlobalReset.id, "default");
    assert.equal(afterGlobalReset.scope, "default");
    const afterGlobalSeamless = getActivePromptInfo({
      conversationId: grandChildConv,
      seamlessMode: true,
    });
    assert.equal(afterGlobalSeamless.id, "codex-seamless");
    assert.equal(afterGlobalSeamless.scope, "seamless");

    // Zh preset alias disambiguation ("写作" -> research-writing, "创意写作" -> creative-rp)
    assert.equal(
      getActivePromptInfo({ templateQuery: "写作", language: "zh" }).id,
      "research-writing"
    );
    assert.equal(
      getActivePromptInfo({ templateQuery: "创意写作", language: "zh" }).id,
      "creative-rp"
    );

    // Delete custom template cleanly
    bindConversationTemplate(childConv, savedResearch.savedId);
    const afterDelete = deletePromptTemplate(savedResearch.savedId, {
      conversationId: childConv,
    });
    assert.equal(afterDelete.templates.length, 5);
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

  // 2) Explicit db path under antigravity-cli/conversations/ resolves app_dir === "antigravity-cli"
  const cliGemini = makeTempDir("ah-cli-appdir-");
  const prevCliGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = cliGemini;
    const cliConvId = "66666666-7777-8888-9999-000000000001";
    const cliLogs = path.join(cliGemini, "antigravity-cli", "brain", cliConvId, ".system_generated", "logs");
    fs.mkdirSync(cliLogs, { recursive: true });
    fs.writeFileSync(
      path.join(cliLogs, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "CLI check ".repeat(20) }) + "\n",
      "utf8"
    );
    const cliDbMissing = path.join(cliGemini, "antigravity-cli", "conversations", `${cliConvId}.db`);
    const cliFbRep = await generateContextReport({ db: cliDbMissing });
    assert.equal(cliFbRep.error, undefined);
    assert.equal(cliFbRep.source, "transcript_fallback");
    assert.equal(cliFbRep.app_dir, "antigravity-cli");
  } finally {
    if (prevCliGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevCliGemini;
    fs.rmSync(cliGemini, { recursive: true, force: true });
  }

  // 3) Synthetic SQLite DB tail-step real-time accounting test (gracefully skipped if node:sqlite unavailable)
  const sqliteMod = await import("node:sqlite").catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === "function") {
    const { DatabaseSync } = sqliteMod;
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

      const cliConvDir = path.join(tailDir, "antigravity-cli", "conversations");
      fs.mkdirSync(cliConvDir, { recursive: true });
      const cliDbFile = path.join(cliConvDir, "77777777-8888-9999-aaaa-bbbbbbbbbbbb.db");
      fs.copyFileSync(dbFile, cliDbFile);
      const cliSqlRep = await generateContextReport({ db: cliDbFile });
      assert.equal(cliSqlRep.error, undefined);
      assert.equal(cliSqlRep.source, "sqlite");
      assert.equal(cliSqlRep.app_dir, "antigravity-cli");
    } finally {
      fs.rmSync(tailDir, { recursive: true, force: true });
    }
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
          content:
            i === 6
              ? "Secret architectural decision: MAGIC_TOKEN_ALPHA is enabled. 原生压缩测试。"
              : `Normal turn ${i} ` + "x".repeat(300),
          tool_calls: i === 2 ? [{ name: "edit_file", args: { Path: "src/app.mjs" } }] : undefined,
          tool_outputs: i === 2 ? "HUGE_TOOL_DUMP ".repeat(120) : undefined,
        })
      );
    }
    const oldTranscriptFile = path.join(oldLogs, "transcript.jsonl");
    fs.writeFileSync(oldTranscriptFile, lines.join("\n") + "\n", "utf8");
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

    // Dual-section summary/digest splitter & objective skeleton extraction
    const dualInput = [
      "# 交接包",
      "继续完成 B 模块",
      "",
      "<!-- EPISODE_DIGEST -->",
      "## 本代经历与复盘",
      "- 本代排查了原生压缩缺陷，确立了方案 A",
    ].join("\n");
    const splitRes = splitSummaryAndDigest(dualInput);
    assert.equal(splitRes.hasEpisodeDigest, true);
    assert.ok(splitRes.summaryContent.includes("继续完成 B 模块"));
    assert.ok(!splitRes.summaryContent.includes("方案 A"));
    assert.ok(splitRes.episodeDigest.includes("方案 A"));

    const sk = await extractObjectiveSkeleton(oldTranscriptFile);
    assert.equal(sk.stats.totalLines, 10);
    assert.ok(sk.stats.userTurnCount >= 3);
    assert.equal(sk.editedFiles.length, 1);

    const oldDigestPath = getDigestPath(oldId);
    fs.mkdirSync(path.dirname(oldDigestPath), { recursive: true });
    fs.writeFileSync(
      oldDigestPath,
      buildEpisodeDigestDocument({
        conversationId: oldId,
        title: "核心任务",
        generation: 0,
        model: "Claude Opus 5.5 (Medium)",
        modelDigestText: splitRes.episodeDigest,
        skeleton: sk,
        language: "zh",
      }),
      "utf8"
    );

    // Search single transcript (FTS5 + digest priority + transcript line match + Chinese substring + multi-term AND)
    const searchRes = await searchTranscript({ conversationId: oldId, query: "MAGIC_TOKEN_ALPHA" });
    assert.equal(searchRes.totalMatches >= 1, true);
    assert.equal(searchRes.matches[0].docKind, "digest");
    assert.ok(searchRes.matches[0].excerpt.includes("MAGIC_TOKEN_ALPHA"));

    const rawLineSearch = await searchTranscript({
      conversationId: oldId,
      query: "MAGIC_TOKEN_ALPHA",
      scope: "transcript",
    });
    assert.equal(rawLineSearch.matches[0].line, 7);
    assert.ok(rawLineSearch.matches[0].excerpt.includes("MAGIC_TOKEN_ALPHA"));

    const zhSearch = await searchTranscript({ conversationId: oldId, query: "压缩" });
    assert.ok(zhSearch.totalMatches >= 1);
    assert.equal(zhSearch.matches[0].docKind, "digest"); // Digest boosted above raw transcript

    const multiTerm = await searchTranscript({ conversationId: oldId, query: "原生 缺陷" });
    assert.ok(multiTerm.totalMatches >= 1);

    // Test slice with includeTools='none' vs 'summary' + maxItemChars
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

    const sliceSummaryRes = await sliceTranscript({
      conversationId: oldId,
      startLine: 1,
      endLine: 5,
      maxChars: 3000,
      maxItemChars: 200,
      includeTools: "summary",
    });
    assert.ok(sliceSummaryRes.text.includes("edit_file(app.mjs)"));
    assert.ok(!sliceSummaryRes.text.includes("HUGE_TOOL_DUMP ".repeat(20)));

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
      digestPath: oldDigestPath,
      stats: sk.stats,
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
    assert.equal(chainRes.chain[0].digestExists, true);
    assert.equal(chainRes.chain[1].conversationId, newId);
    assert.equal(chainRes.chain[2].conversationId, gen3Id);
    assert.equal(chainRes.chain[0].url, `conversation://${oldId}`);

    // Cross-generation search starting from gen3 finds gen0 MAGIC_TOKEN_ALPHA + filter tests
    const crossSearch = await searchHandoffChain({
      conversationId: gen3Id,
      query: "MAGIC_TOKEN_ALPHA",
    });
    assert.ok(crossSearch.totalReturned >= 1);
    assert.equal(crossSearch.matches[0].conversationId, oldId);
    assert.equal(crossSearch.matches[0].generation, 0);

    const digestOnlySearch = await searchHandoffChain({
      conversationId: gen3Id,
      query: "方案 A",
      scope: "digests",
    });
    assert.equal(digestOnlySearch.totalReturned, 1);
    assert.equal(digestOnlySearch.matches[0].docKind, "digest");

    const chatOnlyNoTool = await searchHandoffChain({
      conversationId: gen3Id,
      query: "HUGE_TOOL_DUMP",
      scope: "transcript",
      types: "chat_only",
    });
    assert.equal(chatOnlyNoTool.totalReturned, 0);

    // Timeline API: chain digests + single turns
    const tlChain = await timelineHandoff({ conversationId: gen3Id, scope: "chain", mode: "digests" });
    assert.equal(tlChain.totalGenerations, 3);
    assert.ok(tlChain.text.includes("核心任务"));
    assert.ok(tlChain.text.includes("方案 A"));

    const tlTurns = await timelineHandoff({ conversationId: oldId, scope: "single", mode: "turns" });
    assert.ok(tlTurns.items.length >= 3);
    assert.ok(tlTurns.text.includes("L7"));

    // Stdio JSON-RPC round-trip (5 tools + compact default + json format)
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
          arguments: { conversationId: oldId, query: "MAGIC_TOKEN_ALPHA", format: "json" },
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
          name: "handoff_timeline",
          arguments: { conversationId: gen3Id, scope: "chain", mode: "digests" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "handoff_list_chain",
          arguments: { format: "json" },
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
    assert.equal(rpcLines.length, 6);
    assert.equal(typeof rpcLines[0].result.instructions, "string");
    assert.ok(rpcLines[0].result.instructions.includes("handoff_timeline"));
    assert.ok(rpcLines[0].result.instructions.includes("handoff_search_chain"));
    assert.ok(rpcLines[0].result.instructions.includes("handoff_slice"));
    assert.equal(rpcLines[1].result.tools.length, 5);
    const callPayload = JSON.parse(rpcLines[2].result.content[0].text);
    assert.ok(callPayload.totalMatches >= 1);
    const compactChainText = rpcLines[3].result.content[0].text;
    assert.ok(compactChainText.includes("核心任务"));
    assert.ok(compactChainText.includes("MAGIC_TOKEN_ALPHA"));
    assert.ok(compactChainText.length < 6000);
    const timelineText = rpcLines[4].result.content[0].text;
    assert.ok(timelineText.includes("Handoff Chain Timeline"));
    const listAllPayload = JSON.parse(rpcLines[5].result.content[0].text);
    assert.equal(listAllPayload.totalChains, 1);

    // Explicit Chinese rendering checks on timelineHandoff and formatCompactSearchText
    const zhTimeline = await timelineHandoff({
      conversationId: gen3Id,
      scope: "chain",
      mode: "digests",
      language: "zh",
    });
    assert.ok(zhTimeline.text.includes("交接链历程总览"));
    const zhCompactSearch = formatCompactSearchText(searchRes, 5500, "zh");
    assert.ok(zhCompactSearch.includes("检索"));

    // Clean English-only 2-generation chain fixture (zero CJK across all outputs)
    const enRootId = "44444444-4444-4444-4444-444444444444";
    const enChildId = "55555555-5555-5555-5555-555555555555";
    const enRootLogs = path.join(fakeGemini, "antigravity", "brain", enRootId, ".system_generated", "logs");
    const enChildLogs = path.join(fakeGemini, "antigravity", "brain", enChildId, ".system_generated", "logs");
    fs.mkdirSync(enRootLogs, { recursive: true });
    fs.mkdirSync(enChildLogs, { recursive: true });

    const enRootTranscript = path.join(enRootLogs, "transcript.jsonl");
    const enLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-26T09:00:00Z",
        content: "Implement the English-only pipeline module.",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-11-26T09:00:05Z",
        content: "Architectural note: EN_ALPHA_TOKEN is active for Module B.",
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        source: "MODEL",
        created_at: "2026-11-26T09:00:10Z",
        content: "Edited module file.",
        tool_calls: [{ name: "edit_file", args: { Path: "src/en-module.mjs" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-11-26T09:00:15Z",
        content: "Completed Module B verification cleanly.",
      }),
    ];
    fs.writeFileSync(enRootTranscript, enLines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(enChildLogs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-26T09:05:00Z",
        content: `Continued from conversation://${enRootId}`,
      }) + "\n",
      "utf8"
    );

    const enSk = await extractObjectiveSkeleton(enRootTranscript, { language: "en" });
    const enDigestPath = getDigestPath(enRootId);
    fs.mkdirSync(path.dirname(enDigestPath), { recursive: true });
    const enDigestDoc = buildEpisodeDigestDocument({
      conversationId: enRootId,
      title: "English Core Task",
      generation: 0,
      model: "Claude Opus 5.5 (Medium)",
      modelDigestText: "## Episode Summary\n- Verified Option B and finalized Module B.",
      skeleton: enSk,
      language: "en",
    });
    assert.equal(/[\u4e00-\u9fff]/.test(enDigestDoc), false);
    fs.writeFileSync(enDigestPath, enDigestDoc, "utf8");

    recordHandoffLink({
      oldId: enRootId,
      newId: enChildId,
      origTitle: "English Core Task",
      newTitle: "English Core Task (Part 2)",
      modelId: "claude-opus-5-5-medium",
      model: "Claude Opus 5.5 (Medium)",
      digestPath: enDigestPath,
      stats: enSk.stats,
    });

    const enSearch = await searchTranscript({
      conversationId: enRootId,
      query: "EN_ALPHA_TOKEN",
      language: "en",
    });
    assert.ok(enSearch.totalMatches >= 1);
    assert.equal(/[\u4e00-\u9fff]/.test(enSearch.compactText), false);
    assert.equal(/[\u4e00-\u9fff]/.test(formatCompactSearchText(enSearch, 5500, "en")), false);

    const enSlice = await sliceTranscript({
      conversationId: enRootId,
      startLine: 1,
      endLine: 4,
      maxChars: 1200,
      language: "en",
    });
    assert.equal(/[\u4e00-\u9fff]/.test(enSlice.text), false);
    assert.equal(/[\u4e00-\u9fff]/.test(enSlice.compactText), false);

    const enChainList = await listHandoffChain({
      conversationId: enChildId,
      language: "en",
    });
    assert.equal(enChainList.chainLength, 2);
    assert.equal(/[\u4e00-\u9fff]/.test(enChainList.compactText), false);

    const enTimeline = await timelineHandoff({
      conversationId: enChildId,
      scope: "chain",
      mode: "digests",
      language: "en",
    });
    assert.ok(enTimeline.text.includes("Handoff Chain Timeline"));
    assert.equal(/[\u4e00-\u9fff]/.test(enTimeline.text), false);

    const enDirectTimeline = await getHandoffTimeline({
      nodes: enChainList.chain,
      targetNode: enChainList.chain[1],
      scope: "chain",
      mode: "digests",
      language: "en",
    });
    assert.ok(enDirectTimeline.text.includes("Handoff Chain Timeline"));
    assert.equal(/[\u4e00-\u9fff]/.test(enDirectTimeline.text), false);

    // P1: transcript_full.jsonl-only session returns exactly 1 hit under both includeFull: false & true
    const fullOnlyId = "66666666-6666-6666-6666-666666666666";
    const fullOnlyLogs = path.join(fakeGemini, "antigravity", "brain", fullOnlyId, ".system_generated", "logs");
    fs.mkdirSync(fullOnlyLogs, { recursive: true });
    fs.writeFileSync(
      path.join(fullOnlyLogs, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-26T10:00:00Z",
        content: "Unique FULL_ONLY_MAGIC_TOKEN inside full transcript only.",
      }) + "\n",
      "utf8"
    );
    const fullFalse1 = await searchTranscript({
      conversationId: fullOnlyId,
      query: "FULL_ONLY_MAGIC_TOKEN",
      includeFull: false,
    });
    assert.equal(fullFalse1.totalMatches, 1);
    const fullTrue1 = await searchTranscript({
      conversationId: fullOnlyId,
      query: "FULL_ONLY_MAGIC_TOKEN",
      includeFull: true,
    });
    assert.equal(fullTrue1.totalMatches, 1);
    const fullFalse2 = await searchTranscript({
      conversationId: fullOnlyId,
      query: "FULL_ONLY_MAGIC_TOKEN",
      includeFull: false,
    });
    assert.equal(fullFalse2.totalMatches, 1);
    const fullScopeTr = await searchTranscript({
      conversationId: fullOnlyId,
      query: "FULL_ONLY_MAGIC_TOKEN",
      scope: "transcript",
      includeFull: false,
    });
    assert.equal(fullScopeTr.totalMatches, 1);

    // P1: sliceTranscript({ includeTools: "full" }) preserves rec.output
    const toolOutId = "77777777-1111-2222-3333-444444444444";
    const toolOutLogs = path.join(fakeGemini, "antigravity", "brain", toolOutId, ".system_generated", "logs");
    fs.mkdirSync(toolOutLogs, { recursive: true });
    fs.writeFileSync(
      path.join(toolOutLogs, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "RUN_COMMAND",
        source: "MODEL",
        created_at: "2026-11-26T10:10:00Z",
        content: "Execute test runner",
        output: "PRESERVED_REC_OUTPUT_ALPHA",
      }) + "\n",
      "utf8"
    );
    const sliceFullOut = await sliceTranscript({
      conversationId: toolOutId,
      startLine: 1,
      endLine: 2,
      includeTools: "full",
      language: "en",
    });
    assert.ok(sliceFullOut.text.includes("[output]\nPRESERVED_REC_OUTPUT_ALPHA"));

    // P1: handoff_timeline in turns mode with tight maxChars: 500 makes forward progress
    const tightId = "88888888-1111-2222-3333-444444444444";
    const tightLogs = path.join(fakeGemini, "antigravity", "brain", tightId, ".system_generated", "logs");
    fs.mkdirSync(tightLogs, { recursive: true });
    fs.writeFileSync(
      path.join(tightLogs, "transcript.jsonl"),
      [0, 1, 2, 3]
        .map((i) =>
          JSON.stringify({
            step_index: i,
            type: i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
            source: i % 2 === 0 ? "USER_EXPLICIT" : "MODEL",
            created_at: `2026-11-26T10:20:0${i}Z`,
            content: `Turn ${i} payload ` + "z".repeat(380),
          })
        )
        .join("\n") + "\n",
      "utf8"
    );
    const tightPage1 = await timelineHandoff({
      conversationId: tightId,
      scope: "single",
      mode: "turns",
      maxChars: 500,
      offset: 0,
      language: "en",
    });
    assert.ok(tightPage1.items.length >= 1);
    assert.ok(typeof tightPage1.nextOffset === "number" && tightPage1.nextOffset > 0);
    const tightPage2 = await timelineHandoff({
      conversationId: tightId,
      scope: "single",
      mode: "turns",
      maxChars: 500,
      offset: tightPage1.nextOffset,
      language: "en",
    });
    assert.equal(tightPage2.offset, tightPage1.nextOffset);
    assert.ok(tightPage2.items.length >= 1);
    assert.ok(tightPage2.items[0].line > tightPage1.items[0].line);

    // P1: empty session in mode: "digest" returns non-empty localized compact text without leaking JSON
    const emptySessionId = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    const emptyDigestEn = await timelineHandoff({
      conversationId: emptySessionId,
      scope: "single",
      mode: "digest",
      language: "en",
    });
    assert.ok(emptyDigestEn.text.includes("No episode digest"));
    assert.equal(/[\u4e00-\u9fff]/.test(emptyDigestEn.text), false);

    const emptyDigestZh = await timelineHandoff({
      conversationId: emptySessionId,
      scope: "single",
      mode: "digest",
      language: "zh",
    });
    assert.ok(emptyDigestZh.text.includes("尚未生成历程档案"));

    const emptyRpcCompact = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "handoff_timeline",
        arguments: {
          conversationId: emptySessionId,
          scope: "single",
          mode: "digest",
          format: "compact",
          language: "en",
        },
      },
    });
    const emptyRpcText = emptyRpcCompact.result.content[0].text;
    assert.equal(emptyRpcCompact.result.isError, false);
    assert.ok(emptyRpcText.length > 0);
    assert.equal(emptyRpcText.trim().startsWith("{"), false);
    assert.ok(emptyRpcText.includes("No episode digest"));

    // P1: searchIndexedNodes falls back gracefully when DatabaseSync fails & empty-node result has truncated: false
    const corruptDbPath = path.join(fakeGemini, "corrupt-history.db");
    fs.writeFileSync(corruptDbPath, "NOT_A_VALID_SQLITE_FILE", "utf8");
    const fallbackSearch = await searchIndexedNodes({
      nodes: [
        {
          conversationId: enRootId,
          url: `conversation://${enRootId}`,
          title: "English Core Task",
          generation: 0,
          transcriptPath: enRootTranscript,
          digestPath: enDigestPath,
          transcriptExists: true,
          digestExists: true,
        },
      ],
      query: "EN_ALPHA_TOKEN",
      dbPath: corruptDbPath,
    });
    assert.equal(fallbackSearch.engine, "stream-fallback");
    assert.ok(fallbackSearch.totalMatches >= 1);
    assert.ok(fallbackSearch.matches[0].excerpt.includes("EN_ALPHA_TOKEN"));

    const emptyNodesSqlite = await searchIndexedNodes({
      nodes: [],
      query: "EN_ALPHA_TOKEN",
      dbPath: path.join(fakeGemini, "empty-nodes.db"),
    });
    assert.equal(emptyNodesSqlite.totalMatches, 0);
    assert.equal(emptyNodesSqlite.totalReturned, 0);
    assert.equal(emptyNodesSqlite.truncated, false);
    assert.deepEqual(emptyNodesSqlite.matches, []);

    const emptyNodesFallback = await searchIndexedNodes({
      nodes: [],
      query: "EN_ALPHA_TOKEN",
      dbPath: corruptDbPath,
    });
    assert.equal(emptyNodesFallback.engine, "stream-fallback");
    assert.equal(emptyNodesFallback.truncated, false);
    assert.deepEqual(emptyNodesFallback.matches, []);
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }
}

async function testHooksAndHandoffScripts() {
  // 1) Guard PreToolUse hook (bilingual)
  const enDeny = inspectToolCall({
    toolCall: {
      name: "read_file",
      args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
    },
  });
  assert.equal(enDeny.decision, "deny");
  assert.ok(enDeny.reason.includes("[auto-handoff guard]"));
  assert.equal(/[\u4e00-\u9fff]/.test(enDeny.reason), false);

  const zhDeny = inspectToolCall(
    {
      toolCall: {
        name: "read_file",
        args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
      },
    },
    { language: "zh" }
  );
  assert.equal(zhDeny.decision, "deny");
  assert.ok(zhDeny.reason.includes("禁止直接整文件"));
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
  // Additional P1 guard edge cases
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: { Path: ".system_generated/logs/transcript.jsonl" },
      },
    }).decision,
    "deny"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/transcript.jsonl" },
      },
    }).decision,
    "deny"
  );
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "read_file",
        args: { TargetFile: ".system_generated/logs/transcript_full.jsonl" },
      },
    }).decision,
    "deny"
  );
  for (const posixDenyCmd of [
    "jq . transcript.jsonl",
    "wc -l transcript.jsonl",
    "cat < transcript.jsonl",
    "cat transcript.jsonl # run-tests.mjs",
  ]) {
    assert.equal(
      inspectToolCall({
        toolCall: {
          name: "run_command",
          args: { CommandLine: posixDenyCmd },
        },
      }).decision,
      "deny",
      `Expected deny for shell command: ${posixDenyCmd}`
    );
  }
  assert.equal(
    inspectToolCall({
      toolCall: {
        name: "run_command",
        args: { CommandLine: "node tests/run-tests.mjs" },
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

  const enPromptInfo = getActivePromptInfo({ language: "en" });
  const zhPromptInfo = getActivePromptInfo({ language: "zh" });

  const remindMsg = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: { ...DEFAULT_CONFIG, mode: "remind_only" },
    triggerReason: "compacted",
    promptInfo: enPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(remindMsg.includes("[AUTO_HANDOFF_REMINDER]"));
  assert.ok(remindMsg.includes("handoff_search"));
  assert.equal(/[\u4e00-\u9fff]/.test(remindMsg), false);

  const hardMsgEn = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: DEFAULT_CONFIG,
    triggerReason: "compacted",
    triggerLevel: "hard",
    promptInfo: enPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(hardMsgEn.includes("[AUTO_HANDOFF_TRIGGERED]"));
  assert.ok(hardMsgEn.includes("Immediately pause"));
  assert.ok(hardMsgEn.includes("--conversation-id"));
  assert.equal(/[\u4e00-\u9fff]/.test(hardMsgEn), false);

  // Soft-zone + hard-takeover dual-watermark tests (80% - 90% on 840k => 672k - 756k)
  const softReport = {
    ...fakeReport,
    used_tokens: 680000,
    compacted: false,
  };
  const evSoft = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    config: DEFAULT_CONFIG,
    state: {},
    envThresholdRaw: "",
  });
  assert.equal(evSoft.shouldTrigger, true);
  assert.equal(evSoft.triggerLevel, "soft");
  assert.equal(evSoft.triggerReason, "soft_threshold");

  const softAdvisoryMsg = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: DEFAULT_CONFIG,
    triggerReason: evSoft.triggerReason,
    triggerLevel: evSoft.triggerLevel,
    promptInfo: enPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(softAdvisoryMsg.includes("[AUTO_HANDOFF_ADVISORY]"));
  assert.ok(softAdvisoryMsg.includes("choose a clean handoff moment"));
  assert.ok(softAdvisoryMsg.includes("--conversation-id"));
  assert.equal(/[\u4e00-\u9fff]/.test(softAdvisoryMsg), false);

  const softRemindMsg = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: { ...DEFAULT_CONFIG, mode: "remind_only" },
    triggerReason: evSoft.triggerReason,
    triggerLevel: evSoft.triggerLevel,
    promptInfo: enPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(softRemindMsg.includes("[AUTO_HANDOFF_SOFT_REMINDER]"));
  assert.equal(/[\u4e00-\u9fff]/.test(softRemindMsg), false);

  const zhConfig = { ...DEFAULT_CONFIG, language: "zh" };
  const softAdvisoryMsgZh = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: zhConfig,
    triggerReason: evSoft.triggerReason,
    triggerLevel: evSoft.triggerLevel,
    promptInfo: zhPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(softAdvisoryMsgZh.includes("[AUTO_HANDOFF_ADVISORY]"));
  assert.ok(softAdvisoryMsgZh.includes("自主择机交接提示"));
  assert.ok(softAdvisoryMsgZh.includes("--conversation-id"));

  const hardMsgZh = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: zhConfig,
    triggerReason: "compacted",
    triggerLevel: "hard",
    promptInfo: zhPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(hardMsgZh.includes("[AUTO_HANDOFF_TRIGGERED]"));
  assert.ok(hardMsgZh.includes("立即暂停"));
  assert.ok(hardMsgZh.includes("--conversation-id"));

  const softRemindMsgZh = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: { ...zhConfig, mode: "remind_only" },
    triggerReason: evSoft.triggerReason,
    triggerLevel: evSoft.triggerLevel,
    promptInfo: zhPromptInfo,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(softRemindMsgZh.includes("[AUTO_HANDOFF_SOFT_REMINDER]"));
  assert.ok(softRemindMsgZh.includes("仅提醒"));

  // Seamless mode buildSystemMessage tests (en zero-CJK + zh, soft + hard)
  const seamlessEnPrompt = getActivePromptInfo({ language: "en", seamlessMode: true });
  const seamlessZhPrompt = getActivePromptInfo({ language: "zh", seamlessMode: true });
  const seamlessEnCfg = { ...DEFAULT_CONFIG, seamlessMode: true };
  const seamlessZhCfg = { ...zhConfig, seamlessMode: true };

  const seamlessSoftEn = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: seamlessEnCfg,
    triggerReason: evSoft.triggerReason,
    triggerLevel: "soft",
    promptInfo: seamlessEnPrompt,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(seamlessSoftEn.includes("[AUTO_HANDOFF_ADVISORY]"));
  assert.ok(seamlessSoftEn.includes("Codex-style seamless"));
  assert.ok(seamlessSoftEn.includes("400-1,000"));
  assert.equal(/[\u4e00-\u9fff]/.test(seamlessSoftEn), false);

  const seamlessHardEn = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: seamlessEnCfg,
    triggerReason: "compacted",
    triggerLevel: "hard",
    promptInfo: seamlessEnPrompt,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(seamlessHardEn.includes("[AUTO_HANDOFF_TRIGGERED]"));
  assert.ok(seamlessHardEn.includes("Codex-style seamless"));
  assert.ok(seamlessHardEn.includes("400-1,000"));
  assert.equal(/[\u4e00-\u9fff]/.test(seamlessHardEn), false);

  const seamlessSoftZh = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    resolved: evSoft.resolved,
    config: seamlessZhCfg,
    triggerReason: evSoft.triggerReason,
    triggerLevel: "soft",
    promptInfo: seamlessZhPrompt,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(seamlessSoftZh.includes("[AUTO_HANDOFF_ADVISORY]"));
  assert.ok(seamlessSoftZh.includes("无感极速交接"));

  const seamlessHardZh = buildSystemMessage({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    resolved: evCompacted.resolved,
    config: seamlessZhCfg,
    triggerReason: "compacted",
    triggerLevel: "hard",
    promptInfo: seamlessZhPrompt,
    transcriptPath: "/tmp/transcript.jsonl",
    handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
  });
  assert.ok(seamlessHardZh.includes("[AUTO_HANDOFF_TRIGGERED]"));
  assert.ok(seamlessHardZh.includes("无感极速交接"));

  // Second PreInvocation inside soft zone does not spam again
  const evSoftRepeat = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: { ...softReport, used_tokens: 740000 },
    config: DEFAULT_CONFIG,
    state: {
      "11111111-1111-1111-1111-111111111111": {
        softLastTokens: 680000,
        softTriggeredAt: "2026-11-26T00:00:00Z",
      },
    },
    envThresholdRaw: "",
  });
  assert.equal(evSoftRepeat.shouldTrigger, false);
  assert.equal(evSoftRepeat.reason, "soft-already-notified");

  // Crossing into hard zone after soft triggers immediately even if delta < retriggerDeltaTokens
  const evCrossHard = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: { ...softReport, used_tokens: 760000 },
    config: { ...DEFAULT_CONFIG, retriggerDeltaTokens: 120000 },
    state: {
      "11111111-1111-1111-1111-111111111111": {
        softLastTokens: 740000,
        softTriggeredAt: "2026-11-26T00:00:00Z",
      },
    },
    envThresholdRaw: "",
  });
  assert.equal(evCrossHard.shouldTrigger, true);
  assert.equal(evCrossHard.triggerLevel, "hard");

  // Already handed off suppresses PreInvocation too
  const evAlreadyHandedOff = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: { ...softReport, used_tokens: 780000 },
    config: DEFAULT_CONFIG,
    state: {
      "11111111-1111-1111-1111-111111111111": {
        handoffAt: "2026-11-26T00:05:00Z",
      },
    },
    envThresholdRaw: "",
  });
  assert.equal(evAlreadyHandedOff.shouldTrigger, false);
  assert.equal(evAlreadyHandedOff.reason, "already-handed-off");

  // Stop hook must NOT force takeover inside soft zone
  const stopInSoft = evaluateHookDecision({
    payload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false },
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: softReport,
    config: DEFAULT_CONFIG,
    state: {},
    envThresholdRaw: "",
  });
  assert.equal(stopInSoft.shouldTrigger, false);
  assert.equal(stopInSoft.reason, "stop-soft-zone-only");

  // Stop hook evaluation & loop guards (hard zone >= 756k)
  const stopReport = {
    ...fakeReport,
    used_tokens: 770000,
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
  assert.equal(stopShouldRun.triggerLevel, "hard");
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
    assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes("Immediately pause"));
    assert.equal(/[\u4e00-\u9fff]/.test(parsed.injectSteps[0].systemMessage.systemMessage), false);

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
    assert.equal(/[\u4e00-\u9fff]/.test(stopParsed.reason), false);
  }

  // 3) handoff.mjs dry-run & bilingual title/prompt builders
  assert.equal(computeNextTitle("Demo", "en"), "Demo (Part 2)");
  assert.equal(computeNextTitle("Demo (Part 2)", "en"), "Demo (Part 3)");
  assert.equal(computeNextTitle("项目A (续1)", "en"), "项目A (Part 3)");
  assert.equal(computeNextTitle("  ", "en"), "Untitled Conversation (Part 2)");

  assert.equal(computeNextTitle("项目A", "zh"), "项目A (续1)");
  assert.equal(computeNextTitle("项目A (续2)", "zh"), "项目A (续3)");
  assert.equal(computeNextTitle("Demo (Part 2)", "zh"), "Demo (续2)");
  assert.equal(computeNextTitle("  ", "zh"), "未命名对话 (续1)");

  const promptPreviewEn = buildHandoffPrompt({
    origTitle: "Demo",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/summary.md",
    summaryContent: "# Summary",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: false,
    compacted: false,
    language: "en",
  });
  assert.ok(promptPreviewEn.includes("first priority is to align with the Original Root Goal"));
  assert.ok(promptPreviewEn.includes("never guess"));
  assert.ok(promptPreviewEn.includes("handoff_search"));
  assert.ok(promptPreviewEn.includes("handoff_search_chain"));
  assert.ok(promptPreviewEn.includes("handoff_list_chain"));
  assert.equal(/[\u4e00-\u9fff]/.test(promptPreviewEn), false);

  const promptPreviewZh = buildHandoffPrompt({
    origTitle: "测试项目",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/summary.md",
    summaryContent: "# 交接大总结",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: false,
    compacted: true,
    language: "zh",
  });
  assert.ok(promptPreviewZh.includes("第一目的是明确"));
  assert.ok(promptPreviewZh.includes("继续推进未完成任务"));
  assert.ok(promptPreviewZh.includes("handoff_search"));
  assert.ok(promptPreviewZh.includes("handoff_search_chain"));
  assert.ok(promptPreviewZh.includes("handoff_list_chain"));
  assert.ok(promptPreviewZh.includes("请勿凭记忆猜测"));
  assert.ok(promptPreviewZh.includes("原生压缩警示"));

  const seamlessPreviewEn = buildHandoffPrompt({
    origTitle: "Demo",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/summary.md",
    summaryContent: "# Working Brief",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: false,
    compacted: true,
    seamlessMode: true,
    templateId: "codex-seamless",
    language: "en",
  });
  assert.equal(seamlessPreviewEn.includes("[!NOTE]"), false);
  assert.ok(seamlessPreviewEn.includes("AUTO_HANDOFF_SEAMLESS"));
  assert.ok(seamlessPreviewEn.includes("do NOT mention handoff"));
  assert.ok(seamlessPreviewEn.includes("re-reading full files"));
  assert.ok(seamlessPreviewEn.includes("handoff_search_chain"));
  assert.equal(/[\u4e00-\u9fff]/.test(seamlessPreviewEn), false);

  const seamlessPreviewZh = buildHandoffPrompt({
    origTitle: "测试项目",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/summary.md",
    summaryContent: "# 工作记忆卡片",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: false,
    compacted: true,
    seamlessMode: true,
    templateId: "codex-seamless",
    language: "zh",
  });
  assert.equal(seamlessPreviewZh.includes("[!NOTE]"), false);
  assert.ok(seamlessPreviewZh.includes("AUTO_HANDOFF_SEAMLESS"));
  assert.ok(seamlessPreviewZh.includes("严禁向用户提及交接"));
  assert.ok(seamlessPreviewZh.includes("禁止重读整文件"));
  assert.ok(seamlessPreviewZh.includes("handoff_search_chain"));

  // archivePreviousConversation mock RPC tests
  const rpcCalls = [];
  const archOk = await archivePreviousConversation({
    baseUrl: "http://127.0.0.1:9999",
    csrfToken: "tok",
    conversationId: "11111111-1111-1111-1111-111111111111",
    callRpc: async (baseUrl, csrfToken, method, body) => {
      rpcCalls.push({ baseUrl, csrfToken, method, body });
      return {};
    },
  });
  assert.deepEqual(archOk, { archived: true });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].method, "UpdateConversation");
  assert.deepEqual(rpcCalls[0].body, {
    conversationId: "11111111-1111-1111-1111-111111111111",
    annotations: { archived: true },
  });

  const archErr = await archivePreviousConversation({
    baseUrl: "http://127.0.0.1:9999",
    csrfToken: "tok",
    conversationId: "11111111-1111-1111-1111-111111111111",
    callRpc: async () => {
      throw new Error("RPC boom");
    },
  });
  assert.deepEqual(archErr, { archived: false, error: "RPC boom" });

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
  assert.equal(resolvedPrompt.language, "en");
  assert.equal(/[\u4e00-\u9fff]/.test(resolvedPrompt.content), false);

  const resolveResZh = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
    args: ["--resolve-prompt", "--template", "engineering", "--lang", "zh"],
  });
  assert.equal(resolveResZh.code, 0);
  const resolvedPromptZh = JSON.parse(resolveResZh.stdout);
  assert.equal(resolvedPromptZh.id, "coding-strict");
  assert.equal(resolvedPromptZh.language, "zh");
  assert.ok(/[\u4e00-\u9fff]/.test(resolvedPromptZh.content));

  const tmpPromptGemini = makeTempDir("ah-cli-seamless-");
  try {
    const resolveSeamlessEn = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: ["--resolve-prompt", "--seamless", "--lang", "en"],
      env: { ANTIGRAVITY_GEMINI_DIR: tmpPromptGemini },
    });
    assert.equal(resolveSeamlessEn.code, 0);
    const parsedSeamlessEn = JSON.parse(resolveSeamlessEn.stdout);
    assert.equal(parsedSeamlessEn.id, "codex-seamless");
    assert.equal(parsedSeamlessEn.scope, "seamless");
    assert.equal(parsedSeamlessEn.seamlessMode, true);
    assert.equal(/[\u4e00-\u9fff]/.test(parsedSeamlessEn.content), false);

    const resolveNoSeamless = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: ["--resolve-prompt", "--no-seamless", "--lang", "zh"],
      env: { ANTIGRAVITY_GEMINI_DIR: tmpPromptGemini },
    });
    assert.equal(resolveNoSeamless.code, 0);
    const parsedNoSeamless = JSON.parse(resolveNoSeamless.stdout);
    assert.equal(parsedNoSeamless.id, "default");
    assert.equal(parsedNoSeamless.scope, "default");
    assert.equal(parsedNoSeamless.seamlessMode, false);

    // handoff.mjs --help and --template=coding-strict equals-form flag parsing
    const handoffHelpRes = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: ["--help"],
    });
    assert.equal(handoffHelpRes.code, 0);
    assert.ok(handoffHelpRes.stdout.includes("Antigravity Auto Handoff Runner"));

    const eqTemplateRes = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: ["--resolve-prompt", "--template=coding-strict"],
      env: { ANTIGRAVITY_GEMINI_DIR: tmpPromptGemini },
    });
    assert.equal(eqTemplateRes.code, 0);
    const eqTemplateJson = JSON.parse(eqTemplateRes.stdout);
    assert.equal(eqTemplateJson.id, "coding-strict");
    assert.equal(eqTemplateJson.scope, "explicit");
  } finally {
    fs.rmSync(tmpPromptGemini, { recursive: true, force: true });
  }

  // P0: Symlinked / junctioned entry invocation still executes as main entry
  const symBase = makeTempDir("ah-symlink-entry-");
  const symRoot = path.join(symBase, "linked-plugin");
  try {
    fs.symlinkSync(ROOT, symRoot, process.platform === "win32" ? "junction" : "dir");

    const symHandoff = await runSubprocess(path.join(symRoot, "scripts", "handoff.mjs"), {
      args: ["--dry-run"],
    });
    assert.equal(symHandoff.code, 0);
    assert.equal(JSON.parse(symHandoff.stdout).dryRun, true);

    const symInstallHelp = await runSubprocess(path.join(symRoot, "scripts", "install.mjs"), {
      args: ["--help"],
    });
    assert.equal(symInstallHelp.code, 0);
    assert.ok(symInstallHelp.stdout.includes("Antigravity Auto Handoff Installer"));

    const symGuard = await runSubprocess(path.join(symRoot, "hooks", "guard-transcript.js"), {
      stdin: JSON.stringify({
        toolCall: {
          name: "read_file",
          args: { Path: ".system_generated/logs/transcript.jsonl" },
        },
      }),
    });
    assert.equal(symGuard.code, 0);
    assert.equal(JSON.parse(symGuard.stdout).decision, "deny");
  } finally {
    fs.rmSync(symBase, { recursive: true, force: true });
  }

  // P1: resolvePluginTargetDir(["--target=..."]) and dangling/broken symlink handling in installPlugin
  const eqTargetSample = path.join(os.tmpdir(), "ah-custom-target-dir");
  assert.equal(
    resolvePluginTargetDir([`--target=${eqTargetSample}`]),
    path.resolve(eqTargetSample)
  );

  const danglingBase = makeTempDir("ah-dangling-inst-");
  try {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const createDangling = (linkPath, deadName) => {
      const deadDir = path.join(danglingBase, deadName);
      fs.mkdirSync(deadDir, { recursive: true });
      fs.symlinkSync(deadDir, linkPath, linkType);
      fs.rmSync(deadDir, { recursive: true, force: true });
    };

    const targetUninstall = path.join(danglingBase, "target-uninstall");
    createDangling(targetUninstall, "dead-un");
    const danglingUn = installPlugin({ targetDir: targetUninstall, uninstall: true });
    assert.equal(danglingUn.existed, true);
    assert.throws(() => fs.lstatSync(targetUninstall));

    const targetLink = path.join(danglingBase, "target-link");
    createDangling(targetLink, "dead-lk");
    const danglingLk = installPlugin({ targetDir: targetLink, link: true });
    assert.equal(danglingLk.action, "link");
    assert.equal(fs.lstatSync(targetLink).isSymbolicLink(), true);
    assert.ok(fs.existsSync(path.join(targetLink, "plugin.json")));

    const targetCopy = path.join(danglingBase, "target-copy");
    createDangling(targetCopy, "dead-cp");
    const danglingCp = installPlugin({ targetDir: targetCopy, lang: "en" });
    assert.equal(danglingCp.action, "copy");
    assert.equal(fs.lstatSync(targetCopy).isSymbolicLink(), false);
    assert.ok(fs.existsSync(path.join(targetCopy, "plugin.json")));
  } finally {
    fs.rmSync(danglingBase, { recursive: true, force: true });
  }

  // 4) install.mjs copy + bilingual locale sync + preserve config + presets + uninstall in temp target
  const tmpTarget = path.join(makeTempDir("ah-inst-"), "auto-handoff");
  try {
    const res1 = installPlugin({ targetDir: tmpTarget, lang: "en" });
    assert.equal(res1.action, "copy");
    assert.equal(res1.language, "en");
    assert.ok(fs.existsSync(path.join(tmpTarget, "plugin.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "config.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "locales", "en", "plugin.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "locales", "zh", "plugin.json")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "coding-strict.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "research-writing.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "presets", "creative-rp.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "zh", "default.md")));
    assert.ok(fs.existsSync(path.join(tmpTarget, "prompts", "zh", "presets", "coding-strict.md")));

    const cfgEn = JSON.parse(fs.readFileSync(path.join(tmpTarget, "config.json"), "utf8"));
    assert.equal(cfgEn.language, "en");
    for (const [rootRel, enRel] of [
      ["plugin.json", path.join("locales", "en", "plugin.json")],
      [path.join("rules", "AGENTS.md"), path.join("locales", "en", "AGENTS.md")],
      [path.join("skills", "handoff", "SKILL.md"), path.join("locales", "en", "SKILL.md")],
    ]) {
      const installedText = fs.readFileSync(path.join(tmpTarget, rootRel), "utf8");
      const enText = fs.readFileSync(path.join(ROOT, enRel), "utf8");
      assert.equal(installedText, enText);
      assert.equal(/[\u4e00-\u9fff]/.test(installedText), false);
    }

    fs.writeFileSync(path.join(tmpTarget, "config.json"), JSON.stringify({ mode: "remind_only" }), "utf8");
    installPlugin({ targetDir: tmpTarget, force: false });
    const preserved = JSON.parse(fs.readFileSync(path.join(tmpTarget, "config.json"), "utf8"));
    assert.equal(preserved.mode, "remind_only");

    installPlugin({ targetDir: tmpTarget, force: false, lang: "zh" });
    const updatedZh = JSON.parse(fs.readFileSync(path.join(tmpTarget, "config.json"), "utf8"));
    assert.equal(updatedZh.mode, "remind_only");
    assert.equal(updatedZh.language, "zh");
    assert.ok(fs.readFileSync(path.join(tmpTarget, "rules", "AGENTS.md"), "utf8").includes("Auto Handoff 规则"));
    assert.ok(fs.readFileSync(path.join(tmpTarget, "skills", "handoff", "SKILL.md"), "utf8").includes("续"));
    assert.equal(
      fs.readFileSync(path.join(tmpTarget, "plugin.json"), "utf8"),
      fs.readFileSync(path.join(ROOT, "locales", "zh", "plugin.json"), "utf8")
    );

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
    "locales/en/plugin.json",
    "locales/zh/plugin.json",
    "sidecars/handoff/sidecar.json",
    "sidecars/handoff/package.json",
    "sidecars/handoff/locales/en.json",
    "sidecars/handoff/locales/zh.json",
  ];
  for (const rel of jsonFiles) {
    JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  }

  // Sidecar locale parity check (identical sorted keys + non-empty string values)
  const sidecarEn = JSON.parse(
    fs.readFileSync(path.join(ROOT, "sidecars/handoff/locales/en.json"), "utf8")
  );
  const sidecarZh = JSON.parse(
    fs.readFileSync(path.join(ROOT, "sidecars/handoff/locales/zh.json"), "utf8")
  );
  const enKeys = Object.keys(sidecarEn).sort();
  const zhKeys = Object.keys(sidecarZh).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const k of enKeys) {
    assert.equal(typeof sidecarEn[k], "string");
    assert.ok(sidecarEn[k].length > 0, `Empty en locale string for key: ${k}`);
    assert.equal(typeof sidecarZh[k], "string");
    assert.ok(sidecarZh[k].length > 0, `Empty zh locale string for key: ${k}`);
  }

  // Zero CJK in all 13 pure-English repo files
  const pureEnglishFiles = [
    "plugin.json",
    "rules/AGENTS.md",
    "skills/handoff/SKILL.md",
    "locales/en/plugin.json",
    "locales/en/AGENTS.md",
    "locales/en/SKILL.md",
    "prompts/default.md",
    "prompts/presets/coding-strict.md",
    "prompts/presets/research-writing.md",
    "prompts/presets/creative-rp.md",
    "prompts/presets/codex-seamless.md",
    "sidecars/handoff/locales/en.json",
    "sidecars/handoff/index.html",
  ];
  for (const rel of pureEnglishFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `Unexpected CJK found in ${rel}`);
  }

  // Root static files must match locales/en/* byte-for-byte
  for (const [rootRel, enRel] of [
    ["plugin.json", "locales/en/plugin.json"],
    ["rules/AGENTS.md", "locales/en/AGENTS.md"],
    ["skills/handoff/SKILL.md", "locales/en/SKILL.md"],
  ]) {
    assert.equal(
      fs.readFileSync(path.join(ROOT, rootRel), "utf8"),
      fs.readFileSync(path.join(ROOT, enRel), "utf8"),
      `${rootRel} does not match ${enRel}`
    );
  }

  // Built-in preset aliases have zero duplicates across en and zh
  for (const lang of ["en", "zh"]) {
    const seenAliases = new Set();
    for (const preset of getBuiltinPresets(lang)) {
      for (const alias of preset.aliases) {
        const key = alias.trim().toLowerCase();
        assert.equal(
          seenAliases.has(key),
          false,
          `Duplicate preset alias "${alias}" in ${lang}`
        );
        seenAliases.add(key);
      }
    }
  }

  // getApiErrorMessages("en") & ("zh") parity + zero CJK in "en"
  const apiErrEn = getApiErrorMessages("en");
  const apiErrZh = getApiErrorMessages("zh");
  const errKeysEn = Object.keys(apiErrEn).sort();
  const errKeysZh = Object.keys(apiErrZh).sort();
  assert.deepEqual(errKeysEn, errKeysZh);
  for (const k of errKeysEn) {
    assert.equal(typeof apiErrEn[k], "string");
    assert.ok(apiErrEn[k].length > 0, `Empty en API error message: ${k}`);
    assert.equal(/[\u4e00-\u9fff]/.test(apiErrEn[k]), false, `Unexpected CJK in en API error: ${k}`);
    assert.equal(typeof apiErrZh[k], "string");
    assert.ok(apiErrZh[k].length > 0, `Empty zh API error message: ${k}`);
  }

  // Sidecar HTML data-i18n* and t('...') keys (including monitor.cat.*) all exist in en.json & zh.json
  const html = fs.readFileSync(path.join(ROOT, "sidecars", "handoff", "index.html"), "utf8");
  const htmlKeys = new Set();
  for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) htmlKeys.add(m[1]);
  for (const m of html.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) htmlKeys.add(m[1]);
  for (const m of html.matchAll(/monitor\.cat\.[a-z_]+/g)) htmlKeys.add(m[0]);
  assert.ok(htmlKeys.size > 0);
  for (const k of htmlKeys) {
    assert.ok(k in sidecarEn, `Missing sidecar en.json key referenced in index.html: ${k}`);
    assert.ok(k in sidecarZh, `Missing sidecar zh.json key referenced in index.html: ${k}`);
  }

  const jsFiles = [
    "lib/paths.mjs",
    "lib/chains.mjs",
    "lib/config.mjs",
    "lib/i18n.mjs",
    "lib/digest.mjs",
    "lib/history-index.mjs",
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

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 1);
  for (const m of scripts) {
    new vm.Script(m[1], { filename: "sidecars/handoff/index.html" });
  }

  // Ensure no machine-specific paths leaked into repo files
  const forbidden = [/C:\\\\?Users\\\\?/i, /C:\/Users\//i, /E:\\\\?AGENT/i, /E:\/AGENT/i];
  const scanDirs = ["lib", "locales", "hooks", "mcp", "scripts", "sidecars", "prompts", "rules", "skills", "assets"];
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
