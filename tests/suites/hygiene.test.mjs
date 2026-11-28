import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { getBuiltinPresets, getApiErrorMessages } from "../../lib/i18n.mjs";
import { renderSidecarHtml } from "../../sidecars/handoff/handlers.mjs";
import { validatePluginStrict } from "../../scripts/doctor.mjs";
import { ROOT, makeTempDir, runSubprocess } from "../helpers.mjs";

export async function testStaticHygieneAndSyntax() {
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

  // Verify plugin.json package metadata fields, official 10-key whitelist & version parity
  const OFFICIAL_PLUGIN_KEYS = new Set([
    "name",
    "displayName",
    "description",
    "version",
    "logo",
    "suggestedPrompts",
    "author",
    "homepage",
    "repository",
    "disabled",
  ]);
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const rootPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  const enPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, "locales/en/plugin.json"), "utf8"));
  const zhPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, "locales/zh/plugin.json"), "utf8"));
  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
  const mcpConfigJson = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  const sidecarJson = JSON.parse(fs.readFileSync(path.join(ROOT, "sidecars/handoff/sidecar.json"), "utf8"));
  const sidecarPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "sidecars/handoff/package.json"), "utf8"));

  assert.equal(rootPkg.name, "antigravity-context-relay");
  assert.equal(rootPkg.version, "2.2.0");
  assert.equal(rootPlugin.version, rootPkg.version);
  assert.equal(enPlugin.version, rootPkg.version);
  assert.equal(zhPlugin.version, rootPkg.version);
  assert.equal(rootPlugin.name, "context-relay");
  assert.equal(enPlugin.name, "context-relay");
  assert.equal(zhPlugin.name, "context-relay");
  for (const [label, manifest] of [
    ["plugin.json", rootPlugin],
    ["locales/en/plugin.json", enPlugin],
    ["locales/zh/plugin.json", zhPlugin],
  ]) {
    for (const key of Object.keys(manifest)) {
      assert.ok(
        OFFICIAL_PLUGIN_KEYS.has(key),
        `Unsupported top-level key "${key}" in ${label}`
      );
    }
    assert.equal("title" in manifest, false, `Unexpected "title" key in ${label}`);
    assert.equal("license" in manifest, false, `Unexpected "license" key in ${label}`);
  }
  assert.ok(hooksJson["context-relay"], 'hooks.json must contain "context-relay"');
  assert.equal("auto-handoff" in hooksJson, false, 'hooks.json must not contain legacy "auto-handoff" key');
  assert.ok(mcpConfigJson?.mcpServers?.["context-relay"], 'mcp_config.json must contain "context-relay"');
  assert.equal("auto-handoff" in (mcpConfigJson?.mcpServers || {}), false, 'mcp_config.json must not contain legacy "auto-handoff" key');
  assert.equal(sidecarJson.display_name, "Context Relay");
  assert.equal(sidecarJson.ui_config?.display_name, "Context Relay");
  assert.equal(sidecarJson.ui_config?.views?.[0]?.title, "Context Relay");
  assert.equal(sidecarPkg.name, "context-relay-sidecar");
  assert.equal(sidecarPkg.version, rootPkg.version);
  assert.equal(typeof zhPlugin.description, "string");
  assert.ok(/[\u4e00-\u9fff]/.test(zhPlugin.description), "Expected Chinese description in locales/zh/plugin.json");

  assert.equal(typeof rootPlugin.author, "string");
  assert.ok(rootPlugin.author.trim().length > 0);
  assert.equal(typeof rootPlugin.homepage, "string");
  assert.ok(rootPlugin.homepage.startsWith("https://"));
  assert.ok(rootPlugin.repository && typeof rootPlugin.repository === "object");
  assert.equal(typeof rootPlugin.repository.url, "string");
  assert.ok(rootPlugin.repository.url.startsWith("https://"));

  // Verify required release files & non-empty preview assets
  for (const rel of [
    ".gitattributes",
    "assets/screenshot-monitor.png",
    "assets/screenshot-history.png",
    "assets/screenshot-settings.png",
    "assets/screenshot-templates.png",
  ]) {
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Missing required file: ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `Empty required file: ${rel}`);
  }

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

  // Zero CJK in all pure-English repo files (including modular sidecar UI files & CHANGELOG.md)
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
    "CHANGELOG.md",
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

  const suiteFiles = fs
    .readdirSync(path.join(ROOT, "tests", "suites"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => `tests/suites/${name}`);
  assert.ok(suiteFiles.length >= 5);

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
    "scripts/doctor.mjs",
    "sidecars/handoff/main.mjs",
    "sidecars/handoff/handlers.mjs",
    "sidecars/handoff/ui/state.js",
    "sidecars/handoff/ui/settings.js",
    "sidecars/handoff/ui/prompt.js",
    "sidecars/handoff/ui/history.js",
    "sidecars/handoff/ui/monitor.js",
    "tests/run-tests.mjs",
    "tests/helpers.mjs",
    ...suiteFiles,
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }

  // Render assembled Sidecar HTML and compile its inline script via vm.Script
  const renderedHtml = renderSidecarHtml({ language: "en", dict: sidecarEn });
  assert.ok(renderedHtml.includes('<html lang="en">'));
  assert.ok(renderedHtml.includes("<title>Context Relay</title>"));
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
          if (/\.(png|jpg|jpeg|gif|ico)$/i.test(entry.name)) continue;
          const text = fs.readFileSync(full, "utf8");
          for (const re of forbidden) {
            assert.equal(re.test(text), false, `Forbidden hardcoded path ${re} found in ${full}`);
          }
        }
      }
    }
  }

  // Strict offline plugin validation & doctor CLI check against isolated temp gemini dir
  const strictRes = validatePluginStrict(ROOT);
  assert.equal(strictRes.ok, true, `validatePluginStrict failed: ${strictRes.errors.join("; ")}`);

  const docGeminiDir = makeTempDir("ah-doctor-");
  try {
    const docRes = await runSubprocess(path.join(ROOT, "scripts", "doctor.mjs"), {
      args: ["--strict", "--json"],
      env: {
        ANTIGRAVITY_GEMINI_DIR: docGeminiDir,
        CONTEXT_RELAY_DATA_DIR: undefined,
        AUTO_HANDOFF_DATA_DIR: undefined,
      },
    });
    assert.equal(docRes.code, 0, docRes.stderr);
    const parsedDoc = JSON.parse(docRes.stdout);
    assert.equal(parsedDoc.ok, true);
    assert.equal(parsedDoc.strict, true);
    assert.equal(parsedDoc.validation.ok, true);
    if (process.platform === "win32" || parsedDoc.hostApps.geminiDir.startsWith("~")) {
      assert.ok(parsedDoc.hostApps.geminiDir.includes("~"));
      assert.ok(parsedDoc.userState.dir.includes("~"));
    }
  } finally {
    fs.rmSync(docGeminiDir, { recursive: true, force: true });
  }
}
