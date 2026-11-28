import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CONFIG } from "../../lib/config.mjs";
import { getActivePromptInfo } from "../../lib/prompt-loader.mjs";
import {
  findConversationDb,
  getChainsPath,
  getDigestPath,
  getHistoryIndexPath,
  getStatePath,
} from "../../lib/paths.mjs";
import { readJsonSafe, writeJsonAtomic } from "../../lib/file-lock.mjs";
import {
  evaluateHandoffTrigger,
  evaluateHookDecision,
  buildHookOutput,
  buildSystemMessage,
} from "../../hooks/check-threshold.js";
import { inspectToolCall } from "../../hooks/guard-transcript.js";
import {
  computeNextTitle,
  buildHandoffPrompt,
  archivePreviousConversation,
} from "../../scripts/handoff.mjs";
import {
  isHandoffSeedText,
  extractObjectiveSkeleton,
  extractRecentUserMessages,
  formatRecentUserMessagesSection,
} from "../../lib/digest.mjs";
import { installPlugin, resolvePluginTargetDir } from "../../scripts/install.mjs";
import { ROOT, makeTempDir, withEnv, runSubprocess } from "../helpers.mjs";

export async function testHooksAndHandoffScripts() {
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
          CONTEXT_RELAY_DATA_DIR: liveDryDataDir,
          AUTO_HANDOFF_DATA_DIR: undefined,
          CONTEXT_RELAY_DRY_RUN: "1",
          CONTEXT_RELAY_THRESHOLD: "1000",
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
          CONTEXT_RELAY_DATA_DIR: liveDryDataDir,
          AUTO_HANDOFF_DATA_DIR: undefined,
          CONTEXT_RELAY_DRY_RUN: "1",
          CONTEXT_RELAY_THRESHOLD: "1000",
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
        CONTEXT_RELAY_DATA_DIR: undefined,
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

export async function runHooksAndHandoffSuiteBody() {
  // 1) Guard PreToolUse hook (bilingual)
  const enDeny = inspectToolCall({
    toolCall: {
      name: "read_file",
      args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
    },
  });
  assert.equal(enDeny.decision, "deny");
  assert.ok(enDeny.reason.includes("[context-relay guard]"));
  assert.equal(/[\u4e00-\u9fff]/.test(enDeny.reason), false);

  // Dual disable env var priority for guard-transcript.js
  assert.equal(
    inspectToolCall(
      {
        toolCall: {
          name: "read_file",
          args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
        },
      },
      { env: { AUTO_HANDOFF_DISABLE: "1" } }
    ).decision,
    "allow"
  );
  assert.equal(
    inspectToolCall(
      {
        toolCall: {
          name: "read_file",
          args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
        },
      },
      { env: { CONTEXT_RELAY_DISABLE: "1" } }
    ).decision,
    "allow"
  );
  assert.equal(
    inspectToolCall(
      {
        toolCall: {
          name: "read_file",
          args: { Path: "C:/Users/demo/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl" },
        },
      },
      { env: { CONTEXT_RELAY_DISABLE: "0", AUTO_HANDOFF_DISABLE: "1" } }
    ).decision,
    "deny"
  );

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
  const evCompactedDefault = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    config: DEFAULT_CONFIG,
    state: {},
    envThresholdRaw: "",
  });
  assert.equal(DEFAULT_CONFIG.handoffOnCompacted, false);
  assert.equal(evCompactedDefault.shouldTrigger, false);

  const evCompacted = evaluateHandoffTrigger({
    conversationId: "11111111-1111-1111-1111-111111111111",
    report: fakeReport,
    config: { ...DEFAULT_CONFIG, handoffOnCompacted: true },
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
    assert.ok(handoffHelpRes.stdout.includes("Antigravity Context Relay Runner"));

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
    assert.ok(symInstallHelp.stdout.includes("Antigravity Context Relay Installer"));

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
  const tmpTarget = path.join(makeTempDir("ah-inst-"), "context-relay");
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
    assert.ok(fs.readFileSync(path.join(tmpTarget, "rules", "AGENTS.md"), "utf8").includes("Context Relay 规则"));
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

export async function testGuardTranscriptExpanded() {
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

export async function testHandoffEndToEndMockServer() {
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
        CONTEXT_RELAY_DATA_DIR: undefined,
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
    assert.ok(typeof outA.seedTokens === "number" && outA.seedTokens > 0);
    assert.equal(typeof outA.cacheWarmAtHandoff, "boolean");
    assert.equal(outA.cacheWarning, null);
    assert.equal(outA.previousArchived, true);
    assert.equal(outA.archiveError, null);
    assert.equal(outA.hasModelDigest, true);

    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        const chains = readJsonSafe(getChainsPath(), {});
        assert.ok(chains.nodes[oldIdA]);
        assert.ok(chains.nodes[newIdA]);
        assert.equal(chains.nodes[newIdA].parentId, oldIdA);
        assert.equal(chains.nodes[newIdA].seedTokens, outA.seedTokens);
        assert.equal(chains.nodes[newIdA].modelInherited, true);
        assert.equal(chains.nodes[newIdA].cacheWarmAtHandoff, outA.cacheWarmAtHandoff);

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
        CONTEXT_RELAY_DATA_DIR: undefined,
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
    assert.ok(typeof outB.seedTokens === "number" && outB.seedTokens > 0);
    assert.ok(typeof outB.cacheWarning === "string" && outB.cacheWarning.length > 0);
    assert.equal(outB.previousArchived, false);
    assert.ok(typeof outB.archiveError === "string" && outB.archiveError.includes("500"));

    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
      async () => {
        const chainsB = readJsonSafe(getChainsPath(), {});
        assert.equal(chainsB.nodes[newIdB]?.modelInherited, false);
        assert.equal(chainsB.nodes[newIdB]?.seedTokens, outB.seedTokens);
      }
    );

    const createCalls = requests.filter((r) => r.url.endsWith("/CreateConversation"));
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0].body.model, "claude-opus-5-5-medium");
    assert.equal(createCalls[1].body.model, undefined);

    // Unit checks: isHandoffSeedText, extractObjectiveSkeleton, extractRecentUserMessages, formatRecentUserMessagesSection, buildHandoffPrompt
    assert.equal(isHandoffSeedText("<!-- AUTO_HANDOFF_SEAMLESS prev=123 -->", 1), true);
    assert.equal(isHandoffSeedText("[SEAMLESS_CONTINUATION_DIRECTIVES]\nhello", 1), true);
    assert.equal(isHandoffSeedText("<!-- AUTO_HANDOFF_SUBAGENT_RELAY prev=123 -->", 1), true);
    assert.equal(isHandoffSeedText("这是无缝交接过来的续接会话", 1), true);
    assert.equal(isHandoffSeedText("This is a seamless continuation", 1), true);
    assert.equal(isHandoffSeedText("From conversation://abc", 1), true);
    assert.equal(isHandoffSeedText("<!-- AUTO_HANDOFF_SEAMLESS prev=123 -->", 2), false);
    assert.equal(isHandoffSeedText("[SEAMLESS_CONTINUATION_DIRECTIVES] discussed in chat", 3), false);
    assert.equal(isHandoffSeedText("Normal user request", 1), false);

    const recentDir = path.join(tmpRoot, "recent-unit");
    fs.mkdirSync(recentDir, { recursive: true });
    const recentTrPath = path.join(recentDir, "transcript.jsonl");
    fs.writeFileSync(
      recentTrPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-27T01:00:00Z",
          content: "<!-- AUTO_HANDOFF_SEAMLESS prev=000 -->\n[SEAMLESS_CONTINUATION_DIRECTIVES]\nOld brief",
        }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-27T01:01:00Z",
          content: "First genuine user turn " + "x".repeat(80),
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-27T01:02:00Z",
          content: "Assistant reply",
        }),
        JSON.stringify({
          step_index: 3,
          type: "USER_INPUT",
          created_at: "2026-11-27T01:03:00Z",
          content: "Second genuine user turn",
        }),
        JSON.stringify({
          step_index: 4,
          type: "USER_INPUT",
          created_at: "2026-11-27T01:04:00Z",
          content: "Latest genuine turn\n```js\nconst ok = true;\n```",
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const skSeamless = await extractObjectiveSkeleton(recentTrPath, { language: "en" });
    assert.equal(skSeamless.userTurns[0].isHandoffSeed, true);
    assert.equal(skSeamless.userTurns[0].preview, "[Handoff Continuation Seed]");

    const recentLimited = await extractRecentUserMessages(recentTrPath, {
      maxChars: 120,
      maxMessages: 8,
    });
    assert.equal(recentLimited.totalUserMessages, 3);
    assert.equal(recentLimited.messages.length, 2);
    assert.equal(recentLimited.omittedCount, 1);
    assert.equal(recentLimited.messages[0].line, 4);
    assert.equal(recentLimited.messages[0].text, "Second genuine user turn");
    assert.equal(recentLimited.messages[1].line, 5);
    assert.ok(recentLimited.messages[1].text.includes("Latest genuine turn"));

    const oversizedTrPath = path.join(recentDir, "oversized.jsonl");
    const bigBody = "HEAD_MARKER_" + "a".repeat(250) + "MIDDLE_DROPPED" + "z".repeat(250) + "_TAIL_MARKER";
    fs.writeFileSync(
      oversizedTrPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Older message" }),
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: bigBody }),
      ].join("\n") + "\n",
      "utf8"
    );
    const recentOversized = await extractRecentUserMessages(oversizedTrPath, { maxChars: 240 });
    assert.equal(recentOversized.totalUserMessages, 2);
    assert.equal(recentOversized.messages.length, 1);
    assert.equal(recentOversized.omittedCount, 1);
    assert.equal(recentOversized.messages[0].truncated, true);
    assert.ok(recentOversized.messages[0].text.length <= 240);
    assert.ok(recentOversized.messages[0].text.includes("HEAD_MARKER_"));
    assert.ok(recentOversized.messages[0].text.includes("_TAIL_MARKER"));
    assert.ok(recentOversized.messages[0].text.includes("inspect L2 via handoff_slice"));

    const secEn = formatRecentUserMessagesSection(recentLimited, "en");
    assert.ok(secEn.startsWith("## Recent Verbatim User Messages (Objective Excerpt)"));
    assert.ok(secEn.includes("### [L4] (2026-11-27T01:03:00Z)"));
    assert.ok(!secEn.includes("\n> "));
    const secZh = formatRecentUserMessagesSection(recentLimited, "zh");
    assert.ok(secZh.startsWith("## 近期用户原话（客观摘录，防摘要漏项）"));

    const seamlessWithRecent = buildHandoffPrompt({
      origTitle: "Demo",
      currentId: oldIdA,
      absSummaryPath: summaryA,
      summaryContent: "Concise brief",
      transcriptPath: recentTrPath,
      fullTranscriptPath: "",
      fullExists: false,
      compacted: false,
      seamlessMode: true,
      language: "en",
      recentUserMessages: recentLimited,
    });
    assert.ok(seamlessWithRecent.includes("Concise brief"));
    assert.ok(seamlessWithRecent.includes("## Recent Verbatim User Messages (Objective Excerpt)"));
    assert.ok(seamlessWithRecent.includes("Latest genuine turn"));

    const seamlessWithoutRecent = buildHandoffPrompt({
      origTitle: "Demo",
      currentId: oldIdA,
      absSummaryPath: summaryA,
      summaryContent: "Concise brief",
      transcriptPath: recentTrPath,
      fullTranscriptPath: "",
      fullExists: false,
      compacted: false,
      seamlessMode: true,
      language: "en",
    });
    assert.ok(!seamlessWithoutRecent.includes("Recent Verbatim User Messages"));

    // Scenario C: seamless E2E injects recent verbatim user turns into CreateConversation prompt
    scenario = "A";
    requests.length = 0;
    const oldIdC = "f0000005-1111-2222-3333-444444444444";
    const brainDirC = path.join(fakeGemini, "antigravity", "brain", oldIdC);
    const logsDirC = path.join(brainDirC, ".system_generated", "logs");
    const scratchDirC = path.join(brainDirC, "scratch");
    fs.mkdirSync(logsDirC, { recursive: true });
    fs.mkdirSync(scratchDirC, { recursive: true });
    fs.writeFileSync(
      path.join(logsDirC, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: "<!-- AUTO_HANDOFF_SEAMLESS prev=00000000-0000-0000-0000-000000000000 -->\n[SEAMLESS_CONTINUATION_DIRECTIVES]\nSEED_SHOULD_NOT_SNOWBALL",
        }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-27T02:00:00Z",
          content: "GENUINE_TURN_ONE_E2E keep strict invariants",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          model: "claude-opus-5-5-medium",
          output_tokens: 500,
          content: "Working on it",
        }),
        JSON.stringify({
          step_index: 3,
          type: "USER_INPUT",
          created_at: "2026-11-27T02:05:00Z",
          content: "GENUINE_TURN_TWO_E2E verify final output",
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const summaryC = path.join(scratchDirC, "handoff_summary.md");
    fs.writeFileSync(summaryC, "# Seamless Brief\nFinish verification.", "utf8");
    const runC = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: [
        "--conversation-id",
        oldIdC,
        "--summary-file",
        summaryC,
        "--lang",
        "en",
        "--seamless",
      ],
      env: {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: "mock-csrf-token",
      },
    });
    assert.equal(runC.code, 0, runC.stderr);
    const outC = JSON.parse(runC.stdout);
    assert.equal(outC.ok, true);
    assert.equal(outC.seamlessMode, true);
    assert.equal(outC.recentUserMessagesIncluded, 2);
    const createCallC = requests.find((r) => r.url.endsWith("/CreateConversation"));
    assert.ok(createCallC);
    const sentPrompt = createCallC.body.prompt[0].text;
    assert.ok(sentPrompt.includes("## Recent Verbatim User Messages (Objective Excerpt)"));
    assert.ok(sentPrompt.includes("GENUINE_TURN_ONE_E2E"));
    assert.ok(sentPrompt.includes("GENUINE_TURN_TWO_E2E"));
    assert.equal(sentPrompt.includes("SEED_SHOULD_NOT_SNOWBALL"), false);

    // Dual RECENT_USER_CHARS env priority: CONTEXT_RELAY_RECENT_USER_CHARS=0 overrides AUTO_HANDOFF_RECENT_USER_CHARS=5000
    requests.length = 0;
    const summaryCZero = path.join(scratchDirC, "handoff_summary_zero.md");
    fs.writeFileSync(summaryCZero, "# Seamless Brief\nNo recent turns.", "utf8");
    const runCZero = await runSubprocess(path.join(ROOT, "scripts", "handoff.mjs"), {
      args: [
        "--conversation-id",
        oldIdC,
        "--summary-file",
        summaryCZero,
        "--lang",
        "en",
        "--seamless",
      ],
      env: {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
        CONTEXT_RELAY_RECENT_USER_CHARS: "0",
        AUTO_HANDOFF_RECENT_USER_CHARS: "5000",
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: "mock-csrf-token",
      },
    });
    assert.equal(runCZero.code, 0, runCZero.stderr);
    const outCZero = JSON.parse(runCZero.stdout);
    assert.equal(outCZero.recentUserMessagesIncluded, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
