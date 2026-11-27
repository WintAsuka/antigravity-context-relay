#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  UUID_RE,
  findTranscriptPaths,
  getDigestPath,
  getLegacyStatePath,
  getStatePath,
  isMainEntry,
} from "../lib/paths.mjs";
import { updateJsonLocked } from "../lib/file-lock.mjs";
import { normalizeLanguage, readConfig } from "../lib/config.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import {
  getChainForConversation,
  recordSubagentCheckpoint,
  recordSubagentRelayLink,
} from "../lib/chains.mjs";
import {
  buildEpisodeDigestDocument,
  extractObjectiveSkeleton,
  splitSummaryAndDigest,
} from "../lib/digest.mjs";
import { syncIndexForNodes } from "../lib/history-index.mjs";

export function buildSubagentRelayHeader({ prevId, ownerId = "", summaryPath = "" }) {
  const parts = [`prev=${String(prevId || "").trim()}`];
  if (ownerId) parts.push(`owner=${String(ownerId).trim()}`);
  if (summaryPath) parts.push(`summary=${String(summaryPath).trim()}`);
  return `<!-- AUTO_HANDOFF_SUBAGENT_RELAY ${parts.join(" ")} -->`;
}

function parseArgs(argv) {
  const opts = {
    conversationId: "",
    ownerId: "",
    prevId: "",
    nextId: "",
    role: "",
    title: "",
    summaryFile: "",
    digestFile: "",
    lang: "",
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
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
      const { val, step } = takeValue(arg, i);
      opts.conversationId = val;
      i += step;
    } else if (
      arg === "--owner-id" ||
      arg.startsWith("--owner-id=") ||
      arg === "--parent-id" ||
      arg.startsWith("--parent-id=")
    ) {
      const { val, step } = takeValue(arg, i);
      opts.ownerId = val;
      i += step;
    } else if (arg === "--prev-id" || arg.startsWith("--prev-id=")) {
      const { val, step } = takeValue(arg, i);
      opts.prevId = val;
      i += step;
    } else if (arg === "--next-id" || arg.startsWith("--next-id=")) {
      const { val, step } = takeValue(arg, i);
      opts.nextId = val;
      i += step;
    } else if (arg === "--role" || arg.startsWith("--role=")) {
      const { val, step } = takeValue(arg, i);
      opts.role = val;
      i += step;
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      const { val, step } = takeValue(arg, i);
      opts.title = val;
      i += step;
    } else if (arg === "--summary-file" || arg.startsWith("--summary-file=")) {
      const { val, step } = takeValue(arg, i);
      opts.summaryFile = val;
      i += step;
    } else if (arg === "--digest-file" || arg.startsWith("--digest-file=")) {
      const { val, step } = takeValue(arg, i);
      opts.digestFile = val;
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
    }
  }
  return opts;
}

function runDryRun() {
  const hdr = buildSubagentRelayHeader({
    prevId: "11111111-1111-1111-1111-111111111111",
    ownerId: "22222222-2222-2222-2222-222222222222",
    summaryPath: "/tmp/handoff_summary.md",
  });
  assert.ok(hdr.includes("AUTO_HANDOFF_SUBAGENT_RELAY"));
  assert.ok(hdr.includes("prev=11111111-1111-1111-1111-111111111111"));
  assert.ok(hdr.includes("owner=22222222-2222-2222-2222-222222222222"));
  console.log(JSON.stringify({ ok: true, dryRun: true, relayHeader: hdr }));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Antigravity Subagent Codex Relay Helper

Usage:
  node scripts/subagent-relay.mjs --conversation-id <uuid> [options]

Options:
  --conversation-id <uuid>   Subagent conversation ID (falls back to ANTIGRAVITY_CONVERSATION_ID / CONVERSATION_ID)
  --owner-id <uuid>          Parent/owner main conversation ID
  --prev-id <uuid>           Previous sibling subagent ID in this relay sequence
  --next-id <uuid>           Optional next sibling subagent ID to link forward
  --role <text>              Subagent role label (used in chain title)
  --title <text>             Explicit chain node title override
  --summary-file <path>      Optional Codex brief markdown path
  --digest-file <path>       Optional explicit episode digest path
  --lang, -l <en|zh>         Output language
  --dry-run                  Run self-checks without touching disk
  --help, -h                 Show this help message`);
    return;
  }

  if (opts.dryRun) {
    runDryRun();
    return;
  }

  const config = readConfig();
  const effectiveLang = normalizeLanguage(opts.lang || config.language);
  const currentId = String(
    opts.conversationId ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      process.env.CONVERSATION_ID ||
      ""
  ).trim();

  if (!UUID_RE.test(currentId)) {
    throw new Error(
      "Valid conversation UUID required via --conversation-id or ANTIGRAVITY_CONVERSATION_ID"
    );
  }

  const report = await generateContextReport({ conversationId: currentId });
  const ownerId = String(
    opts.ownerId || (report && !report.error ? report.parent_conversation_id : "") || ""
  ).trim();
  const prevId = String(opts.prevId || "").trim();
  const nextId = String(opts.nextId || "").trim();
  const cleanRole = String(opts.role || "").trim();

  let absSummaryPath = "";
  let modelDigestText = "";
  if (opts.summaryFile) {
    absSummaryPath = path.resolve(opts.summaryFile);
    if (fs.existsSync(absSummaryPath)) {
      const raw = fs.readFileSync(absSummaryPath, "utf8").trim();
      if (raw) {
        const split = splitSummaryAndDigest(raw);
        modelDigestText = split.episodeDigest;
        if (split.hasEpisodeDigest && split.summaryContent) {
          try {
            fs.writeFileSync(absSummaryPath, split.summaryContent + "\n", "utf8");
          } catch {
            // Non-fatal
          }
        }
      }
    }
  }
  if (opts.digestFile) {
    const absDigestInput = path.resolve(opts.digestFile);
    if (fs.existsSync(absDigestInput)) {
      const explicitDigest = fs.readFileSync(absDigestInput, "utf8").trim();
      if (explicitDigest) modelDigestText = explicitDigest;
    }
  }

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

  const nodeTitle =
    String(opts.title || "").trim() ||
    (cleanRole
      ? `[Subagent] ${cleanRole}`
      : curNodeInChain?.title ||
        (effectiveLang === "zh" ? "子代理接力节点" : "Subagent Relay Step"));

  const digestPath = getDigestPath(currentId);
  if (digestPath) {
    try {
      fs.mkdirSync(path.dirname(digestPath), { recursive: true });
      const digestDoc = buildEpisodeDigestDocument({
        conversationId: currentId,
        title: nodeTitle,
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

  const modelId = report && !report.error ? String(report.model_id || "").trim() : "";
  const model = report && !report.error ? String(report.model || "").trim() : "";
  const appDir = report?.app_dir || transcriptInfo.appDir || "antigravity";

  recordSubagentCheckpoint({
    conversationId: currentId,
    ownerId,
    prevId: UUID_RE.test(prevId) ? prevId : "",
    role: cleanRole,
    title: nodeTitle,
    modelId,
    model,
    appDir,
    transcriptPath: transcriptInfo.transcriptPath,
    fullTranscriptPath: transcriptInfo.fullTranscriptPath,
    summaryPath: absSummaryPath,
    digestPath,
    stats: skeleton?.stats || null,
    compacted: Boolean(report?.compacted),
  });

  if (UUID_RE.test(nextId) && nextId.toLowerCase() !== currentId.toLowerCase()) {
    recordSubagentRelayLink({
      prevId: currentId,
      nextId,
      ownerId,
      role: cleanRole,
      origTitle: nodeTitle,
      newTitle: nodeTitle,
      modelId,
      model,
      appDir,
      summaryPath: absSummaryPath,
      digestPath,
      stats: skeleton?.stats || null,
      compacted: Boolean(report?.compacted),
    });
  }

  try {
    updateJsonLocked(
      getStatePath(),
      (state) => {
        const next = state && typeof state === "object" && !Array.isArray(state) ? state : {};
        const now = new Date().toISOString();
        next[currentId] = {
          ...(next[currentId] || {}),
          kind: "subagent",
          ...(ownerId ? { ownerConversationId: ownerId } : {}),
          ...(cleanRole ? { role: cleanRole } : {}),
          title: nodeTitle,
          handoffAt: now,
          ...(absSummaryPath ? { summaryPath: absSummaryPath } : {}),
          ...(UUID_RE.test(nextId) ? { nextConversationId: nextId } : {}),
        };
        if (UUID_RE.test(nextId)) {
          next[nextId] = {
            ...(next[nextId] || {}),
            kind: "subagent",
            ...(ownerId ? { ownerConversationId: ownerId } : {}),
            ...(cleanRole ? { role: cleanRole } : {}),
            parentConversationId: currentId,
            ...(absSummaryPath ? { parentSummaryPath: absSummaryPath } : {}),
            createdFromHandoffAt: now,
          };
        }
        return next;
      },
      {},
      { seedFromPath: getLegacyStatePath() }
    );
  } catch {
    // Non-fatal
  }

  try {
    const updatedChain = getChainForConversation(
      UUID_RE.test(nextId) ? nextId : currentId,
      appDir
    );
    await syncIndexForNodes(updatedChain.chain || []);
  } catch {
    // Index warm-up is best-effort
  }

  const relayHeader = buildSubagentRelayHeader({
    prevId: currentId,
    ownerId,
    summaryPath: absSummaryPath,
  });

  console.log(
    JSON.stringify({
      ok: true,
      kind: "subagent",
      language: effectiveLang,
      conversationId: currentId,
      ownerConversationId: ownerId || null,
      prevConversationId: UUID_RE.test(prevId) ? prevId : null,
      nextConversationId: UUID_RE.test(nextId) ? nextId : null,
      role: cleanRole || null,
      digestPath,
      summaryPath: absSummaryPath || null,
      relayHeader,
    })
  );
}

if (isMainEntry(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
