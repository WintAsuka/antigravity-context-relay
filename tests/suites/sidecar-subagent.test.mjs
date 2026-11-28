import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { DEFAULT_CONFIG, writeConfig } from "../../lib/config.mjs";
import { getActivePromptInfo } from "../../lib/prompt-loader.mjs";
import {
  generateContextReport,
  inspectConversationMeta,
  inspectConversationSubagent,
} from "../../lib/context-report.mjs";
import {
  findExistingModelCatalogPath,
  getChainsPath,
  getModelCatalogPath,
  getStatePath,
} from "../../lib/paths.mjs";
import { readJsonSafe, writeJsonAtomic } from "../../lib/file-lock.mjs";
import {
  recordHandoffLink,
  recordSubagentRelayLink,
  listAllChains,
  getChainForConversation,
} from "../../lib/chains.mjs";
import {
  buildSystemMessage,
  resolveEffectiveSubagentMode,
  buildSubagentRelayMessage,
} from "../../hooks/check-threshold.js";
import { listHandoffChain } from "../../mcp/history-server.mjs";
import { buildSubagentRelayHeader } from "../../scripts/subagent-relay.mjs";
import {
  createSidecarHandlers,
  validateLocalRequest,
} from "../../sidecars/handoff/handlers.mjs";
import {
  ROOT,
  makeTempDir,
  withEnv,
  pbBytes,
  pbStr,
  pbInt,
  runSubprocess,
} from "../helpers.mjs";

export async function testSubagentGuardCatalogAndCliWording() {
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
        CONTEXT_RELAY_DATA_DIR: undefined,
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
          CONTEXT_RELAY_DATA_DIR: undefined,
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
            resolveEffectiveSubagentMode(
              { subagentMode: "codex_relay" },
              { CONTEXT_RELAY_SUBAGENT_MODE: "standard", AUTO_HANDOFF_SUBAGENT_MODE: "skip" }
            ),
            "standard"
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

          // CONTEXT_RELAY_DISABLE=1 / AUTO_HANDOFF_DISABLE=1 returns {} and CONTEXT_RELAY_DISABLE=0 overrides AUTO_HANDOFF_DISABLE=1
          const statePath = getStatePath();
          if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
          const disabledRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: rootId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              CONTEXT_RELAY_DATA_DIR: undefined,
              AUTO_HANDOFF_DATA_DIR: undefined,
              CONTEXT_RELAY_THRESHOLD: "1000",
              AUTO_HANDOFF_DISABLE: "1",
            },
          });
          assert.equal(disabledRes.code, 0);
          assert.deepEqual(JSON.parse(disabledRes.stdout), {});
          assert.equal(fs.existsSync(statePath), false);

          const disabledCrRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: rootId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              CONTEXT_RELAY_DATA_DIR: undefined,
              AUTO_HANDOFF_DATA_DIR: undefined,
              CONTEXT_RELAY_THRESHOLD: "1000",
              CONTEXT_RELAY_DISABLE: "1",
            },
          });
          assert.equal(disabledCrRes.code, 0);
          assert.deepEqual(JSON.parse(disabledCrRes.stdout), {});
          assert.equal(fs.existsSync(statePath), false);

          const overrideDryRes = await runSubprocess(hookScript, {
            stdin: JSON.stringify({ hookEventName: "PreInvocation", conversationId: rootId }),
            env: {
              ANTIGRAVITY_GEMINI_DIR: subGemini,
              CONTEXT_RELAY_DATA_DIR: undefined,
              AUTO_HANDOFF_DATA_DIR: undefined,
              CONTEXT_RELAY_THRESHOLD: "1000",
              CONTEXT_RELAY_DISABLE: "0",
              AUTO_HANDOFF_DISABLE: "1",
              CONTEXT_RELAY_DRY_RUN: "1",
            },
          });
          assert.equal(overrideDryRes.code, 0);
          assert.equal(JSON.parse(overrideDryRes.stdout).injectSteps.length, 1);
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

export async function testSidecarHandlers() {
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
        CONTEXT_RELAY_DATA_DIR: undefined,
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
        assert.ok(homeRes.body.includes('id="cfg-preset-observer"'));
        assert.ok(homeRes.body.includes('id="cfg-preset-seamless"'));
        assert.ok(homeRes.body.includes('id="cfg-preset-archive"'));
        assert.ok(homeRes.body.includes('data-preset="observer"'));
        assert.ok(homeRes.body.includes('data-preset="seamless"'));
        assert.ok(homeRes.body.includes('data-preset="archive"'));
        assert.ok(homeRes.body.includes("telemetryCard"));
        for (const m of homeRes.body.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
          if (m[1].trim()) {
            new vm.Script(m[1], { filename: "sidecar-home-inline.js" });
          }
        }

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

        // Verify /api/report surfaces quota & telemetry when available
        writeJsonAtomic(getModelCatalogPath(), {
          "claude-opus-5-5-medium": {
            maxTokens: 1000000,
            displayName: "Claude Opus 5.5 (Medium)",
            quotaInfo: {
              remainingFraction: 0.875,
              resetTime: "2026-11-28T05:00:00Z",
            },
          },
        });
        const sqliteMod = await import("node:sqlite").catch(() => null);
        if (sqliteMod && typeof sqliteMod.DatabaseSync === "function") {
          const convSql = "c3c3c3c3-1111-2222-3333-444444444444";
          const sqlDir = path.join(fakeGemini, "antigravity", "conversations");
          fs.mkdirSync(sqlDir, { recursive: true });
          const db = new sqliteMod.DatabaseSync(path.join(sqlDir, `${convSql}.db`));
          db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)");
          db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
          const usageBlob = Buffer.concat([pbInt(2, 250), pbInt(3, 400), pbInt(5, 4750)]);
          const chatItem = Buffer.concat([pbStr(1, "0: USER_INPUT"), pbInt(3, 5000)]);
          const grp7 = Buffer.concat([pbInt(2, 7), pbInt(4, 5000), pbBytes(5, chatItem)]);
          const chatBlob = Buffer.concat([
            pbBytes(4, usageBlob),
            pbBytes(9, pbBytes(10, pbBytes(3, pbBytes(1, grp7)))),
            pbBytes(11, pbInt(1, 1)),
            pbBytes(12, pbInt(1, 2)),
          ]);
          const genBlob = Buffer.concat([pbBytes(1, chatBlob), pbBytes(3, pbStr(28, "claude-opus-5-5-medium"))]);
          db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, genBlob);
          db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
            0, 14, 3, pbBytes(1, pbInt(1, Math.floor(Date.now() / 1000) - 20)), Buffer.alloc(0)
          );
          db.close();

          const repSqlRes = await handlers.report({ conversationId: convSql }, getReq);
          assert.equal(repSqlRes.status, 200);
          const repSql = JSON.parse(repSqlRes.body);
          assert.ok(repSql.telemetry);
          assert.equal(repSql.telemetry.latest_turn.cache_hit_pct, 95);
          assert.equal(repSql.telemetry.latest_turn.tps, 200);
          assert.ok(repSql.quota);
          assert.equal(repSql.quota.remaining_pct, 87.5);
        } else {
          const repFbRes = await handlers.report({ conversationId: convA }, getReq);
          assert.equal(repFbRes.status, 200);
          const repFb = JSON.parse(repFbRes.body);
          assert.equal(repFb.telemetry, null);
          assert.ok(repFb.quota);
          assert.equal(repFb.quota.remaining_pct, 87.5);
        }
      }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export async function testSubagentRelaySequenceAndCli() {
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
        CONTEXT_RELAY_DATA_DIR: undefined,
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
            CONTEXT_RELAY_DATA_DIR: undefined,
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
