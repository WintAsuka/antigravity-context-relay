#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  PLUGIN_ROOT,
  getStatePath,
  getLegacyStatePath,
  findTranscriptPaths,
  inferAppDirFromPath,
  isMainEntry,
} from "../lib/paths.mjs";
import { readJsonSafe, updateJsonLocked } from "../lib/file-lock.mjs";
import { readConfig, resolveThreshold, normalizeLanguage } from "../lib/config.mjs";
import { getActivePromptInfo } from "../lib/prompt-loader.mjs";
import {
  generateContextReport,
  inspectConversationSubagent,
} from "../lib/context-report.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_SUBAGENT_MODES = new Set(["codex_relay", "skip", "standard"]);

function readDualEnv(env, primaryKey, legacyKey) {
  const primary = String(env?.[primaryKey] ?? "").trim();
  if (primary !== "") return primary;
  return String(env?.[legacyKey] ?? "").trim();
}

export function resolveEffectiveSubagentMode(config = {}, env = process.env) {
  const rawEnv = readDualEnv(
    env,
    "CONTEXT_RELAY_SUBAGENT_MODE",
    "AUTO_HANDOFF_SUBAGENT_MODE"
  ).toLowerCase();
  if (VALID_SUBAGENT_MODES.has(rawEnv)) {
    return rawEnv;
  }
  if (
    readDualEnv(
      env,
      "CONTEXT_RELAY_ALLOW_SUBAGENTS",
      "AUTO_HANDOFF_ALLOW_SUBAGENTS"
    ) === "1"
  ) {
    return "standard";
  }
  if (VALID_SUBAGENT_MODES.has(config?.subagentMode)) {
    return config.subagentMode;
  }
  if (config?.skipSubagents === true) {
    return "skip";
  }
  if (config?.skipSubagents === false) {
    return "standard";
  }
  return "codex_relay";
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data);
    });
    process.stdin.on("error", () => {
      resolve(data);
    });
  });
}

export function extractConversationId(payload = {}, env = process.env) {
  return String(
    payload.conversation_id ||
      payload.conversationId ||
      payload.session_id ||
      payload.sessionId ||
      env.ANTIGRAVITY_CONVERSATION_ID ||
      env.CONVERSATION_ID ||
      ""
  ).trim();
}

export function evaluateHandoffTrigger({
  conversationId,
  report,
  config,
  state = {},
  envThresholdRaw = readDualEnv(
    process.env,
    "CONTEXT_RELAY_THRESHOLD",
    "AUTO_HANDOFF_THRESHOLD"
  ),
  envSoftThresholdRaw = readDualEnv(
    process.env,
    "CONTEXT_RELAY_SOFT_THRESHOLD",
    "AUTO_HANDOFF_SOFT_THRESHOLD"
  ),
}) {
  if (!report || report.error || typeof report.used_tokens !== "number") {
    return { shouldTrigger: false, reason: "no-report" };
  }

  const resolved = resolveThreshold(
    report,
    config,
    envThresholdRaw,
    envSoftThresholdRaw
  );
  const prev = state[conversationId];
  if (prev?.handoffAt) {
    return { shouldTrigger: false, reason: "already-handed-off", resolved };
  }

  const usedTokens = report.used_tokens;
  const hitHard = usedTokens >= resolved.threshold;
  const hitCompacted = Boolean(config.handoffOnCompacted && report.compacted);
  const hitSoft =
    !hitHard &&
    !hitCompacted &&
    Boolean(resolved.hasSoftZone) &&
    usedTokens >= resolved.softThreshold;

  if (!hitHard && !hitCompacted && !hitSoft) {
    return { shouldTrigger: false, reason: "below-threshold", resolved };
  }

  if (hitSoft) {
    if (prev?.softTriggeredAt || typeof prev?.softLastTokens === "number") {
      return {
        shouldTrigger: false,
        reason: "soft-already-notified",
        triggerLevel: "soft",
        resolved,
      };
    }
    return {
      shouldTrigger: true,
      triggerLevel: "soft",
      triggerReason: "soft_threshold",
      hitSoft: true,
      hitHard: false,
      hitThreshold: false,
      hitCompacted: false,
      resolved,
    };
  }

  const retriggerDelta = Number(config.retriggerDeltaTokens) || 30000;
  const newlyCompacted = hitCompacted && !prev?.compactedTriggered;

  if (prev && typeof prev.lastTokens === "number" && !newlyCompacted) {
    if (usedTokens < prev.lastTokens + retriggerDelta) {
      return {
        shouldTrigger: false,
        reason: "retrigger-cooldown",
        triggerLevel: "hard",
        resolved,
      };
    }
  }

  const triggerReason =
    hitCompacted && !hitHard
      ? "compacted"
      : hitCompacted
        ? "threshold+compacted"
        : "threshold";

  return {
    shouldTrigger: true,
    triggerLevel: "hard",
    triggerReason,
    hitSoft: false,
    hitHard,
    hitThreshold: hitHard,
    hitCompacted,
    resolved,
  };
}

export function buildSystemMessage({
  conversationId,
  report,
  resolved,
  config,
  triggerReason,
  triggerLevel = "hard",
  promptInfo,
  transcriptPath,
  handoffScriptPath,
  isCli,
}) {
  const lang = normalizeLanguage(config?.language ?? resolved?.language);
  const usedTokens = report.used_tokens;
  const isSoft = triggerLevel === "soft";
  const hardThreshold = resolved.threshold;
  const softThreshold = resolved.softThreshold ?? hardThreshold;
  const hasSoftZone = Boolean(resolved.hasSoftZone && softThreshold < hardThreshold);
  const effectiveIsCli =
    typeof isCli === "boolean"
      ? isCli
      : Boolean(
          (process.env.ANTIGRAVITY_CLI &&
            String(process.env.ANTIGRAVITY_CLI).trim() !== "0") ||
            report?.app_dir === "antigravity-cli"
        );

  if (lang === "zh") {
    const budgetTokens = report.request_budget_tokens || "未知";
    const limitTokens = report.limit_tokens || "未知";
    const modelLabel = String(report.model || report.model_id || "未知模型");
    const thresholdSpan = hasSoftZone
      ? `软提醒 ${softThreshold} / 硬接管 ${hardThreshold}`
      : `阈值 ${hardThreshold}`;
    const compactedNote = report.compacted
      ? " ⚠️ 检测到当前对话已触发原生压缩（compacted=true），为防止进一步失忆，建议立即交接。"
      : "";

    if (config.mode === "remind_only") {
      const compactedRecallHint = report.compacted
        ? ` 如需找回被原生压缩折叠的当前会话早期原文，可调用 \`handoff_search(conversationId="${conversationId}", query="...")\` + \`handoff_slice\` 按需检索。`
        : "";
      if (isSoft) {
        const runway = Math.max(0, hardThreshold - usedTokens);
        const handoffActionZh = effectiveIsCli
          ? "发送 `/handoff` 手动交接"
          : "发送 `/handoff` 或点击侧边栏按钮手动交接";
        return (
          `[AUTO_HANDOFF_SOFT_REMINDER] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
          `（已进入软提醒区间：${thresholdSpan}，来源 ${resolved.source}；距硬线还剩 ${runway} tokens；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}）。` +
          ` 当前插件模式为「仅提醒（remind_only）」，请勿自动新建对话；请先顺利完成当前正在处理的子任务收尾，并在本次回复末尾温和提示用户上下文已进入可交接区间，可在合适时机${handoffActionZh}。`
        );
      }
      const handoffActionZhHard = effectiveIsCli
        ? "可发送 `/handoff` 手动触发交接"
        : "可发送 `/handoff` 或点击侧边栏按钮手动触发交接";
      return (
        `[AUTO_HANDOFF_REMINDER] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
        `（触发${hasSoftZone ? `硬阈值 ${hardThreshold}，软线 ${softThreshold}` : `阈值 ${hardThreshold}`}，来源 ${resolved.source}；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}；触发原因 ${triggerReason}）。` +
        `${compactedNote}` +
        ` 当前插件模式为「仅提醒（remind_only）」，请勿自动新建对话；请在本次回复末尾简要提醒用户当前上下文水位已达交接阈值，${handoffActionZhHard}。` +
        compactedRecallHint
      );
    }

    const promptLabel = promptInfo?.name
      ? `${promptInfo.name}（${promptInfo.builtin ? "内置预设" : "自定义模板"}：\`${promptInfo.path}\`）`
      : `${promptInfo?.isCustom ? "自定义模板" : "默认模板"}：\`${promptInfo?.path}\``;

    if (config?.seamlessMode === true) {
      if (isSoft) {
        const runway = Math.max(0, hardThreshold - usedTokens);
        return (
          `[AUTO_HANDOFF_ADVISORY] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
          `（已进入软提醒区间：${thresholdSpan}，来源 ${resolved.source}；距硬接管还剩约 ${runway} tokens；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}）。` +
          ` 本条为【无感极速交接自主择机提示】，只提醒一次：` +
          `请勿在子任务做到一半时强行打断，先干净完成当前正在收尾的改动、验证或局部步骤；` +
          `待当前阶段告一段落、或准备开启下一大阶段前（以及剩余缓冲耗尽前），按 \`handoff\` skill 极速交接（若达到硬阈值 ${hardThreshold} tokens 或触发原生压缩将强制暂停接管）：` +
          `1) 读取当前生效模板（${promptLabel}），将约 400–1,000 字高密度 Codex 风格交接卡片写入当前会话 scratch 目录的 \`handoff_summary.md\`（无需手写冗长的 \`<!-- EPISODE_DIGEST -->\` 复盘段，脚本会自动提取客观时间线与行号骨架；务必附带精确文件路径、符号名与行号锚点以防下轮重读整文件，同时标明原对话 ID \`${conversationId}\` 与旧日志路径 \`${transcriptPath}\`，禁止整文件读取旧 transcript）；` +
          `2) 执行 \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<总结文件路径>"\` 创建继承原标题并带 \`(续N)\` 尾缀的新对话；` +
          `3) 回复可点击的新对话链接 \`[<newTitle>](conversation://<newConversationId>)\` 并结束当前旧对话。`
        );
      }

      return (
        `[AUTO_HANDOFF_TRIGGERED] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
        `（动态${thresholdSpan}，来源 ${resolved.source}；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}；触发原因 ${triggerReason}）。` +
        `${compactedNote}` +
        ` 请立即暂停当前正在进行中的任务（即使只做到一半，也禁止继续改代码、跑测试或输出长文），并立即按 \`handoff\` skill 完成无感极速交接：` +
        `1) 读取当前生效模板（${promptLabel}），将约 400–1,000 字高密度 Codex 风格交接卡片写入当前会话 scratch 目录的 \`handoff_summary.md\`（无需手写冗长的 \`<!-- EPISODE_DIGEST -->\` 复盘段，脚本会自动提取客观时间线与行号骨架；务必写清中断现场、下一步立即动作、精确文件路径/符号名/行号锚点以防下轮重读整文件，以及原对话 ID \`${conversationId}\` 与旧记录路径 \`${transcriptPath}\`，禁止整文件读取旧 transcript）；` +
        `2) 执行 \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<总结文件路径>"\` 创建继承原标题并带 \`(续N)\` 尾缀的新对话；` +
        `3) 回复可点击的新对话链接 \`[<newTitle>](conversation://<newConversationId>)\` 并停止在当前旧对话继续推进任务。`
      );
    }

    if (isSoft) {
      const runway = Math.max(0, hardThreshold - usedTokens);
      return (
        `[AUTO_HANDOFF_ADVISORY] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
        `（已进入软提醒区间：${thresholdSpan}，来源 ${resolved.source}；距硬接管还剩约 ${runway} tokens；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}）。` +
        ` 本条为【自主择机交接提示】，只提醒一次：` +
        `请勿在子任务做到一半时强行打断，允许你先完成当前正在收尾的代码改动、验证或局部步骤；` +
        `当当前阶段告一段落、或准备开启下一块大任务前（以及剩余缓冲耗尽前），请主动按 \`handoff\` skill 流程自主发起交接（若继续推进并在达到硬接管阈值 ${hardThreshold} tokens 或触发原生压缩时，系统将强制暂停接管）：` +
        `1) 读取当前生效模板（${promptLabel}），将高保真结构化大总结与文末 \`<!-- EPISODE_DIGEST -->\` 写入当前会话 scratch 目录下的 \`handoff_summary.md\`（附原对话 ID \`${conversationId}\` 与旧日志路径 \`${transcriptPath}\`，禁止整文件读取旧 transcript）；` +
        `2) 执行 \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<总结文件路径>"\` 创建继承原标题并带 \`(续N)\` 尾缀的新对话；` +
        `3) 在回复中返回可点击的新对话链接 \`[<newTitle>](conversation://<newConversationId>)\`，并结束当前旧对话。`
      );
    }

    return (
      `[AUTO_HANDOFF_TRIGGERED] 当前主模型「${modelLabel}」对话上下文已达 ${usedTokens} tokens` +
      `（动态${thresholdSpan}，来源 ${resolved.source}；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}；触发原因 ${triggerReason}）。` +
      `${compactedNote}` +
      ` 请立即暂停当前正在进行中的任务（即使任务只做到一半，也禁止继续修改代码、执行测试/检索或输出长篇正文），并立即按 \`handoff\` skill 流程完成交接：` +
      `1) 读取当前生效的总结模板（${promptLabel}），将高保真结构化大总结写入当前会话 scratch 目录下的 \`handoff_summary.md\`（包含给下一代的接手包与文末 \`<!-- EPISODE_DIGEST -->\` 本代历程档案，由脚本自动拆存归档不占用下代上下文；务必写清中断现场、未完成待办、原对话 ID \`${conversationId}\` 与旧记录路径 \`${transcriptPath}\`，禁止整文件读取旧 transcript）；` +
      `2) 执行 \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<总结文件路径>"\` 创建继承原标题并带 \`(续N)\` 尾缀的新对话；` +
      `3) 在回复中返回可点击的新对话链接 \`[<newTitle>](conversation://<newConversationId>)\`，并停止在当前旧对话继续推进原任务。`
    );
  }

  const budgetTokens = report.request_budget_tokens || "unknown";
  const limitTokens = report.limit_tokens || "unknown";
  const modelLabel = String(report.model || report.model_id || "Unknown Model");
  const thresholdSpanEn = hasSoftZone
    ? `soft ${softThreshold} / hard ${hardThreshold}`
    : `threshold ${hardThreshold}`;
  const compactedNoteEn = report.compacted
    ? " Native compaction (compacted=true) was detected in this session; hand off immediately to avoid further amnesia."
    : "";

  if (config.mode === "remind_only") {
    const compactedRecallHint = report.compacted
      ? ` To recover pre-compaction context from the current session, call \`handoff_search(conversationId="${conversationId}", query="...")\` + \`handoff_slice\`.`
      : "";
    const handoffActionEn = effectiveIsCli
      ? "they can run `/handoff`"
      : "they can run `/handoff` or click the side-panel button";
    if (isSoft) {
      const runway = Math.max(0, hardThreshold - usedTokens);
      return (
        `[AUTO_HANDOFF_SOFT_REMINDER] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
        ` (entered soft advisory zone: ${thresholdSpanEn}, source ${resolved.source}; ${runway} tokens before hard cap; request budget ${budgetTokens} / window limit ${limitTokens}).` +
        ` Mode is "remind_only" — do NOT auto-create a new conversation. Finish your current sub-task cleanly and gently remind the user at the end of your reply that context is in the handoff window and ${handoffActionEn}.`
      );
    }
    return (
      `[AUTO_HANDOFF_REMINDER] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
      ` (${hasSoftZone ? `hard threshold ${hardThreshold}, soft ${softThreshold}` : `threshold ${hardThreshold}`}, source ${resolved.source}; request budget ${budgetTokens} / window limit ${limitTokens}; reason ${triggerReason}).` +
      `${compactedNoteEn}` +
      ` Mode is "remind_only" — do NOT auto-create a new conversation. Briefly remind the user at the end of your reply that the handoff threshold has been reached and ${handoffActionEn}.` +
      compactedRecallHint
    );
  }

  const promptLabelEn = promptInfo?.name
    ? `${promptInfo.name} (${promptInfo.builtin ? "built-in preset" : "custom template"}: \`${promptInfo.path}\`)`
    : `${promptInfo?.isCustom ? "custom template" : "default template"}: \`${promptInfo?.path}\``;

  if (config?.seamlessMode === true) {
    if (isSoft) {
      const runway = Math.max(0, hardThreshold - usedTokens);
      return (
        `[AUTO_HANDOFF_ADVISORY] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
        ` (entered soft advisory zone: ${thresholdSpanEn}, source ${resolved.source}; ~${runway} tokens remaining before forced takeover; request budget ${budgetTokens} / window limit ${limitTokens}).` +
        ` This is a one-time advisory for a fast Codex-style seamless handoff:` +
        ` do NOT abort mid-step while wrapping up an atomic edit, test, or local step;` +
        ` once the current sub-task concludes or before starting the next large phase (and before the remaining runway runs out), proactively follow the \`handoff\` skill (reaching hard threshold ${hardThreshold} tokens or native compaction will enforce immediate takeover):` +
        ` 1) Read the active template (${promptLabelEn}) and write a fast, concise ~400-1,000 word Codex-style seamless brief into \`handoff_summary.md\` under the current session scratch directory (NO long manual \`<!-- EPISODE_DIGEST -->\` needed — \`handoff.mjs\` automatically extracts an objective transcript skeleton; include exact file paths, symbol names, and line-range anchors to prevent re-reading entire files, plus old ID \`${conversationId}\` and transcript path \`${transcriptPath}\`; never read full transcripts);` +
        ` 2) Run \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<summary file path>"\` to create the \`(Part N)\` continuation conversation;` +
        ` 3) Reply with the clickable link \`[<newTitle>](conversation://<newConversationId>)\` and stop expanding the old session.`
      );
    }

    return (
      `[AUTO_HANDOFF_TRIGGERED] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
      ` (${thresholdSpanEn}, source ${resolved.source}; request budget ${budgetTokens} / window limit ${limitTokens}; reason ${triggerReason}).` +
      `${compactedNoteEn}` +
      ` Immediately pause the current task in place (even if halfway done; do not continue editing code, running tests/searches, or writing long prose) and execute a fast Codex-style seamless handoff immediately:` +
      ` 1) Read the active template (${promptLabelEn}) and write a fast, concise ~400-1,000 word Codex-style seamless brief into \`handoff_summary.md\` under the current session scratch directory (NO long manual \`<!-- EPISODE_DIGEST -->\` needed — \`handoff.mjs\` automatically extracts an objective transcript skeleton; record exact pause point, immediate next action, exact file/symbol/line anchors to prevent re-reading entire files, old ID \`${conversationId}\`, and transcript path \`${transcriptPath}\`; never read full transcripts);` +
      ` 2) Run \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<summary file path>"\` to create the \`(Part N)\` continuation conversation preserving the original title;` +
      ` 3) Reply with the clickable link \`[<newTitle>](conversation://<newConversationId>)\` and stop working in this old conversation.`
    );
  }

  if (isSoft) {
    const runway = Math.max(0, hardThreshold - usedTokens);
    return (
      `[AUTO_HANDOFF_ADVISORY] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
      ` (entered soft advisory zone: ${thresholdSpanEn}, source ${resolved.source}; ~${runway} tokens remaining before forced takeover; request budget ${budgetTokens} / window limit ${limitTokens}).` +
      ` This is a one-time advisory to choose a clean handoff moment:` +
      ` do NOT abort mid-step if you are wrapping up an atomic edit, test, or local step;` +
      ` once the current sub-task concludes or before starting the next large phase (and before the remaining runway runs out), proactively follow the \`handoff\` skill (if usage reaches hard threshold ${hardThreshold} tokens or triggers native compaction, forced takeover will pause execution immediately):` +
      ` 1) Read the active template (${promptLabelEn}) and write a high-fidelity summary plus trailing \`<!-- EPISODE_DIGEST -->\` into \`handoff_summary.md\` under the current session scratch directory (include old ID \`${conversationId}\` and transcript path \`${transcriptPath}\`; never read the full transcript);` +
      ` 2) Run \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<summary file path>"\` to create the \`(Part N)\` continuation conversation;` +
      ` 3) Reply with the clickable link \`[<newTitle>](conversation://<newConversationId>)\` and stop expanding the old session.`
    );
  }

  return (
    `[AUTO_HANDOFF_TRIGGERED] Active model "${modelLabel}" context has reached ${usedTokens} tokens` +
    ` (${thresholdSpanEn}, source ${resolved.source}; request budget ${budgetTokens} / window limit ${limitTokens}; reason ${triggerReason}).` +
    `${compactedNoteEn}` +
    ` Immediately pause the current task in place (even if halfway done; do not continue editing code, running tests/searches, or writing long prose) and execute the \`handoff\` skill immediately:` +
    ` 1) Read the active summary template (${promptLabelEn}) and write a high-fidelity structured summary into \`handoff_summary.md\` under the current session scratch directory (include the forward handoff brief plus trailing \`<!-- EPISODE_DIGEST -->\` archived separately without using next-gen context; record exact pause point, pending tasks, old ID \`${conversationId}\`, and transcript path \`${transcriptPath}\`; never read full transcripts);` +
    ` 2) Run \`node "${handoffScriptPath}" --conversation-id "${conversationId}" --summary-file "<summary file path>"\` to create the \`(Part N)\` continuation conversation preserving the original title;` +
    ` 3) Reply with the clickable link \`[<newTitle>](conversation://<newConversationId>)\` and stop working in this old conversation.`
  );
}

export function buildSubagentRelayMessage({
  conversationId,
  parentConversationId = "",
  report,
  resolved,
  config,
  triggerReason,
  triggerLevel = "hard",
  transcriptPath,
  relayScriptPath,
}) {
  const lang = normalizeLanguage(config?.language ?? resolved?.language);
  const usedTokens = report.used_tokens;
  const isSoft = triggerLevel === "soft";
  const hardThreshold = resolved.threshold;
  const softThreshold = resolved.softThreshold ?? hardThreshold;
  const hasSoftZone = Boolean(resolved.hasSoftZone && softThreshold < hardThreshold);
  const ownerId = String(parentConversationId || "").trim();
  const relayHeader = `<!-- AUTO_HANDOFF_SUBAGENT_RELAY prev=${conversationId}${ownerId ? ` owner=${ownerId}` : ""} -->`;
  const ownerFlag = ownerId ? ` --owner-id "${ownerId}"` : "";

  if (lang === "zh") {
    const budgetTokens = report.request_budget_tokens || "未知";
    const limitTokens = report.limit_tokens || "未知";
    const modelLabel = String(report.model || report.model_id || "未知模型");
    const thresholdSpan = hasSoftZone
      ? `软提醒 ${softThreshold} / 硬接管 ${hardThreshold}`
      : `阈值 ${hardThreshold}`;
    const compactedNote = report.compacted
      ? " ⚠️ 当前子代理已触发原生压缩（compacted=true），建议立刻切接力防止失忆。"
      : "";

    if (config.mode === "remind_only") {
      return (
        `[AUTO_HANDOFF_SUBAGENT_REMINDER] 当前子代理「${modelLabel}」上下文已达 ${usedTokens} tokens` +
        `（${thresholdSpan}，来源 ${resolved.source}；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}）。` +
        `${compactedNote}` +
        ` 当前处于 \`remind_only\` 模式：**严禁调用 \`handoff.mjs\` 或 \`CreateConversation\` 创建顶层对话**；若需换代接力，可在回复中附带 \`[SUBAGENT_RELAY_REQUIRED]\` 与 \`${relayHeader}\` 及约 400–800 字 Codex 工作记忆卡片，请父会话派兄弟子代理继续。`
      );
    }

    if (isSoft) {
      const runway = Math.max(0, hardThreshold - usedTokens);
      return (
        `[AUTO_HANDOFF_SUBAGENT_ADVISORY] 当前子代理「${modelLabel}」上下文已达 ${usedTokens} tokens` +
        `（进入软提醒区间：${thresholdSpan}，来源 ${resolved.source}；距硬线还剩约 ${runway} tokens；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}）。` +
        ` 本条为【子代理 Codex 扁平接力择机提示】，只提醒一次：**严禁调用 \`handoff.mjs\` 或 \`CreateConversation\`（会污染主列表并脱离父子等待链）**。` +
        ` 请先干净完成当前正在收尾的原子步骤，准备开启下一阶段前或硬线前立即收口并向父会话回传接力包：` +
        `1) 凝练约 400–800 字 Codex 风格工作记忆卡片（含已完成、未完成清单、精确文件路径/符号/行号锚点、Dead Ends 与原日志路径 \`${transcriptPath}\`；若有写入/命令权限，可写入 \`scratch/handoff_summary.md\` 并运行 \`node "${relayScriptPath}" --conversation-id "${conversationId}"${ownerFlag} --summary-file "<卡片路径>"\` 记入独立子代理序列）；` +
        `2) 在回传父会话的消息开头包含标记 \`[SUBAGENT_RELAY_REQUIRED]\` 与 \`${relayHeader}\`，提示父会话派生新兄弟子代理无缝接力。`
      );
    }

    return (
      `[AUTO_HANDOFF_SUBAGENT_RELAY] 当前子代理「${modelLabel}」上下文已达 ${usedTokens} tokens` +
      `（${thresholdSpan}，来源 ${resolved.source}；请求预算 ${budgetTokens} / 窗口上限 ${limitTokens}；触发原因 ${triggerReason}）。` +
      `${compactedNote}` +
      ` 请立即原地暂停手头任务（禁止继续改代码、跑后续测试或深挖长文，**严禁调用 \`handoff.mjs\` 或 \`CreateConversation\`**），立即走 Codex 扁平接力收口：` +
      `1) 凝练约 400–800 字高密度 Codex 工作记忆卡片（含中断现场、已完成项、剩余待办、精确文件/符号/行号锚点、Dead Ends 及原日志 \`${transcriptPath}\`；若有命令权限，建议写至 \`scratch/handoff_summary.md\` 并运行 \`node "${relayScriptPath}" --conversation-id "${conversationId}"${ownerFlag} --summary-file "<卡片路径>"\` 将本节点记入独立子代理序列与 FTS5 索引）；` +
      `2) 立即结束当前子代理并返回结果给父会话，消息首行请附带 \`[SUBAGENT_RELAY_REQUIRED]\` 与 \`${relayHeader}\` 及完整 Codex 卡片，由父会话立刻派生同级兄弟子代理继续推进。`
    );
  }

  const budgetTokens = report.request_budget_tokens || "unknown";
  const limitTokens = report.limit_tokens || "unknown";
  const modelLabel = String(report.model || report.model_id || "Unknown Model");
  const thresholdSpanEn = hasSoftZone
    ? `soft ${softThreshold} / hard ${hardThreshold}`
    : `threshold ${hardThreshold}`;
  const compactedNoteEn = report.compacted
    ? " Native compaction (compacted=true) was detected in this subagent; relay immediately to avoid amnesia."
    : "";

  if (config.mode === "remind_only") {
    return (
      `[AUTO_HANDOFF_SUBAGENT_REMINDER] Subagent "${modelLabel}" context has reached ${usedTokens} tokens` +
      ` (${thresholdSpanEn}, source ${resolved.source}; request budget ${budgetTokens} / window limit ${limitTokens}).` +
      `${compactedNoteEn}` +
      ` Mode is "remind_only" — NEVER call \`handoff.mjs\` or \`CreateConversation\`. If a relay is needed, finish cleanly and return \`[SUBAGENT_RELAY_REQUIRED]\` with \`${relayHeader}\` and a concise 400-800 word Codex working-memory packet to the parent session.`
    );
  }

  if (isSoft) {
    const runway = Math.max(0, hardThreshold - usedTokens);
    return (
      `[AUTO_HANDOFF_SUBAGENT_ADVISORY] Subagent "${modelLabel}" context has reached ${usedTokens} tokens` +
      ` (entered soft advisory zone: ${thresholdSpanEn}, source ${resolved.source}; ~${runway} tokens before hard takeover; request budget ${budgetTokens} / window limit ${limitTokens}).` +
      ` This is a one-time Codex-style flat relay advisory: **NEVER call \`handoff.mjs\` or \`CreateConversation\`** (subagents must stay off the top-level conversation list).` +
      ` Finish your current in-flight atomic step cleanly, then return a relay packet before starting the next phase:` +
      ` 1) Write a concise 400-800 word Codex working-memory brief (completed work, remaining checklist, exact file/symbol/line anchors, dead ends, and transcript \`${transcriptPath}\`; if file/shell tools are available, save to \`scratch/handoff_summary.md\` and run \`node "${relayScriptPath}" --conversation-id "${conversationId}"${ownerFlag} --summary-file "<brief path>"\` to archive this step in the isolated subagent sequence);` +
      ` 2) Return your response to the parent session prefixed with \`[SUBAGENT_RELAY_REQUIRED]\` and \`${relayHeader}\` so the parent spawns a fresh sibling subagent to continue.`
    );
  }

  return (
    `[AUTO_HANDOFF_SUBAGENT_RELAY] Subagent "${modelLabel}" context has reached ${usedTokens} tokens` +
    ` (${thresholdSpanEn}, source ${resolved.source}; request budget ${budgetTokens} / window limit ${limitTokens}; reason ${triggerReason}).` +
    `${compactedNoteEn}` +
    ` Immediately pause the task in place (do NOT edit more files or run more searches/tests, and **NEVER call \`handoff.mjs\` or \`CreateConversation\`**) and emit a Codex-style flat relay packet:` +
    ` 1) Compose a concise 400-800 word Codex working-memory brief (exact pause point, completed items, remaining checklist, exact file/symbol/line anchors, dead ends, and transcript \`${transcriptPath}\`; if file/shell tools are available, write to \`scratch/handoff_summary.md\` and run \`node "${relayScriptPath}" --conversation-id "${conversationId}"${ownerFlag} --summary-file "<brief path>"\` to register this checkpoint in the isolated subagent sequence);` +
    ` 2) Immediately return your reply to the parent session starting with \`[SUBAGENT_RELAY_REQUIRED]\` and \`${relayHeader}\` plus the full Codex brief so the parent spawns a fresh sibling subagent to resume.`
  );
}

export function evaluateHookDecision({
  payload = {},
  conversationId,
  report,
  config,
  state = {},
  envThresholdRaw = readDualEnv(
    process.env,
    "CONTEXT_RELAY_THRESHOLD",
    "AUTO_HANDOFF_THRESHOLD"
  ),
  envSoftThresholdRaw = readDualEnv(
    process.env,
    "CONTEXT_RELAY_SOFT_THRESHOLD",
    "AUTO_HANDOFF_SOFT_THRESHOLD"
  ),
}) {
  const hookEventName = String(payload?.hookEventName || "").trim();
  const isStop = hookEventName === "Stop";

  if (isStop) {
    if (config?.mode !== "continue") {
      return { shouldTrigger: false, reason: "stop-remind-only", isStop: true };
    }
    if (payload?.continuationActive) {
      return { shouldTrigger: false, reason: "stop-continuation-active", isStop: true };
    }
    const termReason = String(payload?.terminationReason || "").trim();
    if (termReason && termReason !== "NO_TOOL_CALL") {
      return { shouldTrigger: false, reason: `stop-term-${termReason}`, isStop: true };
    }
    if (state?.[conversationId]?.handoffAt) {
      return { shouldTrigger: false, reason: "stop-already-handed-off", isStop: true };
    }
  }

  const evalResult = evaluateHandoffTrigger({
    conversationId,
    report,
    config,
    state,
    envThresholdRaw,
    envSoftThresholdRaw,
  });

  if (isStop && evalResult.triggerLevel === "soft") {
    return {
      shouldTrigger: false,
      reason: "stop-soft-zone-only",
      triggerLevel: "soft",
      resolved: evalResult.resolved,
      isStop: true,
    };
  }

  return {
    ...evalResult,
    isStop,
  };
}

export function buildHookOutput({ isStop, systemMessage }) {
  if (isStop) {
    return {
      decision: "continue",
      reason: systemMessage,
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage,
        },
      },
    ],
  };
}

function outputEmpty() {
  process.stdout.write("{}\n");
}

async function main() {
  if (
    readDualEnv(
      process.env,
      "CONTEXT_RELAY_DISABLE",
      "AUTO_HANDOFF_DISABLE"
    ) === "1"
  ) {
    outputEmpty();
    return;
  }

  const rawInput = await readStdin();
  let payload = {};
  try {
    if (rawInput && rawInput.trim()) {
      payload = JSON.parse(rawInput);
    }
  } catch {
    payload = {};
  }

  const conversationId = extractConversationId(payload, process.env);
  if (!UUID_RE.test(conversationId)) {
    outputEmpty();
    return;
  }

  const preferredAppDir = inferAppDirFromPath(
    payload.transcriptPath || payload.artifactDirectoryPath || ""
  );
  const config = readConfig();
  const subagentMode = resolveEffectiveSubagentMode(config, process.env);
  const hookEventName = String(payload?.hookEventName || "").trim();

  const subMeta = await inspectConversationSubagent(conversationId, preferredAppDir);
  if (subMeta?.isSubagent) {
    if (subagentMode === "skip") {
      outputEmpty();
      return;
    }
    if (subagentMode === "codex_relay" && hookEventName === "Stop") {
      outputEmpty();
      return;
    }
  }

  const report = await generateContextReport({
    conversationId,
    appDir: preferredAppDir,
  });
  const isSubagentSession = Boolean(subMeta?.isSubagent || report?.is_subagent);
  if (isSubagentSession) {
    if (subagentMode === "skip") {
      outputEmpty();
      return;
    }
    if (subagentMode === "codex_relay" && hookEventName === "Stop") {
      outputEmpty();
      return;
    }
  }
  const parentConversationId =
    subMeta?.parentConversationId || report?.parent_conversation_id || "";

  const statePath = getStatePath();
  const legacyStatePath = getLegacyStatePath();
  const isDryRun =
    readDualEnv(process.env, "CONTEXT_RELAY_DRY_RUN", "AUTO_HANDOFF_DRY_RUN") ===
    "1";
  const state = fs.existsSync(statePath)
    ? readJsonSafe(statePath, {})
    : readJsonSafe(legacyStatePath, {});

  const evalResult = evaluateHookDecision({
    payload,
    conversationId,
    report,
    config,
    state,
  });

  if (!evalResult.shouldTrigger) {
    outputEmpty();
    return;
  }

  if (!isDryRun) {
    const now = new Date().toISOString();
    try {
      updateJsonLocked(
        statePath,
        (curState) => {
          const next =
            curState && typeof curState === "object" && !Array.isArray(curState)
              ? curState
              : {};
          const prev =
            next[conversationId] && typeof next[conversationId] === "object"
              ? next[conversationId]
              : {};
          const subMetaPatch = isSubagentSession
            ? {
                kind: "subagent",
                ...(parentConversationId ? { ownerConversationId: parentConversationId } : {}),
              }
            : {};
          if (evalResult.triggerLevel === "soft") {
            next[conversationId] = {
              ...prev,
              ...subMetaPatch,
              softLastTokens: report.used_tokens,
              softTriggeredAt: now,
            };
          } else {
            next[conversationId] = {
              ...prev,
              ...subMetaPatch,
              lastTokens: report.used_tokens,
              triggeredAt: now,
              triggeredReason: evalResult.triggerReason,
              compactedTriggered: Boolean(
                prev.compactedTriggered || evalResult.hitCompacted
              ),
            };
          }
          return next;
        },
        {},
        { seedFromPath: legacyStatePath }
      );
    } catch {
      // Fail-open on state write error
    }
  }

  const promptInfo = getActivePromptInfo({
    conversationId,
    language: config.language,
    seamlessMode: Boolean(config.seamlessMode),
  });
  const { transcriptPath } = findTranscriptPaths(
    conversationId,
    report.app_dir || preferredAppDir || ""
  );
  const handoffScriptPath = path.join(PLUGIN_ROOT, "scripts", "handoff.mjs");
  const relayScriptPath = path.join(PLUGIN_ROOT, "scripts", "subagent-relay.mjs");
  const systemMessage =
    isSubagentSession && subagentMode === "codex_relay"
      ? buildSubagentRelayMessage({
          conversationId,
          parentConversationId,
          report,
          resolved: evalResult.resolved,
          config,
          triggerReason: evalResult.triggerReason,
          triggerLevel: evalResult.triggerLevel,
          transcriptPath,
          relayScriptPath,
        })
      : buildSystemMessage({
          conversationId,
          report,
          resolved: evalResult.resolved,
          config,
          triggerReason: evalResult.triggerReason,
          triggerLevel: evalResult.triggerLevel,
          promptInfo,
          transcriptPath,
          handoffScriptPath,
        });

  const output = buildHookOutput({
    isStop: evalResult.isStop,
    systemMessage,
  });
  process.stdout.write(JSON.stringify(output) + "\n");
}

if (isMainEntry(import.meta.url)) {
  main().catch(() => {
    outputEmpty();
  });
}
