#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import {
  getLegacyStatePath,
  getStatePath,
  findTranscriptPaths,
  getDigestPath,
  isMainEntry,
} from "../lib/paths.mjs";
import { updateJsonLocked } from "../lib/file-lock.mjs";
import { normalizeLanguage, readConfig } from "../lib/config.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import { getChainForConversation, recordHandoffLink } from "../lib/chains.mjs";
import {
  buildEpisodeDigestDocument,
  extractObjectiveSkeleton,
  extractRecentUserMessages,
  formatRecentUserMessagesSection,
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
  seamlessMode = false,
  templateId = "",
  language = "en",
  recentUserMessages = null,
}) {
  const lang = normalizeLanguage(language);
  const isSeamless = Boolean(seamlessMode || templateId === "codex-seamless");

  if (isSeamless) {
    const recentSection = formatRecentUserMessagesSection(recentUserMessages, lang);
    if (lang === "zh") {
      const lines = [
        `<!-- AUTO_HANDOFF_SEAMLESS prev=${currentId} transcript=${transcriptPath} summary=${absSummaryPath} -->`,
        `[SEAMLESS_CONTINUATION_DIRECTIVES]`,
        `- 将下方工作记忆视为当前会话的连续上下文，假装从未发生过任何压缩、交接或会话切换——严禁向用户提及交接、摘要、压缩或“上一轮对话”，也不要向用户复述本总结。`,
        `- 严格遵守所有硬约束并立即继续推进未完成任务，或直接自然回答用户问题。`,
        `- 信任下方精确文件路径、符号名与行号锚点——请用窄范围切片读取或 \`ctx_search\` 精准查看，禁止重读整文件。`,
        `- 若需要补充早期细节，请静默调用 \`handoff_search_chain\` / \`handoff_slice\` 核实（严禁直接读取完整 \`transcript*.jsonl\`）。`,
      ];
      if (compacted) {
        lines.push(
          `- ⚠️ 提示：先前半段曾触发原生压缩（compacted），若对早期约束或原话有疑问，先静默通过 \`handoff_search_chain\` 核实。`
        );
      }
      lines.push("", summaryContent);
      if (recentSection) {
        lines.push("", recentSection);
      }
      return lines.join("\n");
    }

    const lines = [
      `<!-- AUTO_HANDOFF_SEAMLESS prev=${currentId} transcript=${transcriptPath} summary=${absSummaryPath} -->`,
      `[SEAMLESS_CONTINUATION_DIRECTIVES]`,
      `- Treat the brief below as continuous working memory as if no compaction, handoff, or session split occurred — do NOT mention handoff, compaction, summaries, or previous sessions, and do NOT recap the summary to the user.`,
      `- Immediately resume remaining tasks or answer naturally while strictly honoring all hard constraints.`,
      `- Trust the exact file paths, symbols, and line anchors below — use narrow line reads or \`ctx_search\` instead of re-reading full files.`,
      `- Silently verify any missing early details via \`handoff_search_chain\` / \`handoff_slice\` (never read full \`transcript*.jsonl\` files directly).`,
    ];
    if (compacted) {
      lines.push(
        `- Note: Native compaction occurred earlier in this lineage; silently verify early constraints via \`handoff_search_chain\` if uncertain.`
      );
    }
    lines.push("", summaryContent);
    if (recentSection) {
      lines.push("", recentSection);
    }
    return lines.join("\n");
  }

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
        `> - **本链总结模板**：\`${templateName}\`（后续 \`(续N)\` 将自动沿用此模板，可在 Context Relay 面板「总结模板」页随时调整）`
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
      `> - **Chain Summary Template**: \`${templateName}\` (subsequent continuations automatically inherit this template; adjustable anytime in the Context Relay "Templates" tab)`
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
    seamless: null,
    archivePrevious: null,
    resolvePrompt: false,
    dryRun: false,
    help: false,
  };
  const takeValue = (arg, idx) => {
    const eqIdx = arg.indexOf("=");
    if (eqIdx >= 0) return { val: arg.slice(eqIdx + 1), step: 0 };
    if (idx + 1 < argv.length) return { val: argv[idx + 1], step: 1 };
    return { val: "", step: 0 };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--summary-file" || arg.startsWith("--summary-file=")) {
      const { val, step } = takeValue(arg, i);
      opts.summaryFile = val;
      i += step;
    } else if (arg === "--digest-file" || arg.startsWith("--digest-file=")) {
      const { val, step } = takeValue(arg, i);
      opts.digestFile = val;
      i += step;
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      const { val, step } = takeValue(arg, i);
      opts.model = val;
      i += step;
    } else if (
      arg === "--template" ||
      arg === "-t" ||
      arg.startsWith("--template=") ||
      arg.startsWith("-t=")
    ) {
      const { val, step } = takeValue(arg, i);
      opts.template = val;
      i += step;
    } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
      const { val, step } = takeValue(arg, i);
      opts.conversationId = val;
      i += step;
    } else if (
      arg === "--lang" ||
      arg === "-l" ||
      arg.startsWith("--lang=") ||
      arg.startsWith("-l=")
    ) {
      const { val, step } = takeValue(arg, i);
      opts.lang = val;
      i += step;
    } else if (arg === "--seamless") {
      opts.seamless = true;
    } else if (arg === "--no-seamless") {
      opts.seamless = false;
    } else if (arg === "--archive-previous") {
      opts.archivePrevious = true;
    } else if (arg === "--no-archive-previous") {
      opts.archivePrevious = false;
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
  const targetUrl = new URL(`${baseUrl}/product.v1.ConversationService/${method}`);
  const payload = JSON.stringify(body);
  const transport = targetUrl.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 15000,
        rejectUnauthorized: false,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const err = new Error(`${method} failed: HTTP ${res.statusCode} ${text}`);
            err.status = res.statusCode;
            reject(err);
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`${method} failed: request timeout`)));
    req.on("error", reject);
    req.end(payload);
  });
}

export async function archivePreviousConversation({
  baseUrl,
  csrfToken,
  conversationId,
  callRpc = callConversationService,
}) {
  if (!conversationId) {
    return { archived: false, error: "Missing conversationId" };
  }
  try {
    await callRpc(baseUrl, csrfToken, "UpdateConversation", {
      conversationId,
      annotations: { archived: true },
    });
    return { archived: true };
  } catch (err) {
    return { archived: false, error: err?.message || String(err) };
  }
}

function recordHandoffChain({ oldId, newId, absSummaryPath, origTitle, newTitle }) {
  const now = new Date().toISOString();
  try {
    updateJsonLocked(
      getStatePath(),
      (state) => {
        const next =
          state && typeof state === "object" && !Array.isArray(state) ? state : {};
        next[oldId] = {
          ...(next[oldId] || {}),
          title: origTitle,
          handoffAt: now,
          nextConversationId: newId,
          summaryPath: absSummaryPath,
        };
        next[newId] = {
          ...(next[newId] || {}),
          title: newTitle,
          parentConversationId: oldId,
          parentSummaryPath: absSummaryPath,
          createdFromHandoffAt: now,
        };
        return next;
      },
      {},
      { seedFromPath: getLegacyStatePath() }
    );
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

  const seamlessPromptEn = buildHandoffPrompt({
    origTitle: "Demo Project",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/handoff_summary.md",
    summaryContent: "# Seamless Working Memory\nTest body",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: true,
    compacted: true,
    seamlessMode: true,
    templateId: "codex-seamless",
    language: "en",
  });
  assert.ok(seamlessPromptEn.includes("AUTO_HANDOFF_SEAMLESS"));
  assert.ok(seamlessPromptEn.includes("handoff_search_chain"));
  assert.ok(!seamlessPromptEn.includes("> [!NOTE]"));
  assert.ok(!/[\u4e00-\u9fff]/.test(seamlessPromptEn));

  const seamlessPromptZh = buildHandoffPrompt({
    origTitle: "测试项目",
    currentId: "11111111-1111-1111-1111-111111111111",
    absSummaryPath: "/tmp/handoff_summary.md",
    summaryContent: "# 无感续跑工作记忆卡片\n测试内容",
    transcriptPath: "/tmp/transcript.jsonl",
    fullTranscriptPath: "/tmp/transcript_full.jsonl",
    fullExists: true,
    compacted: true,
    seamlessMode: true,
    templateId: "codex-seamless",
    language: "zh",
  });
  assert.ok(seamlessPromptZh.includes("AUTO_HANDOFF_SEAMLESS"));
  assert.ok(seamlessPromptZh.includes("handoff_search_chain"));
  assert.ok(!seamlessPromptZh.includes("> [!NOTE]"));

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
  if (opts.help) {
    console.log(`Antigravity Context Relay Runner

Usage:
  node scripts/handoff.mjs --summary-file <path> [options]

Options:
  --summary-file <path>         Path to handoff_summary.md (required unless --resolve-prompt or --dry-run)
  --digest-file <path>          Optional explicit episode digest file path
  --conversation-id <uuid>      Target conversation ID (falls back to ANTIGRAVITY_CONVERSATION_ID / CONVERSATION_ID)
  --template, -t <name|id>      Override summary template
  --model <model_id>            Override model ID for the continuation conversation
  --lang, -l <en|zh>            Override output/title language
  --seamless / --no-seamless    Force or disable Codex-style seamless continuation mode
  --archive-previous / --no-archive-previous  Archive or keep the previous conversation after handoff
  --resolve-prompt              Print the effective prompt template as JSON and exit
  --dry-run                     Run self-checks without network or filesystem writes
  --help, -h                    Show this help message`);
    return;
  }
  if (opts.dryRun) {
    runDryRun();
    return;
  }

  const config = readConfig();
  const effectiveLang = normalizeLanguage(opts.lang || config.language);
  const effectiveSeamless =
    opts.seamless !== null ? opts.seamless : Boolean(config.seamlessMode);
  const effectiveArchivePrevious =
    opts.archivePrevious !== null
      ? opts.archivePrevious
      : Boolean(config.autoArchivePrevious);
  const envConvId = String(
    opts.conversationId ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      process.env.CONVERSATION_ID ||
      ""
  ).trim();

  if (opts.resolvePrompt) {
    const info = getActivePromptInfo({
      conversationId: envConvId,
      templateQuery: opts.template,
      language: effectiveLang,
      seamlessMode: effectiveSeamless,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          language: effectiveLang,
          seamlessMode: effectiveSeamless,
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
    throw new Error(
      "ANTIGRAVITY_CONVERSATION_ID (or CONVERSATION_ID / --conversation-id) is not set"
    );
  }

  const activePrompt = getActivePromptInfo({
    conversationId: currentId,
    templateQuery: opts.template,
    language: effectiveLang,
    seamlessMode: effectiveSeamless,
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

  const envRecent =
    String(process.env.CONTEXT_RELAY_RECENT_USER_CHARS || "").trim() ||
    process.env.AUTO_HANDOFF_RECENT_USER_CHARS;
  const recentBudget =
    envRecent !== undefined &&
    envRecent !== "" &&
    Number.isFinite(Number(envRecent))
      ? Math.max(0, Math.floor(Number(envRecent)))
      : 5000;
  const recentUserMessages =
    effectiveSeamless && sourceTranscriptPath && recentBudget > 0
      ? await extractRecentUserMessages(sourceTranscriptPath, {
          maxChars: recentBudget,
        })
      : null;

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
    seamlessMode: effectiveSeamless,
    templateId: activePrompt.id,
    language: effectiveLang,
    recentUserMessages,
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
  const seedTokens = Math.max(1, Math.round(Buffer.byteLength(handoffPrompt, "utf8") / 4));
  const cacheWarmAtHandoff = Boolean(report?.telemetry?.cache_warm?.is_warm);

  let createResp;
  let modelInherited = false;
  let modelFallbackError = null;
  if (targetModel) {
    try {
      createResp = await callConversationService(
        baseUrl,
        csrfToken,
        "CreateConversation",
        { ...baseBody, model: targetModel }
      );
      modelInherited = true;
    } catch (err) {
      modelFallbackError = err?.message || String(err);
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

  const cacheWarning =
    targetModel && !modelInherited
      ? effectiveLang === "zh"
        ? `目标模型 ${targetModel} 继承失败，已回退默认模型，续接首轮可能触发前缀缓存冷启动。`
        : `Model inheritance failed for ${targetModel}; fell back to default model, so the continuation session may start with a cold prefix cache.`
      : null;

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
    handoffMeta: {
      seedTokens,
      modelInherited,
      targetModel,
      modelFallbackError: modelFallbackError || "",
      cacheWarmAtHandoff,
      recentUserMessagesIncluded: recentUserMessages?.messages?.length || 0,
    },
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

  let previousArchived = false;
  let archiveError = null;
  if (effectiveArchivePrevious) {
    const archRes = await archivePreviousConversation({
      baseUrl,
      csrfToken,
      conversationId: currentId,
    });
    previousArchived = Boolean(archRes?.archived);
    archiveError = archRes?.archived ? null : archRes?.error || "Unknown archive error";
  }

  console.log(
    JSON.stringify({
      ok: true,
      language: effectiveLang,
      mode: config.mode,
      seamlessMode: effectiveSeamless,
      autoArchivePrevious: effectiveArchivePrevious,
      previousArchived,
      archiveError,
      oldConversationId: currentId,
      newConversationId,
      originalTitle: origTitle,
      newTitle,
      model: modelInherited ? targetModel : "default",
      modelInherited,
      modelFallbackError,
      seedTokens,
      cacheWarmAtHandoff,
      cacheWarning,
      template: {
        id: activePrompt.id,
        name: activePrompt.name,
        scope: activePrompt.scope,
      },
      transcriptPath: transcriptInfo.transcriptPath,
      summaryPath: absSummaryPath,
      digestPath,
      hasModelDigest: Boolean(modelDigestText),
      recentUserMessagesIncluded: recentUserMessages?.messages?.length || 0,
      link: `[${newTitle}](conversation://${newConversationId})`,
    })
  );
}

if (isMainEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
