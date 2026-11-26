#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getStatePath, findTranscriptPaths, getDigestPath } from "../lib/paths.mjs";
import { normalizeLanguage, readConfig } from "../lib/config.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import { getChainForConversation, recordHandoffLink } from "../lib/chains.mjs";
import {
  buildEpisodeDigestDocument,
  extractObjectiveSkeleton,
  splitSummaryAndDigest,
} from "../lib/digest.mjs";
import { syncIndexForNodes } from "../lib/history-index.mjs";
import {
  getActivePromptInfo,
  bindConversationTemplate,
} from "../lib/prompt-loader.mjs";

/**
 * Compute continuation conversation title by preserving original title
 * and appending/incrementing `(Part N)` (en) or `(续N)` (zh), while smoothly
 * converting suffixes when switching languages across generations.
 */
export function computeNextTitle(origTitle, language = "en") {
  const lang = normalizeLanguage(language);
  const raw = String(origTitle || "").trim();

  let base = raw;
  let partNum = 0;

  const zhMatch = raw.match(/^(.*?)\s*\(续(\d+)\)$/);
  const partMatch = raw.match(/^(.*?)\s*\(Part\s+(\d+)\)$/i);
  const contMatch = raw.match(/^(.*?)\s*\(Cont\.?\s*(\d+)\)$/i);

  if (zhMatch) {
    base = zhMatch[1].trim();
    partNum = Number(zhMatch[2]) + 1;
  } else if (partMatch) {
    base = partMatch[1].trim();
    partNum = Number(partMatch[2]);
  } else if (contMatch) {
    base = contMatch[1].trim();
    partNum = Number(contMatch[2]) + 1;
  }

  if (lang === "zh") {
    const cleanBase = base || "未命名对话";
    if (partNum >= 1) {
      return `${cleanBase} (续${partNum})`;
    }
    return `${cleanBase} (续1)`;
  }

  const cleanBase = base || "Untitled Conversation";
  if (partNum >= 1) {
    return `${cleanBase} (Part ${partNum + 1})`;
  }
  return `${cleanBase} (Part 2)`;
}

export function buildHandoffPrompt({
  origTitle,
  currentId,
  absSummaryPath,
  summaryContent,
  transcriptPath,
  fullTranscriptPath,
  fullExists,
  compacted,
  templateName = "",
  templateScope = "",
  language = "en",
}) {
  const lang = normalizeLanguage(language);

  if (lang === "zh") {
    const lines = [
      `这是从上一轮对话（[${origTitle}](conversation://${currentId})，ID: \`${currentId}\`）无缝交接过来的续接会话。`,
      `请先完整阅读以下交接大总结（完整存档路径：\`${absSummaryPath}\`）。**你的第一目的是明确“原始目标 / 初代总目标”与用户核心硬约束，锚定当前所处阶段与中断现场后，立即按规划大纲与“下一步立即动作”继续推进未完成任务（禁止偏离总目标、推翻已有进展或只停留在复述总结）**。`,
      "",
      `> [!NOTE] 旧对话记录与防爆上下文规则`,
      `> - 旧对话 ID：\`${currentId}\``,
      `> - 旧对话日志路径：\`${transcriptPath}\`${fullExists ? `（完整字段日志：\`${fullTranscriptPath}\`）` : ""}`,
    ];

    if (templateName && ["explicit", "conversation", "chain"].includes(templateScope)) {
      lines.push(
        `> - **本链总结模板**：\`${templateName}\`（后续 \`(续N)\` 将自动沿用此模板，可在 Auto Handoff 面板「总结模板」页随时调整）`
      );
    }

    lines.push(
      `> - **何时回查**：若下文总结未能覆盖当前所需的早期原话、决策缘由、参数或报错细节，**请勿凭记忆猜测或直接回答“未记录”**，先通过 MCP 工具查证后再作答（工作区代码现状仍以实时读取文件为准）。`,
      `> - **禁止直接读取旧对话 transcript 全文**。推荐渐进回查漏斗：1) \`handoff_timeline(conversationId="${currentId}", scope="chain")\` 免猜词纵览各代「本代历程档案」（或 \`handoff_list_chain\` 查看完整谱系）；2) \`handoff_search_chain(conversationId="${currentId}", query="...")\` / \`handoff_search\`（支持 \`types="chat_only"\`、\`scope="digests"\`、\`order="newest"\`）；3) \`handoff_slice\` 按窄范围切原文。`
    );

    if (compacted) {
      lines.push(
        `> - ⚠️ **原生压缩警示**：原对话在交接前已经发生过原生压缩（checkpoint），部分早期细节可能未进入摘要；若对早期约束、用户原话或历史改动有疑问，请优先用 \`handoff_search_chain\` / \`handoff_search\` 回查原始日志。`
      );
    }

    lines.push("", summaryContent);
    return lines.join("\n");
  }

  const lines = [
    `This is a seamless continuation from the previous conversation ([${origTitle}](conversation://${currentId}), ID: \`${currentId}\`).`,
    `Please read the full handoff summary below first (saved at: \`${absSummaryPath}\`). **Your first priority is to align with the Original Root Goal and hard user constraints, anchor on the current stage and pause point, and immediately continue advancing the remaining tasks according to the plan and Immediate Next Actions (do not drift from the root goal, redo completed work, or stop at merely restating this summary).**`,
    "",
    `> [!NOTE] Previous Session Lineage & Context-Safe Recall Rules`,
    `> - Previous conversation ID: \`${currentId}\``,
    `> - Previous transcript path: \`${transcriptPath}\`${fullExists ? ` (full log: \`${fullTranscriptPath}\`)` : ""}`,
  ];

  if (templateName && ["explicit", "conversation", "chain"].includes(templateScope)) {
    lines.push(
      `> - **Chain Summary Template**: \`${templateName}\` (subsequent continuations automatically inherit this template; adjustable anytime in the Auto Handoff "Templates" tab)`
    );
  }

  lines.push(
    `> - **When to recall**: If the summary below lacks earlier verbatim wording, rationale, parameters, or error details needed now, **never guess or claim "not recorded"** — verify using the MCP tools first (for current code or file state, always read live workspace files directly).`,
    `> - **Never read full transcript files directly**. Recommended progressive recall funnel: 1) \`handoff_timeline(conversationId="${currentId}", scope="chain")\` to browse per-generation episode digests without guessing keywords (or \`handoff_list_chain\` for full lineage); 2) \`handoff_search_chain(conversationId="${currentId}", query="...")\` / \`handoff_search\` (supports \`types="chat_only"\`, \`scope="digests"\`, \`order="newest"\`); 3) \`handoff_slice\` for bounded line ranges.`
  );

  if (compacted) {
    lines.push(
      `> - ⚠️ **Native Compaction Alert**: The previous session suffered native compaction (checkpoint) before handoff, so some early details may have been evicted. Use \`handoff_search_chain\` / \`handoff_search\` to verify early constraints or logs before acting.`
    );
  }

  lines.push("", summaryContent);
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    summaryFile: "",
    digestFile: "",
    model: "",
    template: "",
    conversationId: "",
    lang: "",
    resolvePrompt: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--summary-file" && i + 1 < argv.length) {
      opts.summaryFile = argv[++i];
    } else if (arg === "--digest-file" && i + 1 < argv.length) {
      opts.digestFile = argv[++i];
    } else if (arg === "--model" && i + 1 < argv.length) {
      opts.model = argv[++i];
    } else if ((arg === "--template" || arg === "-t") && i + 1 < argv.length) {
      opts.template = argv[++i];
    } else if (arg === "--conversation-id" && i + 1 < argv.length) {
      opts.conversationId = argv[++i];
    } else if ((arg === "--lang" || arg === "-l") && i + 1 < argv.length) {
      opts.lang = argv[++i];
    } else if (arg === "--resolve-prompt") {
      opts.resolvePrompt = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

function normalizeBaseUrl(addr) {
  const trimmed = String(addr || "").trim();
  if (!trimmed) {
    throw new Error("ANTIGRAVITY_LS_ADDRESS is not set");
  }
  return trimmed.startsWith("http://") || trimmed.startsWith("https://")
    ? trimmed.replace(/\/+$/, "")
    : `http://${trimmed}`;
}

async function callConversationService(baseUrl, csrfToken, method, body) {
  const url = `${baseUrl}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${method} failed: HTTP ${res.status} ${text}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function recordHandoffChain({ oldId, newId, absSummaryPath, origTitle, newTitle }) {
  const statePath = getStatePath();
  const state = readJsonSafe(statePath, {});
  const now = new Date().toISOString();

  state[oldId] = {
    ...(state[oldId] || {}),
    title: origTitle,
    handoffAt: now,
    nextConversationId: newId,
    summaryPath: absSummaryPath,
  };
  state[newId] = {
    ...(state[newId] || {}),
    title: newTitle,
    parentConversationId: oldId,
    parentSummaryPath: absSummaryPath,
    createdFromHandoffAt: now,
  };

  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    // Non-fatal
  }
}

function runDryRun() {
  assert.equal(computeNextTitle("Demo", "en"), "Demo (Part 2)");
  assert.equal(computeNextTitle("Demo (Part 2)", "en"), "Demo (Part 3)");
  assert.equal(computeNextTitle("  ", "en"), "Untitled Conversation (Part 2)");
  assert.equal(computeNextTitle("对话A (续1)", "en"), "对话A (Part 3)");

  assert.equal(computeNextTitle("对话A", "zh"), "对话A (续1)");
  assert.equal(computeNextTitle("对话A (续1)", "zh"), "对话A (续2)");
  assert.equal(computeNextTitle("  ", "zh"), "未命名对话 (续1)");
  assert.equal(computeNextTitle("项目排查 (续9)", "zh"), "项目排查 (续10)");
  assert.equal(computeNextTitle("Demo (Part 2)", "zh"), "Demo (续2)");

  const samplePromptEn = buildHandoffPrompt({
    origTitle: "Demo Project",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/handoff_summary.md",
    summaryContent: "# Handoff Summary\nTest body",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: true,
    compacted: true,
    language: "en",
  });
  assert.ok(samplePromptEn.includes("handoff_search"));
  assert.ok(samplePromptEn.includes("Native Compaction Alert"));
  assert.ok(!/[\u4e00-\u9fff]/.test(samplePromptEn));

  const samplePromptZh = buildHandoffPrompt({
    origTitle: "测试项目",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/handoff_summary.md",
    summaryContent: "# 交接大总结\n测试内容",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: true,
    compacted: true,
    language: "zh",
  });
  assert.ok(samplePromptZh.includes("handoff_search"));
  assert.ok(samplePromptZh.includes("原生压缩警示"));

  console.log(
    JSON.stringify({
      ok: true,
      dryRun: true,
      cases: [
        ["Demo (en)", computeNextTitle("Demo", "en")],
        ["Demo (Part 2) (en)", computeNextTitle("Demo (Part 2)", "en")],
        ["对话A (zh)", computeNextTitle("对话A", "zh")],
        ["对话A (续1) (zh)", computeNextTitle("对话A (续1)", "zh")],
      ],
    })
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dryRun) {
    runDryRun();
    return;
  }

  const config = readConfig();
  const effectiveLang = normalizeLanguage(opts.lang || config.language);
  const envConvId = String(
    opts.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || ""
  ).trim();

  if (opts.resolvePrompt) {
    const info = getActivePromptInfo({
      conversationId: envConvId,
      templateQuery: opts.template,
      language: effectiveLang,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          language: effectiveLang,
          id: info.id,
          name: info.name,
          description: info.description,
          builtin: info.builtin,
          isCustom: info.isCustom,
          scope: info.scope,
          inheritedFrom: info.inheritedFrom,
          path: info.path,
          content: info.content,
        },
        null,
        2
      )
    );
    return;
  }

  if (!opts.summaryFile) {
    throw new Error("Missing required flag: --summary-file <path>");
  }

  const absSummaryPath = path.resolve(opts.summaryFile);
  if (!fs.existsSync(absSummaryPath)) {
    throw new Error(`Summary file not found: ${absSummaryPath}`);
  }
  const rawSummaryFileText = fs.readFileSync(absSummaryPath, "utf8").trim();
  if (!rawSummaryFileText) {
    throw new Error(`Summary file is empty: ${absSummaryPath}`);
  }
  const split = splitSummaryAndDigest(rawSummaryFileText);
  const summaryContent = split.summaryContent;
  let modelDigestText = split.episodeDigest;
  if (opts.digestFile) {
    const absDigestInput = path.resolve(opts.digestFile);
    if (fs.existsSync(absDigestInput)) {
      const explicitDigest = fs.readFileSync(absDigestInput, "utf8").trim();
      if (explicitDigest) modelDigestText = explicitDigest;
    }
  }
  if (split.hasEpisodeDigest && summaryContent) {
    try {
      fs.writeFileSync(absSummaryPath, summaryContent + "\n", "utf8");
    } catch {
      // Non-fatal
    }
  }

  const baseUrl = normalizeBaseUrl(process.env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  const currentId = envConvId;

  if (!csrfToken) {
    throw new Error("ANTIGRAVITY_CSRF_TOKEN is not set");
  }
  if (!currentId) {
    throw new Error("ANTIGRAVITY_CONVERSATION_ID is not set");
  }

  const activePrompt = getActivePromptInfo({
    conversationId: currentId,
    templateQuery: opts.template,
    language: effectiveLang,
  });
  const report = await generateContextReport({ conversationId: currentId });
  const getResp = await callConversationService(
    baseUrl,
    csrfToken,
    "GetConversation",
    { conversationId: currentId }
  );
  const conv = getResp.conversation || getResp;
  const origTitle =
    conv?.annotations?.title ||
    conv?.state?.summary ||
    (effectiveLang === "zh" ? "未命名对话" : "Untitled Conversation");
  const newTitle = computeNextTitle(origTitle, effectiveLang);

  const projectId =
    conv?.metadata?.projectId ||
    String(process.env.ANTIGRAVITY_PROJECT_ID || "").trim() ||
    undefined;
  const environmentId = conv?.metadata?.environmentId || undefined;

  const existingTags = Array.isArray(conv?.annotations?.tags)
    ? conv.annotations.tags
    : Array.isArray(conv?.metadata?.tags)
      ? conv.metadata.tags
      : [];
  const tags = Array.from(new Set([...existingTags, "handoff"]));

  const transcriptInfo = findTranscriptPaths(currentId, report?.app_dir || "");
  const sourceTranscriptPath = transcriptInfo.exists
    ? transcriptInfo.transcriptPath
    : transcriptInfo.fullExists
      ? transcriptInfo.fullTranscriptPath
      : "";
  const skeleton = await extractObjectiveSkeleton(sourceTranscriptPath, {
    language: effectiveLang,
  });
  const prevChainInfo = getChainForConversation(
    currentId,
    report?.app_dir || transcriptInfo.appDir || ""
  );
  const curNodeInChain = (prevChainInfo.chain || []).find(
    (n) => n.conversationId.toLowerCase() === currentId.toLowerCase()
  );
  const currentGeneration = curNodeInChain ? curNodeInChain.generation : 0;

  const digestPath = getDigestPath(currentId);
  if (digestPath) {
    try {
      fs.mkdirSync(path.dirname(digestPath), { recursive: true });
      const digestDoc = buildEpisodeDigestDocument({
        conversationId: currentId,
        title: origTitle,
        generation: currentGeneration,
        model: report && !report.error ? String(report.model || report.model_id || "") : "",
        handoffAt: new Date().toISOString(),
        modelDigestText,
        skeleton,
        summaryPath: absSummaryPath,
        language: effectiveLang,
      });
      fs.writeFileSync(digestPath, digestDoc, "utf8");
    } catch {
      // Non-fatal
    }
  }

  const handoffPrompt = buildHandoffPrompt({
    origTitle,
    currentId,
    absSummaryPath,
    summaryContent,
    transcriptPath: transcriptInfo.transcriptPath,
    fullTranscriptPath: transcriptInfo.fullTranscriptPath,
    fullExists: Boolean(transcriptInfo.fullExists),
    compacted: Boolean(report?.compacted),
    templateName: activePrompt.name,
    templateScope: activePrompt.scope,
    language: effectiveLang,
  });

  const baseBody = {
    title: newTitle,
    tags,
    prompt: [{ text: handoffPrompt }],
    ...(projectId ? { projectId } : {}),
    ...(projectId && environmentId ? { environmentId } : {}),
  };

  const targetModel =
    opts.model || (report && !report.error ? String(report.model_id || "").trim() : "");

  let createResp;
  let modelInherited = false;
  if (targetModel) {
    try {
      createResp = await callConversationService(
        baseUrl,
        csrfToken,
        "CreateConversation",
        { ...baseBody, model: targetModel }
      );
      modelInherited = true;
    } catch {
      createResp = await callConversationService(
        baseUrl,
        csrfToken,
        "CreateConversation",
        baseBody
      );
    }
  } else {
    createResp = await callConversationService(
      baseUrl,
      csrfToken,
      "CreateConversation",
      baseBody
    );
  }

  const newConv = createResp.conversation || createResp;
  const newConversationId = newConv?.id;
  if (!newConversationId) {
    throw new Error(
      `CreateConversation did not return an id: ${JSON.stringify(createResp)}`
    );
  }

  recordHandoffChain({
    oldId: currentId,
    newId: newConversationId,
    absSummaryPath,
    origTitle,
    newTitle,
  });

  if (["explicit", "conversation", "chain"].includes(activePrompt.scope)) {
    if (activePrompt.scope === "explicit") {
      bindConversationTemplate(currentId, activePrompt.id);
    }
    bindConversationTemplate(newConversationId, activePrompt.id);
  }

  recordHandoffLink({
    oldId: currentId,
    newId: newConversationId,
    origTitle,
    newTitle,
    modelId: report && !report.error ? String(report.model_id || "").trim() : targetModel,
    model: report && !report.error ? String(report.model || "").trim() : "",
    appDir: report?.app_dir || transcriptInfo.appDir || "antigravity",
    oldTranscriptPath: transcriptInfo.transcriptPath,
    oldFullTranscriptPath: transcriptInfo.fullTranscriptPath,
    summaryPath: absSummaryPath,
    digestPath,
    stats: skeleton?.stats || null,
    templateId: activePrompt.id,
    templateName: activePrompt.name,
    compacted: Boolean(report?.compacted),
  });

  try {
    const updatedChain = getChainForConversation(
      newConversationId,
      report?.app_dir || transcriptInfo.appDir || ""
    );
    await syncIndexForNodes(updatedChain.chain || []);
  } catch {
    // Index warm-up is best-effort
  }

  console.log(
    JSON.stringify({
      ok: true,
      language: effectiveLang,
      mode: config.mode,
      oldConversationId: currentId,
      newConversationId,
      originalTitle: origTitle,
      newTitle,
      model: modelInherited ? targetModel : "default",
      modelInherited,
      template: {
        id: activePrompt.id,
        name: activePrompt.name,
        scope: activePrompt.scope,
      },
      transcriptPath: transcriptInfo.transcriptPath,
      summaryPath: absSummaryPath,
      digestPath,
      hasModelDigest: Boolean(modelDigestText),
      link: `[${newTitle}](conversation://${newConversationId})`,
    })
  );
}

const isEntry =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
