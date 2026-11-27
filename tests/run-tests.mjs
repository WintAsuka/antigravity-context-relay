#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  PLUGIN_ROOT,
  findConversationDb,
  findExistingModelCatalogPath,
  findTranscriptPaths,
  getAppDirs,
  getChainsPath,
  getConfigPath,
  getDataDir,
  getDigestPath,
  getHistoryIndexPath,
  getModelCatalogPath,
  getStatePath,
  inferAppDirFromPath,
} from "../lib/paths.mjs";
import {
  readJsonSafe,
  updateJsonLocked,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
} from "../lib/file-lock.mjs";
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
import {
  getBuiltinPresets,
  getApiErrorMessages,
  syncStaticLocaleFiles,
} from "../lib/i18n.mjs";
import {
  generateContextReport,
  inspectConversationMeta,
  inspectConversationSubagent,
} from "../lib/context-report.mjs";
import {
  splitSummaryAndDigest,
  extractObjectiveSkeleton,
  buildEpisodeDigestDocument,
} from "../lib/digest.mjs";
import {
  formatCompactSearchText,
  getHandoffTimeline,
  searchIndexedNodes,
  syncIndexForNodes,
} from "../lib/history-index.mjs";
import {
  searchTranscript,
  sliceTranscript,
  listHandoffChain,
  searchHandoffChain,
  timelineHandoff,
  handleJsonRpcMessage,
} from "../mcp/history-server.mjs";
import {
  recordHandoffLink,
  recordSubagentRelayLink,
  recordSubagentCheckpoint,
  listAllChains,
  getChainForConversation,
} from "../lib/chains.mjs";
import {
  evaluateHandoffTrigger,
  evaluateHookDecision,
  buildHookOutput,
  buildSystemMessage,
  resolveEffectiveSubagentMode,
  buildSubagentRelayMessage,
} from "../hooks/check-threshold.js";
import { inspectToolCall } from "../hooks/guard-transcript.js";
import {
  computeNextTitle,
  buildHandoffPrompt,
  archivePreviousConversation,
} from "../scripts/handoff.mjs";
import { buildSubagentRelayHeader } from "../scripts/subagent-relay.mjs";
import { installPlugin, resolvePluginTargetDir } from "../scripts/install.mjs";
import { parseLangArg } from "../scripts/sync-locales.mjs";
import {
  createSidecarHandlers,
  renderSidecarHtml,
  validateLocalRequest,
} from "../sidecars/handoff/handlers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withEnv(envPatch, fn) {
  const prev = {};
  for (const key of Object.keys(envPatch)) {
    prev[key] = process.env[key];
    if (envPatch[key] === undefined || envPatch[key] === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(envPatch[key]);
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of Object.entries(prev)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

function pbVarint(n) {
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
}

function pbBytes(fn, buf) {
  return Buffer.concat([pbVarint((fn << 3) | 2), pbVarint(buf.length), buf]);
}

function pbStr(fn, s) {
  return pbBytes(fn, Buffer.from(s, "utf8"));
}

function pbInt(fn, v) {
  return Buffer.concat([pbVarint((fn << 3) | 0), pbVarint(v)]);
}

function runSubprocess(scriptPath, { args = [], stdin = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) {
        delete childEnv[k];
      } else {
        childEnv[k] = String(v);
      }
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: childEnv,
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
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  const customPath = path.join(ROOT, "prompts", "custom.md");
  const hadCustomBefore = fs.existsSync(customPath);
  const backup = hadCustomBefore ? fs.readFileSync(customPath, "utf8") : "";

  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.AUTO_HANDOFF_DATA_DIR;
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
    if (prevDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevDataDir;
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
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.AUTO_HANDOFF_DATA_DIR;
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
    if (prevDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevDataDir;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }

  // 2) Explicit db path under antigravity-cli/conversations/ resolves app_dir === "antigravity-cli"
  const cliGemini = makeTempDir("ah-cli-appdir-");
  const prevCliGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevCliDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = cliGemini;
    delete process.env.AUTO_HANDOFF_DATA_DIR;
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
    if (prevCliDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevCliDataDir;
    fs.rmSync(cliGemini, { recursive: true, force: true });
  }

  // 3) Synthetic SQLite DB tail-step real-time accounting test (gracefully skipped if node:sqlite unavailable)
  const sqliteMod = await import("node:sqlite").catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === "function") {
    const { DatabaseSync } = sqliteMod;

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
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.AUTO_HANDOFF_DATA_DIR;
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
    if (prevDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevDataDir;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }
}

async function testHooksAndHandoffScripts() {
  // Dry-run threshold hook subprocess on live conversation if present (read-only + isolated data dir)
  const sampleId = "5a61eb08-edac-423d-8f2d-9a236ba12a70";
  if (findConversationDb(sampleId)) {
    const liveDryDataDir = makeTempDir("ah-live-dry-");
    try {
      writeJsonAtomic(path.join(liveDryDataDir, "config.json"), {
        language: "en",
        mode: "continue",
        seamlessMode: false,
      });
      const preRes = await runSubprocess(path.join(ROOT, "hooks", "check-threshold.js"), {
        stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: sampleId }),
        env: {
          AUTO_HANDOFF_DATA_DIR: liveDryDataDir,
          AUTO_HANDOFF_DRY_RUN: "1",
          AUTO_HANDOFF_THRESHOLD: "1000",
        },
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
        env: {
          AUTO_HANDOFF_DATA_DIR: liveDryDataDir,
          AUTO_HANDOFF_DRY_RUN: "1",
          AUTO_HANDOFF_THRESHOLD: "1000",
        },
      });
      assert.equal(stopRes.code, 0);
      assert.equal(stopRes.stderr.trim(), "");
      const stopParsed = JSON.parse(stopRes.stdout);
      assert.equal(stopParsed.decision, "continue");
      assert.ok(stopParsed.reason.includes("[AUTO_HANDOFF_TRIGGERED]"));
      assert.equal(/[\u4e00-\u9fff]/.test(stopParsed.reason), false);
    } finally {
      fs.rmSync(liveDryDataDir, { recursive: true, force: true });
    }
  }

  const hooksGemini = makeTempDir("ah-hooks-env-");
  try {
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: hooksGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        await runHooksAndHandoffSuiteBody();
      }
    );
  } finally {
    fs.rmSync(hooksGemini, { recursive: true, force: true });
  }
}

async function runHooksAndHandoffSuiteBody() {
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

  // Verify plugin.json package metadata fields
  const rootPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  assert.equal(typeof rootPlugin.author, "string");
  assert.ok(rootPlugin.author.trim().length > 0);
  assert.equal(typeof rootPlugin.homepage, "string");
  assert.ok(rootPlugin.homepage.startsWith("https://"));
  assert.ok(rootPlugin.repository && typeof rootPlugin.repository === "object");
  assert.equal(typeof rootPlugin.repository.url, "string");
  assert.ok(rootPlugin.repository.url.startsWith("https://"));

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

  // Zero CJK in all pure-English repo files (including modular sidecar UI files)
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
    "sidecars/handoff/ui/template.html",
    "sidecars/handoff/ui/styles.css",
    "sidecars/handoff/ui/state.js",
    "sidecars/handoff/ui/settings.js",
    "sidecars/handoff/ui/prompt.js",
    "sidecars/handoff/ui/history.js",
    "sidecars/handoff/ui/monitor.js",
    "CONTRIBUTING.md",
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

  // Sidecar modular UI data-i18n*, t('...'), and monitor.cat.* keys exist in both en.json & zh.json
  const uiI18nFiles = [
    "sidecars/handoff/ui/template.html",
    "sidecars/handoff/ui/state.js",
    "sidecars/handoff/ui/settings.js",
    "sidecars/handoff/ui/prompt.js",
    "sidecars/handoff/ui/history.js",
    "sidecars/handoff/ui/monitor.js",
  ];
  const uiKeys = new Set();
  for (const rel of uiI18nFiles) {
    const uiText = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const m of uiText.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) uiKeys.add(m[1]);
    for (const m of uiText.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) uiKeys.add(m[1]);
    for (const m of uiText.matchAll(/monitor\.cat\.[a-z_]+/g)) uiKeys.add(m[0]);
  }
  assert.ok(uiKeys.size > 0);
  for (const k of uiKeys) {
    assert.ok(k in sidecarEn, `Missing sidecar en.json key referenced in UI: ${k}`);
    assert.ok(k in sidecarZh, `Missing sidecar zh.json key referenced in UI: ${k}`);
  }

  const jsFiles = [
    "lib/paths.mjs",
    "lib/file-lock.mjs",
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
    "scripts/subagent-relay.mjs",
    "scripts/install.mjs",
    "scripts/sync-locales.mjs",
    "sidecars/handoff/main.mjs",
    "sidecars/handoff/handlers.mjs",
    "sidecars/handoff/ui/state.js",
    "sidecars/handoff/ui/settings.js",
    "sidecars/handoff/ui/prompt.js",
    "sidecars/handoff/ui/history.js",
    "sidecars/handoff/ui/monitor.js",
    "tests/run-tests.mjs",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }

  // Render assembled Sidecar HTML and compile its inline script via vm.Script
  const renderedHtml = renderSidecarHtml({ language: "en", dict: sidecarEn });
  assert.ok(renderedHtml.includes('<html lang="en">'));
  assert.ok(renderedHtml.includes("window.__AUTO_HANDOFF_I18N__"));
  assert.equal(renderedHtml.includes("/*__AUTO_HANDOFF_STYLES__*/"), false);
  assert.equal(renderedHtml.includes("/*__AUTO_HANDOFF_I18N_BOOTSTRAP__*/"), false);
  assert.equal(renderedHtml.includes("/*__AUTO_HANDOFF_SCRIPTS__*/"), false);
  assert.equal(/[\u4e00-\u9fff]/.test(renderedHtml), false, "Unexpected CJK in rendered EN HTML");

  const scripts = [...renderedHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((code) => code.trim().length > 0);
  assert.ok(scripts.length >= 1);
  for (const code of scripts) {
    new vm.Script(code, { filename: "sidecars/handoff/rendered.html" });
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

async function testFileLock() {
  const tmpDir = makeTempDir("ah-lock-");
  try {
    const targetFile = path.join(tmpDir, "data.json");
    const lockPath = `${targetFile}.lock`;

    // 1) Normal lock & release on success and error
    const val = withFileLock(targetFile, () => {
      assert.equal(fs.existsSync(lockPath), true);
      return 42;
    });
    assert.equal(val, 42);
    assert.equal(fs.existsSync(lockPath), false);

    assert.throws(
      () =>
        withFileLock(targetFile, () => {
          assert.equal(fs.existsSync(lockPath), true);
          throw new Error("inner boom");
        }),
      /inner boom/
    );
    assert.equal(fs.existsSync(lockPath), false);

    // Async lock release
    const asyncVal = await withFileLock(targetFile, async () => {
      assert.equal(fs.existsSync(lockPath), true);
      await Promise.resolve();
      return "async-ok";
    });
    assert.equal(asyncVal, "async-ok");
    assert.equal(fs.existsSync(lockPath), false);

    // 2) Stale lock recovery based on mtimeMs > staleMs
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999 }), "utf8");
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, past, past);
    const recovered = withFileLock(
      targetFile,
      () => "stale-recovered",
      { staleMs: 500, timeoutMs: 200, retryDelayMs: 10 }
    );
    assert.equal(recovered, "stale-recovered");
    assert.equal(fs.existsSync(lockPath), false);

    // 3) Active lock contention: strict throws, fail-open executes without deleting holder lock
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 12345 }), "utf8");
    let strictRan = false;
    assert.throws(
      () =>
        withFileLock(
          targetFile,
          () => {
            strictRan = true;
          },
          { strict: true, staleMs: 30_000, timeoutMs: 60, retryDelayMs: 10 }
        ),
      (err) => err && (err.code === "EEXIST" || /lock/i.test(err.message))
    );
    assert.equal(strictRan, false);
    assert.equal(fs.existsSync(lockPath), true);

    const failOpenRes = withFileLock(
      targetFile,
      () => "fail-open-ok",
      { strict: false, staleMs: 30_000, timeoutMs: 60, retryDelayMs: 10 }
    );
    assert.equal(failOpenRes, "fail-open-ok");
    assert.equal(fs.existsSync(lockPath), true);
    fs.unlinkSync(lockPath);

    // 4) updateJsonLocked with seedFromPath & zero leftover lock/tmp files
    const seedPath = path.join(tmpDir, "legacy.json");
    const lockedDest = path.join(tmpDir, "state.json");
    writeJsonAtomic(seedPath, { existing: 1, count: 2 });

    const seededRes = updateJsonLocked(
      lockedDest,
      (cur) => {
        cur.count += 5;
        cur.added = true;
        return cur;
      },
      {},
      { seedFromPath: seedPath }
    );
    assert.deepEqual(seededRes, { existing: 1, count: 7, added: true });
    assert.deepEqual(readJsonSafe(lockedDest, {}), { existing: 1, count: 7, added: true });
    assert.deepEqual(readJsonSafe(seedPath, {}), { existing: 1, count: 2 });

    const fallbackObj = { unchanged: true };
    fs.writeFileSync(path.join(tmpDir, "corrupt.json"), "{bad", "utf8");
    assert.deepEqual(readJsonSafe(path.join(tmpDir, "corrupt.json"), fallbackObj), fallbackObj);

    const remainingEntries = fs.readdirSync(tmpDir);
    assert.equal(remainingEntries.some((n) => n.endsWith(".lock") || n.endsWith(".tmp")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testDecoupledPathsMigrationAndAppDirs() {
  const tmpRoot = makeTempDir("ah-v21-paths-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  const customDataDir = path.join(tmpRoot, "custom-data");
  try {
    // 1) Default decoupled paths under <ANTIGRAVITY_GEMINI_DIR>/auto-handoff
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined,
        ANTIGRAVITY_CLI: undefined,
      },
      async () => {
        const expectedBase = path.join(fakeGemini, "auto-handoff");
        assert.equal(getConfigPath(), path.join(expectedBase, "config.json"));
        assert.equal(getStatePath(), path.join(expectedBase, "state.json"));
        assert.equal(getDataDir(), path.join(expectedBase, "data"));
        assert.equal(getModelCatalogPath(), path.join(expectedBase, "data", "model-catalog.json"));

        // 2) subagentMode defaults to "codex_relay" and synchronizes legacy skipSubagents
        assert.equal(DEFAULT_CONFIG.subagentMode, "codex_relay");
        assert.equal(DEFAULT_CONFIG.skipSubagents, false);
        assert.equal(normalizeConfig({}).subagentMode, "codex_relay");
        assert.equal(normalizeConfig({}).skipSubagents, false);
        assert.equal(normalizeConfig({ skipSubagents: true }).subagentMode, "skip");
        assert.equal(normalizeConfig({ skipSubagents: true }).skipSubagents, true);
        assert.equal(normalizeConfig({ skipSubagents: false }).subagentMode, "standard");
        assert.equal(normalizeConfig({ skipSubagents: false }).skipSubagents, false);
        assert.equal(normalizeConfig({ subagentMode: "invalid" }).subagentMode, "codex_relay");
        const writtenSkip = writeConfig({ skipSubagents: true });
        assert.equal(writtenSkip.subagentMode, "skip");
        assert.equal(writtenSkip.skipSubagents, true);
        const writtenRelay = writeConfig({ subagentMode: "codex_relay" });
        assert.equal(writtenRelay.subagentMode, "codex_relay");
        assert.equal(writtenRelay.skipSubagents, false);
        assert.equal(readConfig().subagentMode, "codex_relay");

        // 3) antigravity-ide discovery & inference
        assert.deepEqual(getAppDirs(), ["antigravity", "antigravity-cli", "antigravity-ide"]);
        process.env.ANTIGRAVITY_CLI = "1";
        assert.deepEqual(getAppDirs(), ["antigravity-cli", "antigravity", "antigravity-ide"]);
        delete process.env.ANTIGRAVITY_CLI;

        assert.equal(
          inferAppDirFromPath("C:\\Users\\demo\\.gemini\\antigravity-ide\\conversations\\abc.db"),
          "antigravity-ide"
        );
        assert.equal(
          inferAppDirFromPath("/home/demo/.gemini/antigravity-cli/brain/abc/.system_generated/logs"),
          "antigravity-cli"
        );
        assert.equal(
          inferAppDirFromPath("/home/demo/.gemini/antigravity/conversations/abc.db"),
          "antigravity"
        );

        const ideConvId = "12121212-3434-5656-7878-909090909090";
        const ideLogs = path.join(fakeGemini, "antigravity-ide", "brain", ideConvId, ".system_generated", "logs");
        fs.mkdirSync(ideLogs, { recursive: true });
        fs.writeFileSync(path.join(ideLogs, "transcript.jsonl"), "{}\n", "utf8");
        const ideTr = findTranscriptPaths(ideConvId);
        assert.equal(ideTr.exists, true);
        assert.equal(ideTr.appDir, "antigravity-ide");
      }
    );

    // 4) AUTO_HANDOFF_DATA_DIR override
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: customDataDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined,
      },
      async () => {
        assert.equal(getConfigPath(), path.join(customDataDir, "config.json"));
        assert.equal(getStatePath(), path.join(customDataDir, "state.json"));
        assert.equal(getDataDir(), path.join(customDataDir, "data"));
        assert.equal(getModelCatalogPath(), path.join(customDataDir, "data", "model-catalog.json"));
      }
    );

    // 5) syncStaticLocaleFiles skips .git repo by default and writes with { allowGitRepo: true }
    const gitRepoTmp = path.join(tmpRoot, "git-repo");
    fs.mkdirSync(path.join(gitRepoTmp, ".git"), { recursive: true });
    fs.mkdirSync(path.join(gitRepoTmp, "locales", "en"), { recursive: true });
    fs.mkdirSync(path.join(gitRepoTmp, "rules"), { recursive: true });
    fs.mkdirSync(path.join(gitRepoTmp, "skills", "handoff"), { recursive: true });
    fs.writeFileSync(path.join(gitRepoTmp, "locales", "en", "plugin.json"), '{"name":"synced-en"}\n', "utf8");
    fs.writeFileSync(path.join(gitRepoTmp, "locales", "en", "AGENTS.md"), "# Synced Rules\n", "utf8");
    fs.writeFileSync(path.join(gitRepoTmp, "locales", "en", "SKILL.md"), "# Synced Skill\n", "utf8");
    fs.writeFileSync(path.join(gitRepoTmp, "plugin.json"), '{"name":"old"}\n', "utf8");

    const skippedRes = syncStaticLocaleFiles(gitRepoTmp, "en");
    assert.deepEqual(skippedRes, {
      language: "en",
      synced: false,
      skipped: true,
      reason: "git-repo",
      files: [],
    });
    assert.equal(fs.readFileSync(path.join(gitRepoTmp, "plugin.json"), "utf8"), '{"name":"old"}\n');

    const forcedRes = syncStaticLocaleFiles(gitRepoTmp, "en", { allowGitRepo: true });
    assert.equal(forcedRes.synced, true);
    assert.equal(forcedRes.files.length, 3);
    assert.equal(fs.readFileSync(path.join(gitRepoTmp, "plugin.json"), "utf8"), '{"name":"synced-en"}\n');
    assert.equal(fs.readFileSync(path.join(gitRepoTmp, "rules", "AGENTS.md"), "utf8"), "# Synced Rules\n");
    assert.equal(fs.readFileSync(path.join(gitRepoTmp, "skills", "handoff", "SKILL.md"), "utf8"), "# Synced Skill\n");

    assert.equal(parseLangArg([]), "en");
    assert.equal(parseLangArg(["--lang", "zh"]), "zh");
    assert.equal(parseLangArg(["--lang=zh"]), "zh");
    const syncHelp = await runSubprocess(path.join(ROOT, "scripts", "sync-locales.mjs"), {
      args: ["--help"],
    });
    assert.equal(syncHelp.code, 0);
    assert.ok(syncHelp.stdout.includes("Sync static locale files"));

    // 6) installPlugin migrates <targetDir>/config.json -> <geminiDir>/auto-handoff/config.json on standard global dir
    const migGemini = path.join(tmpRoot, "mig-gemini");
    const stdTarget = path.join(migGemini, "config", "plugins", "auto-handoff");
    const userConfigPath = path.join(migGemini, "auto-handoff", "config.json");
    fs.mkdirSync(stdTarget, { recursive: true });
    writeJsonAtomic(path.join(stdTarget, "config.json"), {
      language: "en",
      mode: "continue",
      thresholdMode: "budget_ratio",
      softBudgetRatio: 0.87,
      budgetRatio: 0.93,
      fixedSoftThresholdTokens: 301176,
      fixedThresholdTokens: 320000,
      handoffOnCompacted: false,
      seamlessMode: true,
      autoArchivePrevious: false,
    });

    const migRes = installPlugin({
      targetDir: stdTarget,
      env: { ANTIGRAVITY_GEMINI_DIR: migGemini },
      lang: "zh",
    });
    assert.equal(migRes.configPath, path.resolve(userConfigPath));
    assert.ok(fs.existsSync(userConfigPath));
    const migratedCfg = JSON.parse(fs.readFileSync(userConfigPath, "utf8"));
    assert.equal(migratedCfg.language, "zh");
    assert.equal(migratedCfg.softBudgetRatio, 0.87);
    assert.equal(migratedCfg.budgetRatio, 0.93);
    assert.equal(migratedCfg.fixedSoftThresholdTokens, 301176);
    assert.equal(migratedCfg.fixedThresholdTokens, 320000);
    assert.equal(migratedCfg.handoffOnCompacted, false);
    assert.equal(migratedCfg.seamlessMode, true);
    assert.equal(migratedCfg.autoArchivePrevious, false);
    assert.equal(migratedCfg.subagentMode, "codex_relay");
    assert.equal(migratedCfg.skipSubagents, false);

    // Custom --target remains completely isolated from <geminiDir>/auto-handoff/config.json
    const customTarget = path.join(tmpRoot, "custom-plugin-target");
    installPlugin({
      targetDir: customTarget,
      env: { ANTIGRAVITY_GEMINI_DIR: migGemini },
      lang: "en",
    });
    const customCfg = JSON.parse(fs.readFileSync(path.join(customTarget, "config.json"), "utf8"));
    assert.equal(customCfg.language, "en");
    const stillZhUserCfg = JSON.parse(fs.readFileSync(userConfigPath, "utf8"));
    assert.equal(stillZhUserCfg.language, "zh");
    assert.equal(stillZhUserCfg.softBudgetRatio, 0.87);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testSubagentGuardCatalogAndCliWording() {
  const tmpRoot = makeTempDir("ah-subagent-");
  try {
    // 1) buildSystemMessage remind_only omits side-panel button instruction in CLI mode (en & zh)
    const baseReport = {
      model: "Claude Opus 5.5 (Medium)",
      model_id: "claude-opus-5-5-medium",
      request_budget_tokens: 840000,
      limit_tokens: 1000000,
      used_tokens: 770000,
      compacted: false,
      app_dir: "antigravity",
    };
    const dummyResolved = {
      softThreshold: 672000,
      threshold: 756000,
      hasSoftZone: true,
      source: "budget_ratio",
      language: "en",
    };
    const promptEn = getActivePromptInfo({ language: "en" });
    const promptZh = getActivePromptInfo({ language: "zh" });

    const cliRemindByFlagEn = buildSystemMessage({
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: baseReport,
      resolved: dummyResolved,
      config: { ...DEFAULT_CONFIG, language: "en", mode: "remind_only" },
      triggerReason: "threshold",
      triggerLevel: "hard",
      promptInfo: promptEn,
      transcriptPath: "/tmp/transcript.jsonl",
      handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
      isCli: true,
    });
    assert.ok(cliRemindByFlagEn.includes("/handoff"));
    assert.equal(cliRemindByFlagEn.includes("side-panel"), false);

    const cliRemindByAppDirEn = buildSystemMessage({
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: { ...baseReport, app_dir: "antigravity-cli" },
      resolved: dummyResolved,
      config: { ...DEFAULT_CONFIG, language: "en", mode: "remind_only" },
      triggerReason: "threshold",
      triggerLevel: "hard",
      promptInfo: promptEn,
      transcriptPath: "/tmp/transcript.jsonl",
      handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
    });
    assert.ok(cliRemindByAppDirEn.includes("/handoff"));
    assert.equal(cliRemindByAppDirEn.includes("side-panel"), false);

    const cliRemindZh = buildSystemMessage({
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: { ...baseReport, app_dir: "antigravity-cli" },
      resolved: { ...dummyResolved, language: "zh" },
      config: { ...DEFAULT_CONFIG, language: "zh", mode: "remind_only" },
      triggerReason: "soft_threshold",
      triggerLevel: "soft",
      promptInfo: promptZh,
      transcriptPath: "/tmp/transcript.jsonl",
      handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
    });
    assert.ok(cliRemindZh.includes("/handoff"));
    assert.equal(cliRemindZh.includes("侧边栏"), false);

    const guiRemindEn = buildSystemMessage({
      conversationId: "11111111-1111-1111-1111-111111111111",
      report: baseReport,
      resolved: dummyResolved,
      config: { ...DEFAULT_CONFIG, language: "en", mode: "remind_only" },
      triggerReason: "threshold",
      triggerLevel: "hard",
      promptInfo: promptEn,
      transcriptPath: "/tmp/transcript.jsonl",
      handoffScriptPath: path.join(ROOT, "scripts", "handoff.mjs"),
      isCli: false,
    });
    assert.ok(guiRemindEn.includes("side-panel"));

    // 2) generateContextReport auto-loads findExistingModelCatalogPath() when modelCatalogPath is omitted
    const catGemini = path.join(tmpRoot, "cat-gemini");
    const catConvId = "abababab-1111-2222-3333-444444444444";
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: catGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined,
      },
      async () => {
        const catalogPath = getModelCatalogPath();
        writeJsonAtomic(catalogPath, {
          "custom-catalog-slug": {
            maxTokens: 555000,
            displayName: "Custom Catalog Model",
          },
        });
        assert.equal(findExistingModelCatalogPath(), catalogPath);

        const logsDir = path.join(catGemini, "antigravity", "brain", catConvId, ".system_generated", "logs");
        fs.mkdirSync(logsDir, { recursive: true });
        fs.writeFileSync(
          path.join(logsDir, "transcript.jsonl"),
          [
            JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Catalog check ".repeat(10) }),
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              model: "custom-catalog-slug",
              output_tokens: 1200,
              content: "Done",
            }),
          ].join("\n") + "\n",
          "utf8"
        );

        const autoCatReport = await generateContextReport({ conversationId: catConvId });
        assert.equal(autoCatReport.error, undefined);
        assert.equal(autoCatReport.limit_tokens, 555000);
        assert.equal(autoCatReport.model, "Custom Catalog Model");
      }
    );

    // 3) Synthetic SQLite DB subagent detection & hooks/check-threshold.js integration (Node 20 safe)
    const sqlite = await import("node:sqlite").catch(() => null);
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      const { DatabaseSync } = sqlite;
      const subGemini = path.join(tmpRoot, "sub-gemini");
      const convDir = path.join(subGemini, "antigravity", "conversations");
      fs.mkdirSync(convDir, { recursive: true });

      const buildDb = (convId, metaBlob) => {
        const dbFile = path.join(convDir, `${convId}.db`);
        const db = new DatabaseSync(dbFile);
        db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)");
        db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
        db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");

        const chatItem = Buffer.concat([pbStr(1, "0: USER_INPUT"), pbInt(3, 5000)]);
        const grp7 = Buffer.concat([pbInt(2, 7), pbInt(4, 5000), pbBytes(5, chatItem)]);
        const genBlob = pbBytes(1, pbBytes(9, pbBytes(10, pbBytes(3, pbBytes(1, grp7)))));
        db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, genBlob);
        db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
          0, 14, 3, Buffer.alloc(0), Buffer.alloc(0)
        );
        if (metaBlob) {
          db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(metaBlob);
        }
        db.close();
        return dbFile;
      };

      const rootId = "10000000-1111-2222-3333-444444444444";
      const parentId = "20000000-1111-2222-3333-444444444444";

      const subCases = [
        { id: "30000001-1111-2222-3333-444444444444", blob: pbStr(4, "subagent-flag") },
        { id: "30000002-1111-2222-3333-444444444444", blob: pbStr(5, parentId), expectParent: parentId },
        { id: "30000003-1111-2222-3333-444444444444", blob: pbStr(6, rootId), expectRoot: rootId },
        { id: "30000004-1111-2222-3333-444444444444", blob: pbStr(8, "subagent-role") },
        { id: "30000005-1111-2222-3333-444444444444", blob: pbInt(17, 2), expectDepth: 2 },
      ];

      await withEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: subGemini,
          AUTO_HANDOFF_DATA_DIR: undefined,
        },
        async () => {
          for (const sc of subCases) {
            const dbPath = buildDb(sc.id, sc.blob);
            const meta = await inspectConversationMeta(dbPath, sc.id);
            assert.equal(meta.available, true);
            assert.equal(meta.isSubagent, true);
            if (sc.expectParent) assert.equal(meta.parentConversationId, sc.expectParent);
            if (sc.expectRoot) assert.equal(meta.rootConversationId, sc.expectRoot);
            if (sc.expectDepth) assert.equal(meta.subagentDepth, sc.expectDepth);

            const viaId = await inspectConversationSubagent(sc.id);
            assert.equal(viaId.isSubagent, true);
            const rep = await generateContextReport({ conversationId: sc.id });
            assert.equal(rep.is_subagent, true);
          }

          // Main session (root === convId, depth === 0)
          const mainDb = buildDb(rootId, Buffer.concat([pbStr(6, rootId), pbInt(17, 0)]));
          const mainMeta = await inspectConversationMeta(mainDb, rootId);
          assert.equal(mainMeta.available, true);
          assert.equal(mainMeta.isSubagent, false);
          assert.equal(mainMeta.rootConversationId, rootId);
          assert.equal((await inspectConversationSubagent(rootId)).isSubagent, false);
          assert.equal((await generateContextReport({ conversationId: rootId })).is_subagent, false);

          const subId = subCases[1].id;
          const hookScript = path.join(ROOT, "hooks", "check-threshold.js");

          // Unit checks for resolveEffectiveSubagentMode & buildSubagentRelayMessage
          assert.equal(resolveEffectiveSubagentMode({}, {}), "codex_relay");
          assert.equal(
            resolveEffectiveSubagentMode({ subagentMode: "codex_relay" }, { AUTO_HANDOFF_SUBAGENT_MODE: "skip" }),
            "skip"
          );
          assert.equal(
            resolveEffectiveSubagentMode({ subagentMode: "codex_relay" }, { AUTO_HANDOFF_ALLOW_SUBAGENTS: "1" }),
            "standard"
          );
          const relayMsgEn = buildSubagentRelayMessage({
            conversationId: subId,
            parentConversationId: rootId,
            report: { model: "Claude Opus", used_tokens: 150000, request_budget_tokens: 200000, limit_tokens: 250000 },
            resolved: { threshold: 140000, softThreshold: 120000, hasSoftZone: true, source: "request_budget_tokens" },
            config: { language: "en", mode: "continue" },
            triggerReason: "threshold",
            triggerLevel: "hard",
            transcriptPath: "/tmp/transcript.jsonl",
            relayScriptPath: path.join(ROOT, "scripts", "subagent-relay.mjs"),
          });
          assert.ok(relayMsgEn.includes("[AUTO_HANDOFF_SUBAGENT_RELAY]"));
          assert.ok(relayMsgEn.includes("[SUBAGENT_RELAY_REQUIRED]"));
          assert.ok(relayMsgEn.includes(`AUTO_HANDOFF_SUBAGENT_RELAY prev=${subId} owner=${rootId}`));
          assert.equal(/[\u4e00-\u9fff]/.test(relayMsgEn), false);

          const relaySoftZh = buildSubagentRelayMessage({
            conversationId: subId,
            parentConversationId: rootId,
            report: { model: "Gemini 4", used_tokens: 125000, request_budget_tokens: 200000, limit_tokens: 1048576 },
            resolved: { threshold: 140000, softThreshold: 120000, hasSoftZone: true, source: "request_budget_tokens" },
            config: { language: "zh", mode: "continue" },
            triggerReason: "soft_threshold",
            triggerLevel: "soft",
            transcriptPath: "/tmp/transcript.jsonl",
            relayScriptPath: path.join(ROOT, "scripts", "subagent-relay.mjs"),
          });
          assert.ok(relaySoftZh.includes("[AUTO_HANDOFF_SUBAGENT_ADVISORY]"));
          assert.ok(relaySoftZh.includes("[SUBAGENT_RELAY_REQUIRED]"));

          // Default subagentMode: "codex_relay" triggers Codex relay on PreInvocation (not CreateConversation)
          const relayRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: subId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
            },
          });
          assert.equal(relayRes.code, 0);
          const relayOut = JSON.parse(relayRes.stdout);
          assert.equal(relayOut.injectSteps.length, 1);
          const relayInjected = relayOut.injectSteps[0].systemMessage.systemMessage;
          assert.ok(relayInjected.includes("[AUTO_HANDOFF_SUBAGENT_RELAY]"));
          assert.ok(relayInjected.includes("[SUBAGENT_RELAY_REQUIRED]"));
          assert.ok(relayInjected.includes(`prev=${subId} owner=${parentId}`));
          assert.ok(relayInjected.includes("subagent-relay.mjs"));
          assert.equal(
            relayInjected.includes("scripts/handoff.mjs") ||
              relayInjected.includes("scripts\\handoff.mjs"),
            false
          );
          const relayStateSaved = readJsonSafe(getStatePath(), {});
          assert.equal(relayStateSaved[subId]?.kind, "subagent");
          assert.equal(relayStateSaved[subId]?.ownerConversationId, parentId);
          fs.unlinkSync(getStatePath());

          // Stop hook under codex_relay returns {} (never forces a finished subagent to loop)
          const relayStopRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({
              hookEventName: "Stop",
              terminationReason: "NO_TOOL_CALL",
              conversationId: subId,
            }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
            },
          });
          assert.equal(relayStopRes.code, 0);
          assert.deepEqual(JSON.parse(relayStopRes.stdout), {});

          // subagentMode: "skip" (or AUTO_HANDOFF_SUBAGENT_MODE=skip) returns {} on subagent DB
          const skipEnvRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: subId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
              AUTO_HANDOFF_SUBAGENT_MODE: "skip",
            },
          });
          assert.equal(skipEnvRes.code, 0);
          assert.deepEqual(JSON.parse(skipEnvRes.stdout), {});

          writeConfig({ subagentMode: "skip" });
          const skipCfgRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: subId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
            },
          });
          assert.equal(skipCfgRes.code, 0);
          assert.deepEqual(JSON.parse(skipCfgRes.stdout), {});

          // AUTO_HANDOFF_ALLOW_SUBAGENTS=1 switches to standard triggering on subagent DB
          const allowEnvRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: subId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
              AUTO_HANDOFF_ALLOW_SUBAGENTS: "1",
              AUTO_HANDOFF_DRY_RUN: "1",
            },
          });
          assert.equal(allowEnvRes.code, 0);
          const allowEnvMsg = JSON.parse(allowEnvRes.stdout).injectSteps[0].systemMessage.systemMessage;
          assert.ok(allowEnvMsg.includes("[AUTO_HANDOFF_TRIGGERED]"));

          // config subagentMode: "standard" also allows standard triggering on subagent DB
          writeConfig({ subagentMode: "standard" });
          const allowCfgRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: subId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
              AUTO_HANDOFF_DRY_RUN: "1",
            },
          });
          assert.equal(allowCfgRes.code, 0);
          assert.ok(
            JSON.parse(allowCfgRes.stdout).injectSteps[0].systemMessage.systemMessage.includes(
              "[AUTO_HANDOFF_TRIGGERED]"
            )
          );
          writeConfig({ subagentMode: "codex_relay" });

          // AUTO_HANDOFF_DISABLE=1 returns {} and writes no state
          const statePath = getStatePath();
          if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
          const disabledRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: rootId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
              AUTO_HANDOFF_DISABLE: "1",
            },
          });
          assert.equal(disabledRes.code, 0);
          assert.deepEqual(JSON.parse(disabledRes.stdout), {});
          assert.equal(fs.existsSync(statePath), false);

          // Main DB triggers and persists <stateDir>/state.json cleanly via lock
          const mainRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: rootId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              AUTO_HANDOFF_DATA_DIR: undefined,
              AUTO_HANDOFF_THRESHOLD: "1000",
            },
          });
          assert.equal(mainRes.code, 0);
          assert.equal(JSON.parse(mainRes.stdout).injectSteps.length, 1);
          assert.equal(fs.existsSync(statePath), true);
          assert.equal(fs.existsSync(`${statePath}.lock`), false);
          const savedState = readJsonSafe(statePath, {});
          assert.equal(savedState[rootId]?.lastTokens, 5000);
        }
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testGuardTranscriptExpanded() {
  const logsCwd = "/home/user/.gemini/antigravity/brain/11111111-1111-1111-1111-111111111111/.system_generated/logs";
  const unrelatedCwd = "/home/user/workspace/my-project";

  for (const rel of ["transcript.jsonl", "./transcript.jsonl", "transcript_full.jsonl"]) {
    assert.equal(
      inspectToolCall({
        cwd: logsCwd,
        toolCall: { name: "read_file", args: { Path: rel } },
      }).decision,
      "deny",
      `Expected deny inside logs cwd for ${rel}`
    );
    assert.equal(
      inspectToolCall({
        cwd: unrelatedCwd,
        toolCall: { name: "read_file", args: { Path: rel } },
      }).decision,
      "allow",
      `Expected allow outside logs cwd for ${rel}`
    );
  }

  for (const cmd of [
    "[io.file]::ReadAllText('transcript.jsonl')",
    '[System.IO.File]::ReadAllLines("transcript_full.jsonl")',
    "findstr secret transcript.jsonl",
    "cp transcript.jsonl /tmp/x",
    "Copy-Item transcript.jsonl x",
  ]) {
    assert.equal(
      inspectToolCall({
        toolCall: { name: "run_command", args: { CommandLine: cmd } },
      }).decision,
      "deny",
      `Expected deny for command: ${cmd}`
    );
  }
}

async function testHistoryIndexV2AndSeamlessLineage() {
  const tmpRoot = makeTempDir("ah-v21-idx-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  try {
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        // 1) Seamless parent link extraction from <!-- AUTO_HANDOFF_SEAMLESS prev=<uuid> without chains.json
        const seamlessParent = "aaaa1111-2222-3333-4444-555555555555";
        const seamlessChild = "bbbb1111-2222-3333-4444-555555555555";
        const childLogs = path.join(fakeGemini, "antigravity", "brain", seamlessChild, ".system_generated", "logs");
        fs.mkdirSync(childLogs, { recursive: true });
        fs.writeFileSync(
          path.join(childLogs, "transcript.jsonl"),
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            content: `<!-- AUTO_HANDOFF_SEAMLESS prev=${seamlessParent} transcript=/tmp/t.jsonl summary=/tmp/s.md -->\n[SEAMLESS_CONTINUATION_DIRECTIVES]`,
          }) + "\n",
          "utf8"
        );
        const seamlessChain = getChainForConversation(seamlessChild);
        assert.equal(seamlessChain.chainLength, 2);
        assert.equal(seamlessChain.chain[0].conversationId, seamlessParent);
        assert.equal(seamlessChain.chain[1].conversationId, seamlessChild);
        assert.equal(seamlessChain.chain[1].parentConversationId, seamlessParent);

        // 2) SQLite Schema v2 incremental indexing, orphan GC, 2-char CJK search & chat_only SQL pushdown (Node 20 safe)
        const sqlite = await import("node:sqlite").catch(() => null);
        if (sqlite && typeof sqlite.DatabaseSync === "function") {
          const { DatabaseSync } = sqlite;
          const dbPath = getHistoryIndexPath();
          const gen0Id = "cccc1111-2222-3333-4444-555555555555";
          const gen1Id = "dddd1111-2222-3333-4444-555555555555";

          const gen0Tr = path.join(fakeGemini, "antigravity", "brain", gen0Id, ".system_generated", "logs", "transcript.jsonl");
          const gen1Tr = path.join(fakeGemini, "antigravity", "brain", gen1Id, ".system_generated", "logs", "transcript.jsonl");
          fs.mkdirSync(path.dirname(gen0Tr), { recursive: true });
          fs.mkdirSync(path.dirname(gen1Tr), { recursive: true });

          // Write >= 512 bytes for gen0 transcript so head_sig covers stable prefix
          const initialLines = [];
          for (let i = 0; i < 8; i++) {
            initialLines.push(
              JSON.stringify({
                step_index: i,
                type: i === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
                created_at: `2026-11-27T01:00:0${i}Z`,
                content:
                  i === 2
                    ? "旧对话配置与模板初始化记录 " + "p".repeat(80)
                    : i === 0
                      ? "OLD_HEAD_UNIQUE_ZERO payload " + "a".repeat(80)
                      : `Initial line ${i} payload ` + "a".repeat(80),
              })
            );
          }
          fs.writeFileSync(gen0Tr, initialLines.join("\n") + "\n", "utf8");
          assert.ok(fs.statSync(gen0Tr).size >= 512);

          const node0 = {
            conversationId: gen0Id,
            url: `conversation://${gen0Id}`,
            title: "Gen 0",
            generation: 0,
            transcriptPath: gen0Tr,
            transcriptExists: true,
          };

          const firstSync = await syncIndexForNodes([node0], { dbPath });
          assert.equal(firstSync.ok, true);
          assert.equal(firstSync.updatedSources, 1);
          assert.equal(firstSync.incrementalUpdates, 0);

          const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
          assert.equal(Number(dbCheck.prepare("PRAGMA user_version").get().user_version), 2);
          dbCheck.close();

          // Unchanged file skips indexing
          const secondSync = await syncIndexForNodes([node0], { dbPath });
          assert.equal(secondSync.updatedSources, 0);
          assert.equal(secondSync.incrementalUpdates, 0);

          // Tail append triggers incrementalUpdates === 1
          fs.appendFileSync(
            gen0Tr,
            JSON.stringify({
              step_index: 8,
              type: "USER_INPUT",
              created_at: "2026-11-27T01:01:00Z",
              content: "TAIL_INCREMENTAL_TOKEN appended cleanly",
            }) + "\n",
            "utf8"
          );
          const incSync = await syncIndexForNodes([node0], { dbPath });
          assert.equal(incSync.updatedSources, 1);
          assert.equal(incSync.incrementalUpdates, 1);

          const tailSearch = await searchIndexedNodes({
            nodes: [node0],
            query: "TAIL_INCREMENTAL_TOKEN",
            dbPath,
          });
          assert.equal(tailSearch.engine, "sqlite-fts5");
          assert.equal(tailSearch.totalMatches, 1);
          assert.equal(tailSearch.matches[0].line, 9);

          // Modify head (<512B) -> triggers full re-index instead of incremental
          const rewrittenHead = fs
            .readFileSync(gen0Tr, "utf8")
            .replace("OLD_HEAD_UNIQUE_ZERO payload", "REWRITTEN_HEAD_TOKEN payload");
          fs.writeFileSync(gen0Tr, rewrittenHead, "utf8");
          const futureMtime = new Date(Date.now() + 2000);
          fs.utimesSync(gen0Tr, futureMtime, futureMtime);
          const headSync = await syncIndexForNodes([node0], { dbPath });
          assert.equal(headSync.updatedSources, 1);
          assert.equal(headSync.incrementalUpdates, 0);

          const oldHeadSearch = await searchIndexedNodes({
            nodes: [node0],
            query: "OLD_HEAD_UNIQUE_ZERO",
            dbPath,
          });
          assert.equal(oldHeadSearch.totalMatches, 0);
          const newHeadSearch = await searchIndexedNodes({
            nodes: [node0],
            query: "REWRITTEN_HEAD_TOKEN",
            dbPath,
          });
          assert.equal(newHeadSearch.totalMatches, 1);

          // Orphan GC removes rows when indexed file is deleted from disk
          const gen1Digest = getDigestPath(gen1Id);
          fs.mkdirSync(path.dirname(gen1Digest), { recursive: true });
          fs.writeFileSync(gen1Digest, "# Episode Digest\n## Sync\n配置 规范与 模板 验证\n", "utf8");
          fs.writeFileSync(
            gen1Tr,
            JSON.stringify({
              step_index: 0,
              type: "USER_INPUT",
              content: "这里检查 配置 和 模板 的最新状态",
            }) + "\n",
            "utf8"
          );
          const node1 = {
            conversationId: gen1Id,
            url: `conversation://${gen1Id}`,
            title: "Gen 1",
            generation: 1,
            transcriptPath: gen1Tr,
            digestPath: gen1Digest,
            transcriptExists: true,
            digestExists: true,
          };
          await syncIndexForNodes([node0, node1], { dbPath });

          // 2-char Chinese multi-term query ("配置 模板") prioritizes digest & newest generation
          const cjk2Search = await searchIndexedNodes({
            nodes: [node0, node1],
            query: "配置 模板",
            dbPath,
          });
          assert.equal(cjk2Search.engine, "sqlite-fts5");
          assert.ok(cjk2Search.totalMatches >= 3);
          assert.equal(cjk2Search.matches[0].docKind, "digest");
          assert.equal(cjk2Search.matches[0].conversationId, gen1Id);
          assert.equal(cjk2Search.matches[1].conversationId, gen1Id);

          // Delete gen1Tr on disk and sync -> orphan GC deletes gen1:transcript rows
          fs.unlinkSync(gen1Tr);
          await syncIndexForNodes([node0], { dbPath });
          const dbAfterGc = new DatabaseSync(dbPath, { readOnly: true });
          const remSrc = dbAfterGc
            .prepare("SELECT COUNT(*) AS cnt FROM indexed_sources WHERE source_key = ?")
            .get(`${gen1Id}:transcript`).cnt;
          const remDocs = dbAfterGc
            .prepare("SELECT COUNT(*) AS cnt FROM docs WHERE source_key = ?")
            .get(`${gen1Id}:transcript`).cnt;
          dbAfterGc.close();
          assert.equal(remSrc, 0);
          assert.equal(remDocs, 0);

          // types: "chat_only" SQL pushdown still finds line 1 USER_INPUT behind > 650 tool lines
          const pushConvId = "eeee1111-2222-3333-4444-555555555555";
          const pushTr = path.join(fakeGemini, "antigravity", "brain", pushConvId, ".system_generated", "logs", "transcript.jsonl");
          fs.mkdirSync(path.dirname(pushTr), { recursive: true });
          const pushLines = [
            JSON.stringify({
              step_index: 0,
              type: "USER_INPUT",
              content: "PUSHDOWN_NEEDLE user question",
            }),
          ];
          for (let i = 1; i <= 660; i++) {
            pushLines.push(
              JSON.stringify({
                step_index: i,
                type: "RUN_COMMAND",
                content: `PUSHDOWN_NEEDLE TOOL_ONLY_MARKER step ${i}`,
              })
            );
          }
          fs.writeFileSync(pushTr, pushLines.join("\n") + "\n", "utf8");
          const pushNode = {
            conversationId: pushConvId,
            url: `conversation://${pushConvId}`,
            title: "Pushdown",
            generation: 0,
            transcriptPath: pushTr,
            transcriptExists: true,
          };
          const chatPushRes = await searchIndexedNodes({
            nodes: [pushNode],
            query: "PUSHDOWN_NEEDLE",
            scope: "transcript",
            types: "chat_only",
            dbPath,
          });
          assert.equal(chatPushRes.engine, "sqlite-fts5");
          assert.equal(chatPushRes.totalMatches, 1);
          assert.equal(chatPushRes.matches[0].type, "USER_INPUT");
          assert.equal(chatPushRes.matches[0].line, 1);

          const toolSkipped = await searchIndexedNodes({
            nodes: [pushNode],
            query: "TOOL_ONLY_MARKER",
            scope: "transcript",
            types: "chat_only",
            dbPath,
          });
          assert.equal(toolSkipped.totalMatches, 0);
        }
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testHandoffEndToEndMockServer() {
  const tmpRoot = makeTempDir("ah-handoff-e2e-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  const oldIdA = "f0000001-1111-2222-3333-444444444444";
  const newIdA = "f0000002-1111-2222-3333-444444444444";
  const oldIdB = "f0000003-1111-2222-3333-444444444444";
  const newIdB = "f0000004-1111-2222-3333-444444444444";

  let scenario = "A";
  const requests = [];

  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, csrf: req.headers["x-antigravity-csrf-token"], body });

      if (req.url === "/product.v1.ConversationService/GetConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              annotations: { title: scenario === "A" ? "E2E Task A" : "E2E Task B", tags: ["demo"] },
              metadata: { projectId: "proj-e2e", environmentId: "env-e2e" },
            },
          })
        );
        return;
      }

      if (req.url === "/product.v1.ConversationService/CreateConversation") {
        if (scenario === "B" && body.model) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported model in scenario B" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            conversation: { id: scenario === "A" ? newIdA : newIdB },
          })
        );
        return;
      }

      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        if (scenario === "B") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "archive server failure" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({}));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const lsAddr = `http://127.0.0.1:${port}`;

    const seedSession = (convId, modelId) => {
      const brainDir = path.join(fakeGemini, "antigravity", "brain", convId);
      const logsDir = path.join(brainDir, ".system_generated", "logs");
      const scratchDir = path.join(brainDir, "scratch");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(scratchDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, "transcript.jsonl"),
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Build feature E2E" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: modelId, output_tokens: 900, content: "Implemented step 1" }),
        ].join("\n") + "\n",
        "utf8"
      );
      const summaryFile = path.join(scratchDir, "handoff_summary.md");
      fs.writeFileSync(
        summaryFile,
        [
          "# Handoff Summary",
          "Continue step 2 cleanly.",
          "",
          "<!-- EPISODE_DIGEST -->",
          "## Episode Notes",
          "- Verified mock RPC flow.",
        ].join("\n"),
        "utf8"
      );
      return summaryFile;
    };

    // Scenario A: model inheritance succeeds + --archive-previous succeeds
    const summaryA = seedSession(oldIdA, "claude-opus-5-5-medium");
    const runA = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: [
        "--conversation-id",
        oldIdA,
        "--summary-file",
        summaryA,
        "--lang",
        "en",
        "--archive-previous",
      ],
      env: {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: "mock-csrf-token",
      },
    });
    assert.equal(runA.code, 0, runA.stderr);
    const outA = JSON.parse(runA.stdout);
    assert.equal(outA.ok, true);
    assert.equal(outA.oldConversationId, oldIdA);
    assert.equal(outA.newConversationId, newIdA);
    assert.equal(outA.newTitle, "E2E Task A (Part 2)");
    assert.equal(outA.modelInherited, true);
    assert.equal(outA.model, "claude-opus-5-5-medium");
    assert.equal(outA.modelFallbackError, null);
    assert.equal(outA.previousArchived, true);
    assert.equal(outA.archiveError, null);
    assert.equal(outA.hasModelDigest, true);

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: fakeGemini, AUTO_HANDOFF_DATA_DIR: undefined },
      async () => {
        const chains = readJsonSafe(getChainsPath(), {});
        assert.ok(chains.nodes[oldIdA]);
        assert.ok(chains.nodes[newIdA]);
        assert.equal(chains.nodes[newIdA].parentId, oldIdA);

        const state = readJsonSafe(getStatePath(), {});
        assert.equal(state[oldIdA]?.nextConversationId, newIdA);
        assert.equal(state[newIdA]?.parentConversationId, oldIdA);

        const digestPath = getDigestPath(oldIdA);
        assert.equal(fs.existsSync(digestPath), true);
        assert.ok(fs.readFileSync(digestPath, "utf8").includes("Verified mock RPC flow."));
        assert.equal(fs.readFileSync(summaryA, "utf8").includes("EPISODE_DIGEST"), false);

        const sqlite = await import("node:sqlite").catch(() => null);
        if (sqlite && typeof sqlite.DatabaseSync === "function") {
          assert.equal(fs.existsSync(getHistoryIndexPath()), true);
        }
      }
    );

    // Scenario B: CreateConversation fails with model -> retries without model; UpdateConversation fails -> archiveError recorded
    scenario = "B";
    requests.length = 0;
    const summaryB = seedSession(oldIdB, "claude-opus-5-5-medium");
    const runB = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: [
        "--conversation-id",
        oldIdB,
        "--summary-file",
        summaryB,
        "--lang",
        "en",
        "--archive-previous",
      ],
      env: {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: "mock-csrf-token",
      },
    });
    assert.equal(runB.code, 0, runB.stderr);
    const outB = JSON.parse(runB.stdout);
    assert.equal(outB.ok, true);
    assert.equal(outB.newConversationId, newIdB);
    assert.equal(outB.modelInherited, false);
    assert.equal(outB.model, "default");
    assert.ok(typeof outB.modelFallbackError === "string" && outB.modelFallbackError.includes("400"));
    assert.equal(outB.previousArchived, false);
    assert.ok(typeof outB.archiveError === "string" && outB.archiveError.includes("500"));

    const createCalls = requests.filter((r) => r.url.endsWith("/CreateConversation"));
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0].body.model, "claude-opus-5-5-medium");
    assert.equal(createCalls[1].body.model, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testSidecarHandlers() {
  // 1) validateLocalRequest security & content-type checks
  assert.deepEqual(validateLocalRequest({}), { ok: true });
  assert.deepEqual(
    validateLocalRequest({
      headers: { host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321" },
    }),
    { ok: true }
  );
  assert.deepEqual(
    validateLocalRequest({
      headers: { host: "[::1]:4321", origin: "vscode-webview://panel-abc" },
    }),
    { ok: true }
  );
  assert.equal(
    validateLocalRequest({
      headers: { host: "127.0.0.1:4321", origin: "https://evil.example" },
    }).status,
    403
  );
  assert.equal(
    validateLocalRequest({
      headers: { host: "evil.example:4321", origin: "http://127.0.0.1:4321" },
    }).status,
    403
  );
  assert.equal(
    validateLocalRequest(
      { headers: { host: "localhost:4321", "content-type": "text/plain" } },
      { requireJson: true }
    ).status,
    415
  );

  // 2) Full handlers route integration against isolated temp state
  const tmpRoot = makeTempDir("ah-sidecar-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  const fakePluginRoot = path.join(tmpRoot, "plugin-root");
  fs.mkdirSync(fakePluginRoot, { recursive: true });
  const convA = "a1a1a1a1-1111-2222-3333-444444444444";
  const convB = "b2b2b2b2-1111-2222-3333-444444444444";

  try {
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        const logsA = path.join(fakeGemini, "antigravity", "brain", convA, ".system_generated", "logs");
        const logsB = path.join(fakeGemini, "antigravity", "brain", convB, ".system_generated", "logs");
        fs.mkdirSync(logsA, { recursive: true });
        fs.mkdirSync(logsB, { recursive: true });
        fs.writeFileSync(
          path.join(logsA, "transcript.jsonl"),
          [
            JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Sidecar SIDECAR_ALPHA_TOKEN query" }),
            JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "claude-opus-5-5-medium", output_tokens: 500, content: "Handled cleanly" }),
          ].join("\n") + "\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(logsB, "transcript.jsonl"),
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            content: `Continuation from conversation://${convA}`,
          }) + "\n",
          "utf8"
        );
        recordHandoffLink({
          oldId: convA,
          newId: convB,
          origTitle: "Sidecar Demo",
          newTitle: "Sidecar Demo (Part 2)",
        });

        const handlers = createSidecarHandlers({ pluginRoot: fakePluginRoot });
        const getReq = { headers: { host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321" } };
        const postReq = {
          headers: {
            host: "127.0.0.1:4321",
            origin: "http://127.0.0.1:4321",
            "content-type": "application/json",
          },
        };

        const homeRes = await handlers.home(getReq);
        assert.equal(homeRes.status, 200);
        assert.ok(homeRes.contentType.includes("text/html"));
        assert.ok(homeRes.body.includes("window.__AUTO_HANDOFF_I18N__"));
        assert.ok(homeRes.body.includes('id="cfg-subagent-mode"'));

        const badOriginHome = await handlers.home({
          headers: { host: "127.0.0.1:4321", origin: "https://evil.example" },
        });
        assert.equal(badOriginHome.status, 403);

        const i18nRes = await handlers.i18n({ lang: "zh" }, getReq);
        assert.equal(i18nRes.status, 200);
        const i18nData = JSON.parse(i18nRes.body);
        assert.equal(i18nData.language, "zh");
        assert.ok(i18nData.dict["tabs.monitor"]);

        const cfgRes = await handlers.getConfig({}, getReq);
        assert.equal(cfgRes.status, 200);
        const initCfg = JSON.parse(cfgRes.body);
        assert.equal(initCfg.subagentMode, "codex_relay");
        assert.equal(initCfg.skipSubagents, false);

        const badPostCfg = await handlers.postConfig(
          { language: "zh" },
          { headers: { host: "127.0.0.1:4321", "content-type": "text/plain" } }
        );
        assert.equal(badPostCfg.status, 415);

        const postCfgRes = await handlers.postConfig(
          { language: "zh", subagentMode: "skip", softBudgetRatio: 0.75 },
          postReq
        );
        assert.equal(postCfgRes.status, 200);
        const updatedCfg = JSON.parse(postCfgRes.body);
        assert.equal(updatedCfg.language, "zh");
        assert.equal(updatedCfg.subagentMode, "skip");
        assert.equal(updatedCfg.skipSubagents, true);
        assert.equal(updatedCfg.softBudgetRatio, 0.75);

        const resetRelayRes = await handlers.postConfig(
          { subagentMode: "codex_relay" },
          postReq
        );
        assert.equal(resetRelayRes.status, 200);
        assert.equal(JSON.parse(resetRelayRes.body).subagentMode, "codex_relay");
        assert.equal(JSON.parse(resetRelayRes.body).skipSubagents, false);

        const getPromptRes = await handlers.getPrompt({ conversationId: convB }, getReq);
        assert.equal(getPromptRes.status, 200);
        assert.equal(JSON.parse(getPromptRes.body).templates.length, 5);

        const emptyPromptRes = await handlers.postPrompt({ content: "   " }, postReq);
        assert.equal(emptyPromptRes.status, 400);

        const savedPromptRes = await handlers.postPrompt(
          {
            name: "Sidecar Custom",
            description: "Handler test",
            content: "# Custom\n- Keep anchor",
            setAsGlobal: true,
            conversationId: convB,
          },
          postReq
        );
        assert.equal(savedPromptRes.status, 200);
        const savedPromptData = JSON.parse(savedPromptRes.body);
        assert.ok(savedPromptData.savedId);

        const selRes = await handlers.selectPrompt(
          { scope: "conversation", templateId: "coding-strict", conversationId: convB },
          postReq
        );
        assert.equal(selRes.status, 200);
        assert.equal(JSON.parse(selRes.body).id, "coding-strict");

        const chainsRes = await handlers.chains({ conversationId: convB }, getReq);
        assert.equal(chainsRes.status, 200);
        const chainsData = JSON.parse(chainsRes.body);
        assert.equal(chainsData.currentChain.chainLength, 2);
        assert.equal(chainsData.allChains.totalChains, 1);

        const emptySearchRes = await handlers.historySearch({ conversationId: convA, query: "" }, getReq);
        assert.equal(emptySearchRes.status, 400);

        const searchRes = await handlers.historySearch(
          { conversationId: convB, scope: "chain", query: "SIDECAR_ALPHA_TOKEN" },
          getReq
        );
        assert.equal(searchRes.status, 200);
        assert.ok(JSON.parse(searchRes.body).totalMatches >= 1);

        const timelineRes = await handlers.historyTimeline(
          { conversationId: convB, scope: "chain", mode: "digests" },
          getReq
        );
        assert.equal(timelineRes.status, 200);
        assert.equal(JSON.parse(timelineRes.body).totalGenerations, 2);

        const sliceRes = await handlers.historySlice(
          { conversationId: convA, startLine: 1, endLine: 2, includeTools: "summary" },
          getReq
        );
        assert.equal(sliceRes.status, 200);
        assert.ok(JSON.parse(sliceRes.body).text.includes("SIDECAR_ALPHA_TOKEN"));
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testSubagentRelaySequenceAndCli() {
  const tmpRoot = makeTempDir("ah-subagent-relay-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  const ownerId = "99000000-1111-2222-3333-444444444444";
  const mainNextId = "99000001-1111-2222-3333-444444444444";
  const sub1Id = "99000011-1111-2222-3333-444444444444";
  const sub2Id = "99000012-1111-2222-3333-444444444444";
  const sub3Id = "99000013-1111-2222-3333-444444444444";

  try {
    const relayScript = path.join(ROOT, "scripts", "subagent-relay.mjs");
    const dryRes = await runSubprocess(relayScript, { args: ["--dry-run"] });
    assert.equal(dryRes.code, 0, dryRes.stderr);
    assert.equal(JSON.parse(dryRes.stdout).dryRun, true);

    const helpRes = await runSubprocess(relayScript, { args: ["--help"] });
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.ok(helpRes.stdout.includes("Antigravity Subagent Codex Relay Helper"));

    const hdr = buildSubagentRelayHeader({
      prevId: sub1Id,
      ownerId,
      summaryPath: "/tmp/sub-brief.md",
    });
    assert.ok(hdr.includes(`prev=${sub1Id}`));
    assert.ok(hdr.includes(`owner=${ownerId}`));

    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        const logs1 = path.join(fakeGemini, "antigravity", "brain", sub1Id, ".system_generated", "logs");
        const logs2 = path.join(fakeGemini, "antigravity", "brain", sub2Id, ".system_generated", "logs");
        const logs3 = path.join(fakeGemini, "antigravity", "brain", sub3Id, ".system_generated", "logs");
        fs.mkdirSync(logs1, { recursive: true });
        fs.mkdirSync(logs2, { recursive: true });
        fs.mkdirSync(logs3, { recursive: true });

        fs.writeFileSync(
          path.join(logs1, "transcript.jsonl"),
          [
            JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Audit subsystem SUBAGENT_RELAY_NEEDLE_ONE" }),
            JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "claude-opus-5-5-medium", output_tokens: 450, content: "Halfway audited" }),
          ].join("\n") + "\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(logs2, "transcript.jsonl"),
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            content: `${buildSubagentRelayHeader({ prevId: sub1Id, ownerId })}\nContinue task`,
          }) + "\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(logs3, "transcript.jsonl"),
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            content: `${buildSubagentRelayHeader({ prevId: sub2Id, ownerId })}\nFinish task`,
          }) + "\n",
          "utf8"
        );

        const summaryFile = path.join(tmpRoot, "sub1_brief.md");
        fs.writeFileSync(
          summaryFile,
          "# Codex Working Memory\n- Checked module A\n\n<!-- EPISODE_DIGEST -->\nDetailed subagent trajectory note\n",
          "utf8"
        );

        // Run CLI to checkpoint sub1 -> sub2
        const cliRes = await runSubprocess(relayScript, {
          args: [
            "--conversation-id",
            sub1Id,
            "--owner-id",
            ownerId,
            "--next-id",
            sub2Id,
            "--role",
            "Codebase Auditor",
            "--summary-file",
            summaryFile,
            "--lang",
            "en",
          ],
          env: {
            ANTIGRAVITY_GEMINI_DIR: fakeGemini,
            AUTO_HANDOFF_DATA_DIR: undefined,
          },
        });
        assert.equal(cliRes.code, 0, cliRes.stderr);
        const out = JSON.parse(cliRes.stdout);
        assert.equal(out.ok, true);
        assert.equal(out.kind, "subagent");
        assert.equal(out.ownerConversationId, ownerId);
        assert.equal(out.nextConversationId, sub2Id);
        assert.ok(fs.existsSync(out.digestPath));
        assert.equal(fs.readFileSync(summaryFile, "utf8").includes("<!-- EPISODE_DIGEST -->"), false);

        // Also record a main chain so mainChains vs subagentChains isolation is verified
        recordHandoffLink({
          oldId: ownerId,
          newId: mainNextId,
          origTitle: "Main Project",
          newTitle: "Main Project (Part 2)",
        });

        const all = listAllChains({ language: "en" });
        assert.equal(all.totalChains, 2);
        assert.equal(all.totalMainChains, 1);
        assert.equal(all.totalSubagentChains, 1);
        assert.equal(all.mainChains[0].rootId, ownerId);
        assert.equal(all.subagentChains[0].kind, "subagent");
        assert.equal(all.subagentChains[0].ownerConversationId, ownerId);
        assert.equal(all.subagentChains[0].length, 2);

        const subOnly = listAllChains({ kind: "subagent", language: "en" });
        assert.equal(subOnly.totalChains, 1);

        const mcpList = await listHandoffChain({ language: "en" });
        assert.ok(mcpList.compactText.includes("[Subagent"));
        assert.ok(mcpList.compactText.includes(ownerId.slice(0, 8)));

        // Record another relay link sub2 -> sub3 and test fallback lineage recovery without chains.json/state.json
        recordSubagentRelayLink({
          prevId: sub2Id,
          nextId: sub3Id,
          ownerId,
          role: "Codebase Auditor",
        });
        const fullSubChain = getChainForConversation(sub3Id);
        assert.equal(fullSubChain.chainLength, 3);

        // Wipe chains.json & state.json -> reconstruct sub1 -> sub2 -> sub3 cleanly from transcript header!
        fs.unlinkSync(getChainsPath());
        if (fs.existsSync(getStatePath())) fs.unlinkSync(getStatePath());
        const recovered = getChainForConversation(sub3Id);
        assert.equal(recovered.chainLength, 3);
        assert.equal(recovered.rootId, sub1Id);
        assert.equal(recovered.chain[1].kind, "subagent");
        assert.equal(recovered.chain[2].ownerConversationId, ownerId);
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const suites = [
    ["config & thresholds", testConfigAndThresholds],
    ["prompt loader", testPromptLoader],
    ["context report & fallback", testContextReportAndFallback],
    ["MCP search, slice & chain", testMcpSearchSliceAndChain],
    ["hooks, handoff & installer", testHooksAndHandoffScripts],
    ["file lock & atomic JSON", testFileLock],
    ["decoupled paths, migration & app dirs", testDecoupledPathsMigrationAndAppDirs],
    ["subagent guard, catalog & CLI wording", testSubagentGuardCatalogAndCliWording],
    ["subagent relay sequence & CLI", testSubagentRelaySequenceAndCli],
    ["guard transcript expanded", testGuardTranscriptExpanded],
    ["history index v2 & seamless lineage", testHistoryIndexV2AndSeamlessLineage],
    ["handoff end-to-end mock LS", testHandoffEndToEndMockServer],
    ["sidecar handlers integration", testSidecarHandlers],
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
