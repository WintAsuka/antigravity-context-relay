import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_CONFIG,
  normalizeLanguage,
  normalizeConfig,
  readConfig,
  writeConfig,
  resolveThreshold,
} from "../../lib/config.mjs";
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
} from "../../lib/prompt-loader.mjs";
import {
  generateContextReport,
  parseProtoMsg,
  parseProtoDurationMs,
  parseUsageFromGenMetadata,
  estimateApiCostUsd,
  collectTelemetryFromGenRows,
} from "../../lib/context-report.mjs";
import { recordHandoffLink } from "../../lib/chains.mjs";
import {
  findConversationDb,
  findTranscriptPaths,
  getAppDirs,
  getConfigPath,
  getDataDir,
  getLegacyAutoHandoffStateDir,
  getModelCatalogPath,
  getStatePath,
  inferAppDirFromPath,
  migrateLegacyUserStateDir,
} from "../../lib/paths.mjs";
import {
  readJsonSafe,
  updateJsonLocked,
  withFileLock,
  writeJsonAtomic,
} from "../../lib/file-lock.mjs";
import { syncStaticLocaleFiles } from "../../lib/i18n.mjs";
import { installPlugin } from "../../scripts/install.mjs";
import { parseLangArg } from "../../scripts/sync-locales.mjs";
import {
  ROOT,
  makeTempDir,
  withEnv,
  pbBytes,
  pbStr,
  pbInt,
  runSubprocess,
} from "../helpers.mjs";

export async function testConfigAndThresholds() {
  assert.equal(DEFAULT_CONFIG.language, "en");
  assert.equal(DEFAULT_CONFIG.mode, "continue");
  assert.equal(DEFAULT_CONFIG.thresholdMode, "budget_ratio");
  assert.equal(DEFAULT_CONFIG.softBudgetRatio, 0.8);
  assert.equal(DEFAULT_CONFIG.budgetRatio, 0.9);
  assert.equal(DEFAULT_CONFIG.fixedSoftThresholdTokens, 160000);
  assert.equal(DEFAULT_CONFIG.fixedThresholdTokens, 200000);
  assert.equal(DEFAULT_CONFIG.seamlessMode, false);
  assert.equal(DEFAULT_CONFIG.autoArchivePrevious, false);
  assert.equal(DEFAULT_CONFIG.handoffOnCompacted, false);
  assert.equal(normalizeConfig({}).handoffOnCompacted, false);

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

    // Dual env var priority: CONTEXT_RELAY_* overrides AUTO_HANDOFF_*, and AUTO_HANDOFF_* still works as fallback
    await withEnv(
      {
        CONTEXT_RELAY_THRESHOLD: undefined,
        AUTO_HANDOFF_THRESHOLD: "180000",
        CONTEXT_RELAY_SOFT_THRESHOLD: undefined,
        AUTO_HANDOFF_SOFT_THRESHOLD: "140000",
      },
      () => {
        const legacyEnvRes = resolveThreshold(sampleReport, DEFAULT_CONFIG);
        assert.equal(legacyEnvRes.threshold, 180000);
        assert.equal(legacyEnvRes.softThreshold, 140000);
      }
    );
    await withEnv(
      {
        CONTEXT_RELAY_THRESHOLD: "240000",
        AUTO_HANDOFF_THRESHOLD: "180000",
        CONTEXT_RELAY_SOFT_THRESHOLD: "190000",
        AUTO_HANDOFF_SOFT_THRESHOLD: "140000",
      },
      () => {
        const primaryEnvRes = resolveThreshold(sampleReport, DEFAULT_CONFIG);
        assert.equal(primaryEnvRes.threshold, 240000);
        assert.equal(primaryEnvRes.softThreshold, 190000);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function testPromptLoader() {
  const fakeGemini = makeTempDir("ah-prompt-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevCrDataDir = process.env.CONTEXT_RELAY_DATA_DIR;
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  const customPath = path.join(ROOT, "prompts", "custom.md");
  const hadCustomBefore = fs.existsSync(customPath);
  const backup = hadCustomBefore ? fs.readFileSync(customPath, "utf8") : "";

  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.CONTEXT_RELAY_DATA_DIR;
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
    if (prevCrDataDir === undefined) delete process.env.CONTEXT_RELAY_DATA_DIR;
    else process.env.CONTEXT_RELAY_DATA_DIR = prevCrDataDir;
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

export async function testContextReportAndFallback() {
  // 1) Synthetic transcript-only fallback test
  const fakeGemini = makeTempDir("ah-gemini-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevCrDataDir = process.env.CONTEXT_RELAY_DATA_DIR;
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.CONTEXT_RELAY_DATA_DIR;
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
    assert.equal(fbReport.telemetry, null);
    assert.equal(fbReport.quota, null);
    assert.ok(fbReport.used_tokens > 0);
    assert.ok(Array.isArray(fbReport.categories) && fbReport.categories.length >= 3);

    // 1b) Telemetry protobuf, cost estimation, and aggregation unit tests
    assert.equal(parseProtoDurationMs(null), null);
    assert.equal(parseProtoDurationMs(parseProtoMsg(Buffer.alloc(0))), null);
    assert.equal(
      parseProtoDurationMs(parseProtoMsg(Buffer.concat([pbInt(1, 2), pbInt(2, 500_000_000)]))),
      2500
    );
    assert.equal(parseUsageFromGenMetadata(null), null);
    assert.equal(
      parseUsageFromGenMetadata(parseProtoMsg(pbBytes(1, pbBytes(4, pbInt(2, 0))))),
      null
    );

    const buildGenMsg = ({
      slug = "claude-opus-4-6-thinking",
      uncached = 1000,
      output = 500,
      cacheCreate = 0,
      cacheRead = 9000,
      visibleOut = 300,
      thinking = 200,
      ttftSec = 1,
      ttftNanos = 500_000_000,
      durSec = 2,
      durNanos = 500_000_000,
    }) => {
      const usageParts = [
        pbInt(2, uncached),
        pbInt(3, output),
        pbInt(5, cacheRead),
        pbInt(9, visibleOut),
        pbInt(10, thinking),
      ];
      if (cacheCreate > 0) usageParts.push(pbInt(4, cacheCreate));
      const chatBuf = Buffer.concat([
        pbBytes(4, Buffer.concat(usageParts)),
        pbBytes(11, Buffer.concat([pbInt(1, ttftSec), pbInt(2, ttftNanos)])),
        pbBytes(12, Buffer.concat([pbInt(1, durSec), pbInt(2, durNanos)])),
      ]);
      const plannerBuf = pbStr(28, slug);
      return parseProtoMsg(Buffer.concat([pbBytes(1, chatBuf), pbBytes(3, plannerBuf)]));
    };

    const geminiUsage = parseUsageFromGenMetadata(
      buildGenMsg({
        slug: "gemini-3-flash",
        uncached: 2000,
        output: 400,
        cacheCreate: 0,
        cacheRead: 8000,
        visibleOut: 400,
        thinking: 0,
        ttftSec: 0,
        ttftNanos: 600_000_000,
        durSec: 2,
        durNanos: 0,
      })
    );
    assert.equal(geminiUsage.uncached_input_tokens, 2000);
    assert.equal(geminiUsage.cache_creation_tokens, 0);
    assert.equal(geminiUsage.cache_read_tokens, 8000);
    assert.equal(geminiUsage.total_input_tokens, 10000);
    assert.equal(geminiUsage.cache_hit_pct, 80);
    assert.equal(geminiUsage.ttft_ms, 600);
    assert.equal(geminiUsage.duration_ms, 2000);
    assert.equal(geminiUsage.tps, 200);

    const claudeUsage = parseUsageFromGenMetadata(
      buildGenMsg({
        slug: "claude-opus-4-6-thinking",
        uncached: 500,
        output: 300,
        cacheCreate: 1500,
        cacheRead: 18000,
        visibleOut: 180,
        thinking: 120,
        ttftSec: 1,
        ttftNanos: 200_000_000,
        durSec: 3,
        durNanos: 0,
      })
    );
    assert.equal(claudeUsage.cache_creation_tokens, 1500);
    assert.equal(claudeUsage.total_input_tokens, 20000);
    assert.equal(claudeUsage.cache_hit_pct, 90);
    assert.equal(claudeUsage.tps, 100);
    assert.equal(claudeUsage.thinking_tokens, 120);

    const opusCost = estimateApiCostUsd("claude-opus-4-6", {
      uncachedInput: 100_000,
      cacheRead: 1_000_000,
      cacheCreation: 100_000,
      output: 20_000,
    });
    assert.equal(opusCost.estCostUsd, 2.125);
    assert.equal(opusCost.estNoCacheCostUsd, 6.5);
    assert.equal(opusCost.estCacheSavedUsd, 4.375);

    const flashCost = estimateApiCostUsd("gemini-3-flash", {
      uncachedInput: 1_000_000,
      output: 1_000_000,
    });
    assert.equal(flashCost.estCostUsd, 2.8);
    assert.equal(flashCost.estCacheSavedUsd, 0);

    const legacyOpusCost = estimateApiCostUsd("claude-opus-4-1", { uncachedInput: 1_000_000 });
    assert.equal(legacyOpusCost.estCostUsd, 15);
    assert.equal(estimateApiCostUsd("claude-sonnet-4", { uncachedInput: 1_000_000 }).estCostUsd, 3);
    assert.equal(estimateApiCostUsd("claude-haiku-3-5", { uncachedInput: 1_000_000 }).estCostUsd, 0.8);
    assert.equal(estimateApiCostUsd("gemini-2.5-pro", { uncachedInput: 1_000_000 }).estCostUsd, 1.25);
    assert.equal(estimateApiCostUsd("gpt-4o", { uncachedInput: 1_000_000 }).estCostUsd, 2.5);
    assert.equal(estimateApiCostUsd("unknown-model", { uncachedInput: 1_000_000 }).estCostUsd, 2);

    const manyRows = Array.from({ length: 15 }, (_, idx) => ({
      idx,
      msg: buildGenMsg({
        slug: "claude-opus-4-6",
        uncached: 200,
        output: 100,
        cacheCreate: 100,
        cacheRead: 700 + idx * 100,
        durSec: 1,
        durNanos: 0,
      }),
    }));
    const nowMs = 1_700_000_300_000;
    const warmTel = collectTelemetryFromGenRows(manyRows, {
      slug: "claude-opus-4-6",
      lastActivityMs: nowMs - 60_000,
      nowMs,
    });
    assert.equal(warmTel.session_totals.turns, 15);
    assert.equal(warmTel.cache_trend.length, 12);
    assert.equal(warmTel.cache_trend[0].idx, 3);
    assert.equal(warmTel.cache_trend[11].idx, 14);
    assert.equal(warmTel.cache_warm.is_warm, true);
    assert.equal(warmTel.cache_warm.remaining_ms, 240_000);
    assert.ok(warmTel.session_totals.est_cache_saved_usd > 0);

    const coldTel = collectTelemetryFromGenRows(manyRows, {
      slug: "claude-opus-4-6",
      lastActivityMs: nowMs - 400_000,
      nowMs,
    });
    assert.equal(coldTel.cache_warm.is_warm, false);
    assert.equal(coldTel.cache_warm.remaining_ms, 0);

    const missingReport = await generateContextReport({ conversationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    assert.equal(missingReport.error, "no-database");
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevCrDataDir === undefined) delete process.env.CONTEXT_RELAY_DATA_DIR;
    else process.env.CONTEXT_RELAY_DATA_DIR = prevCrDataDir;
    if (prevDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevDataDir;
    fs.rmSync(fakeGemini, { recursive: true, force: true });
  }

  // 2) Explicit db path under antigravity-cli/conversations/ resolves app_dir === "antigravity-cli"
  const cliGemini = makeTempDir("ah-cli-appdir-");
  const prevCliGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevCliCrDataDir = process.env.CONTEXT_RELAY_DATA_DIR;
  const prevCliDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = cliGemini;
    delete process.env.CONTEXT_RELAY_DATA_DIR;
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
    if (prevCliCrDataDir === undefined) delete process.env.CONTEXT_RELAY_DATA_DIR;
    else process.env.CONTEXT_RELAY_DATA_DIR = prevCliCrDataDir;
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
      const usage0 = Buffer.concat([
        pbInt(2, 400),
        pbInt(3, 500),
        pbInt(4, 100),
        pbInt(5, 9500),
        pbInt(9, 400),
        pbInt(10, 100),
      ]);
      const chatBuf0 = Buffer.concat([
        pbBytes(4, usage0),
        pbBytes(9, pbBytes(10, pbBytes(3, pbBytes(1, grp7)))),
        pbBytes(11, Buffer.concat([pbInt(1, 1), pbInt(2, 500_000_000)])),
        pbBytes(12, Buffer.concat([pbInt(1, 2), pbInt(2, 500_000_000)])),
      ]);
      const genBlob = Buffer.concat([pbBytes(1, chatBuf0), pbBytes(3, pbStr(28, "claude-opus-4-6"))]);
      db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, genBlob);

      const stepTs = pbBytes(1, pbInt(1, Math.floor(Date.now() / 1000) - 30));
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
        0, 14, 3, stepTs, Buffer.alloc(0)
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

      const catFile = path.join(tailDir, "catalog.json");
      writeJsonAtomic(catFile, {
        "claude-opus-4-6": {
          maxTokens: 250000,
          displayName: "Claude Opus 4.6",
          quotaInfo: {
            remainingFraction: 0.963,
            resetTime: "2026-11-28T00:00:00Z",
          },
        },
      });

      const tailRep = await generateContextReport({ db: dbFile, modelCatalogPath: catFile });
      assert.equal(tailRep.error, undefined);
      assert.equal(tailRep.source, "sqlite");
      assert.equal(tailRep.used_tokens, 11500);
      assert.ok(tailRep.telemetry);
      assert.equal(tailRep.telemetry.latest_turn.cache_hit_pct, 95);
      assert.equal(tailRep.telemetry.latest_turn.tps, 200);
      assert.equal(tailRep.telemetry.cache_warm.is_warm, true);
      assert.ok(tailRep.quota);
      assert.equal(tailRep.quota.remaining_pct, 96.3);
      assert.equal(tailRep.quota.reset_time, "2026-11-28T00:00:00Z");
      assert.ok(tailRep.text.includes("Telemetry: Cache 95.0% · 200.0 tok/s"));
      assert.ok(tailRep.text.includes("Quota 96.3%"));

      const cliConvDir = path.join(tailDir, "antigravity-cli", "conversations");
      fs.mkdirSync(cliConvDir, { recursive: true });
      const cliDbFile = path.join(cliConvDir, "77777777-8888-9999-aaaa-bbbbbbbbbbbb.db");
      fs.copyFileSync(dbFile, cliDbFile);
      const cliSqlRep = await generateContextReport({ db: cliDbFile });
      assert.equal(cliSqlRep.error, undefined);
      assert.equal(cliSqlRep.source, "sqlite");
      assert.equal(cliSqlRep.app_dir, "antigravity-cli");

      // Multi-turn SQLite telemetry test: avg_cache_hit_pct differs from latest_turn.cache_hit_pct
      const multiDbFile = path.join(tailDir, "multi-turn.db");
      const mdb = new DatabaseSync(multiDbFile);
      mdb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)");
      mdb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");

      const makeTurnGen = ({ uncached, cacheCreate, cacheRead, output = 100 }) => {
        const usage = Buffer.concat([
          pbInt(2, uncached),
          pbInt(3, output),
          pbInt(4, cacheCreate),
          pbInt(5, cacheRead),
          pbInt(9, output),
          pbInt(10, 0),
        ]);
        const chatBuf = Buffer.concat([
          pbBytes(4, usage),
          pbBytes(11, Buffer.concat([pbInt(1, 0), pbInt(2, 500_000_000)])),
          pbBytes(12, Buffer.concat([pbInt(1, 1), pbInt(2, 0)])),
        ]);
        return Buffer.concat([pbBytes(1, chatBuf), pbBytes(3, pbStr(28, "claude-opus-4-6"))]);
      };
      // Turn 0: 0 / 1000 = 0%, Turn 1: 900 / 1000 = 90% => cumulative avg_cache_hit_pct = 900 / 2000 = 45.0%
      mdb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
        0,
        makeTurnGen({ uncached: 1000, cacheCreate: 0, cacheRead: 0 })
      );
      mdb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
        1,
        makeTurnGen({ uncached: 100, cacheCreate: 0, cacheRead: 900 })
      );
      mdb.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
        0, 14, 3, stepTs, Buffer.alloc(0)
      );
      mdb.close();

      const multiRep = await generateContextReport({ db: multiDbFile, modelCatalogPath: catFile });
      assert.equal(multiRep.error, undefined);
      assert.equal(multiRep.telemetry.session_totals.turns, 2);
      assert.equal(multiRep.telemetry.latest_turn.cache_hit_pct, 90);
      assert.equal(multiRep.telemetry.session_totals.avg_cache_hit_pct, 45);
      assert.notEqual(
        multiRep.telemetry.session_totals.avg_cache_hit_pct,
        multiRep.telemetry.latest_turn.cache_hit_pct
      );
      assert.ok(multiRep.text.includes("Telemetry: Cache 45.0%"));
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

export async function testFileLock() {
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

export async function testDecoupledPathsMigrationAndAppDirs() {
  const tmpRoot = makeTempDir("ah-v21-paths-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  const customDataDir = path.join(tmpRoot, "custom-data");
  const primaryDataDir = path.join(tmpRoot, "primary-data");
  try {
    // 1) Default decoupled paths under <ANTIGRAVITY_GEMINI_DIR>/context-relay
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined,
        ANTIGRAVITY_CLI: undefined,
      },
      async () => {
        const expectedBase = path.join(fakeGemini, "context-relay");
        assert.equal(getLegacyAutoHandoffStateDir(), path.join(fakeGemini, "auto-handoff"));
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

    // 4) Dual DATA_DIR priority: AUTO_HANDOFF_DATA_DIR fallback + CONTEXT_RELAY_DATA_DIR override
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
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
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: primaryDataDir,
        AUTO_HANDOFF_DATA_DIR: customDataDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined,
      },
      async () => {
        assert.equal(getConfigPath(), path.join(primaryDataDir, "config.json"));
        assert.equal(getStatePath(), path.join(primaryDataDir, "state.json"));
        assert.equal(getDataDir(), path.join(primaryDataDir, "data"));
        assert.equal(getModelCatalogPath(), path.join(primaryDataDir, "data", "model-catalog.json"));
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

    // 6) Non-destructive migrateLegacyUserStateDir & readConfig auto-migration
    const stateMigGemini = path.join(tmpRoot, "state-mig-gemini");
    const legacyStateDir = path.join(stateMigGemini, "auto-handoff");
    const targetStateDir = path.join(stateMigGemini, "context-relay");
    fs.mkdirSync(path.join(legacyStateDir, "digests"), { recursive: true });
    fs.mkdirSync(path.join(legacyStateDir, "prompts"), { recursive: true });
    writeJsonAtomic(path.join(legacyStateDir, "config.json"), {
      language: "zh",
      softBudgetRatio: 0.87,
      budgetRatio: 0.93,
      fixedSoftThresholdTokens: 301176,
      fixedThresholdTokens: 320000,
      handoffOnCompacted: false,
      seamlessMode: true,
      autoArchivePrevious: false,
    });
    writeJsonAtomic(path.join(legacyStateDir, "state.json"), { old: { lastTokens: 1234 } });
    writeJsonAtomic(path.join(legacyStateDir, "chains.json"), { version: 1, nodes: { a: { id: "legacy" } } });
    fs.writeFileSync(path.join(legacyStateDir, "digests", "d1.md"), "# Digest 1\n", "utf8");
    fs.writeFileSync(path.join(legacyStateDir, "prompts", "custom.md"), "# Custom Prompt\n", "utf8");
    fs.writeFileSync(path.join(legacyStateDir, "state.json.lock"), "lock", "utf8");
    fs.writeFileSync(path.join(legacyStateDir, "history-index.db-wal"), "wal", "utf8");
    fs.writeFileSync(path.join(legacyStateDir, "history-index.db-shm"), "shm", "utf8");

    // Pre-populate chains.json in targetDir to verify existing target files are NEVER overwritten
    fs.mkdirSync(targetStateDir, { recursive: true });
    writeJsonAtomic(path.join(targetStateDir, "chains.json"), { version: 1, nodes: { existing: true } });

    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: stateMigGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        const autoReadCfg = readConfig();
        assert.equal(autoReadCfg.language, "zh");
        assert.equal(autoReadCfg.softBudgetRatio, 0.87);
        assert.equal(autoReadCfg.budgetRatio, 0.93);
        assert.equal(autoReadCfg.fixedSoftThresholdTokens, 301176);
        assert.equal(autoReadCfg.fixedThresholdTokens, 320000);
        assert.equal(autoReadCfg.handoffOnCompacted, false);
        assert.equal(autoReadCfg.seamlessMode, true);
        assert.equal(autoReadCfg.autoArchivePrevious, false);

        assert.ok(fs.existsSync(path.join(targetStateDir, "config.json")));
        assert.ok(fs.existsSync(path.join(targetStateDir, "state.json")));
        assert.ok(fs.existsSync(path.join(targetStateDir, "digests", "d1.md")));
        assert.ok(fs.existsSync(path.join(targetStateDir, "prompts", "custom.md")));
        assert.equal(fs.existsSync(path.join(targetStateDir, "state.json.lock")), false);
        assert.equal(fs.existsSync(path.join(targetStateDir, "history-index.db-wal")), false);
        assert.equal(fs.existsSync(path.join(targetStateDir, "history-index.db-shm")), false);
        assert.deepEqual(
          JSON.parse(fs.readFileSync(path.join(targetStateDir, "chains.json"), "utf8")),
          { version: 1, nodes: { existing: true } }
        );
        // Legacy backup directory remains untouched
        assert.ok(fs.existsSync(path.join(legacyStateDir, "config.json")));
        const secondMig = migrateLegacyUserStateDir();
        assert.equal(secondMig.migrated, false);
        assert.deepEqual(secondMig.copied, []);
      }
    );

    // 7) installPlugin migrates legacy ~/.gemini/auto-handoff/ + removes legacy plugins/auto-handoff on standard global install
    const migGemini = path.join(tmpRoot, "mig-gemini");
    const stdTarget = path.join(migGemini, "config", "plugins", "context-relay");
    const legacyPluginDir = path.join(migGemini, "config", "plugins", "auto-handoff");
    const legacyUserDir = path.join(migGemini, "auto-handoff");
    const userConfigPath = path.join(migGemini, "context-relay", "config.json");
    fs.mkdirSync(legacyPluginDir, { recursive: true });
    fs.writeFileSync(path.join(legacyPluginDir, "stale.txt"), "old plugin", "utf8");
    fs.mkdirSync(path.join(legacyUserDir, "digests"), { recursive: true });
    fs.writeFileSync(path.join(legacyUserDir, "digests", "old.md"), "# Old Digest\n", "utf8");
    writeJsonAtomic(path.join(legacyUserDir, "config.json"), {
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
    assert.equal(migRes.legacyPluginDirRemoved, true);
    assert.equal(fs.existsSync(legacyPluginDir), false);
    assert.ok(fs.existsSync(path.join(migGemini, "context-relay", "digests", "old.md")));
    assert.ok(fs.existsSync(path.join(legacyUserDir, "config.json")));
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

    // Custom --target remains completely isolated from <geminiDir>/context-relay/config.json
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
