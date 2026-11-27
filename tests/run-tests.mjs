#!/usr/bin/env node
import {
  testConfigAndThresholds,
  testPromptLoader,
  testContextReportAndFallback,
  testFileLock,
  testDecoupledPathsMigrationAndAppDirs,
} from "./suites/core.test.mjs";
import {
  testMcpSearchSliceAndChain,
  testHistoryIndexV2AndSeamlessLineage,
} from "./suites/history-mcp.test.mjs";
import {
  testHooksAndHandoffScripts,
  testGuardTranscriptExpanded,
  testHandoffEndToEndMockServer,
} from "./suites/hooks-handoff.test.mjs";
import {
  testSubagentGuardCatalogAndCliWording,
  testSubagentRelaySequenceAndCli,
  testSidecarHandlers,
} from "./suites/sidecar-subagent.test.mjs";
import { testStaticHygieneAndSyntax } from "./suites/hygiene.test.mjs";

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
