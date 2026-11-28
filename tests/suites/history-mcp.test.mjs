import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getDigestPath, getHistoryIndexPath } from "../../lib/paths.mjs";
import {
  splitSummaryAndDigest,
  extractObjectiveSkeleton,
  buildEpisodeDigestDocument,
} from "../../lib/digest.mjs";
import {
  formatCompactSearchText,
  getHandoffTimeline,
  searchIndexedNodes,
  syncIndexForNodes,
} from "../../lib/history-index.mjs";
import {
  searchTranscript,
  sliceTranscript,
  listHandoffChain,
  searchHandoffChain,
  timelineHandoff,
  handleJsonRpcMessage,
} from "../../mcp/history-server.mjs";
import {
  recordHandoffLink,
  getChainForConversation,
  listAllChains,
} from "../../lib/chains.mjs";
import { ROOT, makeTempDir, withEnv, runSubprocess } from "../helpers.mjs";

export async function testMcpSearchSliceAndChain() {
  const fakeGemini = makeTempDir("ah-mcp-");
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevCrDataDir = process.env.CONTEXT_RELAY_DATA_DIR;
  const prevDataDir = process.env.AUTO_HANDOFF_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_GEMINI_DIR = fakeGemini;
    delete process.env.CONTEXT_RELAY_DATA_DIR;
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
      env: {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
    });
    assert.equal(mcpRun.code, 0);
    assert.equal(mcpRun.stderr.trim(), "");
    const rpcLines = mcpRun.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(rpcLines.length, 6);
    assert.equal(rpcLines[0].result.serverInfo?.name, "context-relay");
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
    if (prevCrDataDir === undefined) delete process.env.CONTEXT_RELAY_DATA_DIR;
    else process.env.CONTEXT_RELAY_DATA_DIR = prevCrDataDir;
    if (prevDataDir === undefined) delete process.env.AUTO_HANDOFF_DATA_DIR;
    else process.env.AUTO_HANDOFF_DATA_DIR = prevDataDir;
    fs.rmSync(fakeGemini, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function testHistoryIndexV2AndSeamlessLineage() {
  const tmpRoot = makeTempDir("ah-v21-idx-");
  const fakeGemini = path.join(tmpRoot, "gemini");
  try {
    await withEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: fakeGemini,
        CONTEXT_RELAY_DATA_DIR: undefined,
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

        // 3) L1 handoff seed demotion + multi-term OR fallback (works on both SQLite and stream fallback)
        const rankConvId = "ffff1111-2222-3333-4444-555555555555";
        const rankTr = path.join(
          fakeGemini,
          "antigravity",
          "brain",
          rankConvId,
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        fs.mkdirSync(path.dirname(rankTr), { recursive: true });
        fs.writeFileSync(
          rankTr,
          [
            JSON.stringify({
              step_index: 0,
              type: "USER_INPUT",
              content:
                "<!-- AUTO_HANDOFF_SEAMLESS prev=00000000-0000-0000-0000-000000000000 -->\n[SEAMLESS_CONTINUATION_DIRECTIVES]\nSEED_RANK_NEEDLE ALPHA_TERM",
            }),
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              content: "SEED_RANK_NEEDLE planner discussion BETA_TERM",
            }),
            JSON.stringify({
              step_index: 2,
              type: "USER_INPUT",
              content: "SEED_RANK_NEEDLE genuine user ask ALPHA_TERM BETA_TERM",
            }),
            JSON.stringify({
              step_index: 3,
              type: "USER_INPUT",
              content: "Single partial match GAMMA_TERM only",
            }),
          ].join("\n") + "\n",
          "utf8"
        );
        const rankNode = {
          conversationId: rankConvId,
          url: `conversation://${rankConvId}`,
          title: "Ranking & OR Fallback",
          generation: 1,
          transcriptPath: rankTr,
          transcriptExists: true,
        };
        const rankDbPath = getHistoryIndexPath();

        // L1 seed USER_INPUT ranks below genuine USER_INPUT (L3) and PLANNER_RESPONSE (L2)
        const seedDemoteRes = await searchIndexedNodes({
          nodes: [rankNode],
          query: "SEED_RANK_NEEDLE",
          scope: "transcript",
          dbPath: rankDbPath,
        });
        assert.equal(seedDemoteRes.matchMode, "and");
        assert.equal(seedDemoteRes.totalMatches, 3);
        assert.equal(seedDemoteRes.matches[0].line, 3);
        assert.equal(seedDemoteRes.matches[1].line, 2);
        assert.equal(seedDemoteRes.matches[2].line, 1);

        // Strict AND query with hits returns matchMode === "and"
        const strictAndRes = await searchIndexedNodes({
          nodes: [rankNode],
          query: "ALPHA_TERM BETA_TERM",
          scope: "transcript",
          dbPath: rankDbPath,
        });
        assert.equal(strictAndRes.matchMode, "and");
        assert.equal(strictAndRes.totalMatches, 1);
        assert.equal(strictAndRes.matches[0].line, 3);

        // Multi-term query with 0 strict-AND hits falls back to OR, ranking 2-term hit above 1-term hit
        const orFallbackRes = await searchIndexedNodes({
          nodes: [rankNode],
          query: "ALPHA_TERM BETA_TERM GAMMA_TERM",
          scope: "transcript",
          dbPath: rankDbPath,
        });
        assert.equal(orFallbackRes.matchMode, "or_fallback");
        assert.ok(orFallbackRes.totalMatches >= 3);
        assert.equal(orFallbackRes.matches[0].line, 3); // 2 terms + genuine USER_INPUT
        const compactEn = formatCompactSearchText(orFallbackRes, 5500, "en");
        const compactZh = formatCompactSearchText(orFallbackRes, 5500, "zh");
        assert.ok(compactEn.includes("partial-term OR fallback"));
        assert.ok(compactZh.includes("部分词命中降级 (OR)"));
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
