#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readConfig } from "../lib/config.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import {
  PLUGIN_ROOT,
  findExistingModelCatalogPath,
  getAppDirs,
  getChainsPath,
  getConfigPath,
  getGeminiDir,
  getHistoryIndexPath,
  getLegacyAutoHandoffStateDir,
  getModelCatalogPath,
  getUserStateDir,
  isMainEntry,
} from "../lib/paths.mjs";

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

const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CJK_RE = /[\u4e00-\u9fff]/;

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

export function redactHome(value, homeDir = os.homedir()) {
  const str = String(value ?? "");
  const home = String(homeDir || "").trim();
  if (!str || !home) return str;
  const forms = Array.from(
    new Set([home, home.replace(/\\/g, "/"), home.replace(/\//g, "\\")].filter(Boolean))
  ).sort((a, b) => b.length - a.length);
  let out = str;
  const flags = process.platform === "win32" ? "gi" : "g";
  for (const form of forms) {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, flags), "~");
  }
  return out;
}

function redactDeep(value, homeDir = os.homedir()) {
  if (typeof value === "string") return redactHome(value, homeDir);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, homeDir));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, homeDir);
    }
    return out;
  }
  return value;
}

function readJsonChecked(filePath, label, errors) {
  if (!isFile(filePath)) {
    errors.push(`Missing JSON file: ${label}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    errors.push(`Invalid JSON in ${label}: ${err.message}`);
    return null;
  }
}

function collectHookCommands(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectHookCommands(item, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.command === "string") {
      out.push(node.command);
    }
    for (const val of Object.values(node)) {
      if (val && typeof val === "object") collectHookCommands(val, out);
    }
  }
  return out;
}

function validateManifest(manifest, label, expectedVersion, root, errors) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    errors.push(`${label} must be a JSON object`);
    return;
  }
  for (const key of Object.keys(manifest)) {
    if (!OFFICIAL_PLUGIN_KEYS.has(key)) {
      errors.push(`Unsupported top-level key "${key}" in ${label}`);
    }
  }
  if (typeof manifest.name !== "string" || !KEBAB_RE.test(manifest.name)) {
    errors.push(`${label} "name" must be kebab-case`);
  }
  if (typeof manifest.displayName !== "string" || !manifest.displayName.trim()) {
    errors.push(`${label} "displayName" must be a non-empty string`);
  }
  if (typeof manifest.description !== "string" || !manifest.description.trim()) {
    errors.push(`${label} "description" must be a non-empty string`);
  }
  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    errors.push(`${label} "version" must be valid semver`);
  } else if (expectedVersion && manifest.version !== expectedVersion) {
    errors.push(`${label} version (${manifest.version}) does not match package.json (${expectedVersion})`);
  }
  if (typeof manifest.logo !== "string" || !manifest.logo.trim()) {
    errors.push(`${label} "logo" must be a non-empty relative path`);
  } else {
    const logoPath = path.resolve(root, manifest.logo);
    if (!isInsideRoot(root, logoPath) || !isFile(logoPath) || fs.statSync(logoPath).size === 0) {
      errors.push(`${label} logo missing, empty, or escapes plugin root: ${manifest.logo}`);
    }
  }
  if (typeof manifest.homepage !== "string" || !manifest.homepage.startsWith("https://")) {
    errors.push(`${label} "homepage" must start with https://`);
  }
  if (
    !manifest.repository ||
    typeof manifest.repository !== "object" ||
    typeof manifest.repository.url !== "string" ||
    !manifest.repository.url.startsWith("https://")
  ) {
    errors.push(`${label} "repository.url" must start with https://`);
  }
}

export function validatePluginStrict(pluginRoot = PLUGIN_ROOT) {
  const root = path.resolve(pluginRoot);
  const errors = [];
  const warnings = [];

  const rootPkg = readJsonChecked(path.join(root, "package.json"), "package.json", errors);
  const rootPlugin = readJsonChecked(path.join(root, "plugin.json"), "plugin.json", errors);
  const enPlugin = readJsonChecked(path.join(root, "locales/en/plugin.json"), "locales/en/plugin.json", errors);
  const zhPlugin = readJsonChecked(path.join(root, "locales/zh/plugin.json"), "locales/zh/plugin.json", errors);
  const hooksJson = readJsonChecked(path.join(root, "hooks.json"), "hooks.json", errors);
  const mcpJson = readJsonChecked(path.join(root, "mcp_config.json"), "mcp_config.json", errors);
  const sidecarJson = readJsonChecked(
    path.join(root, "sidecars/handoff/sidecar.json"),
    "sidecars/handoff/sidecar.json",
    errors
  );
  const sidecarPkg = readJsonChecked(
    path.join(root, "sidecars/handoff/package.json"),
    "sidecars/handoff/package.json",
    errors
  );
  const sidecarEn = readJsonChecked(
    path.join(root, "sidecars/handoff/locales/en.json"),
    "sidecars/handoff/locales/en.json",
    errors
  );
  const sidecarZh = readJsonChecked(
    path.join(root, "sidecars/handoff/locales/zh.json"),
    "sidecars/handoff/locales/zh.json",
    errors
  );

  const pkgVersion = typeof rootPkg?.version === "string" ? rootPkg.version : "";
  if (!SEMVER_RE.test(pkgVersion)) {
    errors.push("package.json version must be valid semver");
  }
  if (sidecarPkg && pkgVersion && sidecarPkg.version !== pkgVersion) {
    errors.push(`sidecars/handoff/package.json version (${sidecarPkg.version}) != package.json (${pkgVersion})`);
  }

  if (rootPlugin) validateManifest(rootPlugin, "plugin.json", pkgVersion, root, errors);
  if (enPlugin) validateManifest(enPlugin, "locales/en/plugin.json", pkgVersion, root, errors);
  if (zhPlugin) validateManifest(zhPlugin, "locales/zh/plugin.json", pkgVersion, root, errors);

  if (hooksJson) {
    if (!hooksJson["context-relay"]) {
      errors.push('hooks.json must contain "context-relay"');
    }
    if ("auto-handoff" in hooksJson) {
      errors.push('hooks.json must not contain legacy "auto-handoff" key');
    }
    for (const cmd of collectHookCommands(hooksJson["context-relay"])) {
      const m = cmd.trim().match(/^node\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
      if (m) {
        const scriptRel = m[1] || m[2] || m[3];
        const target = path.resolve(root, scriptRel);
        if (!isInsideRoot(root, target) || !isFile(target)) {
          errors.push(`hooks.json command target missing or outside root: ${scriptRel}`);
        }
      }
    }
  }

  if (mcpJson) {
    const servers = mcpJson.mcpServers || {};
    if (!servers["context-relay"]) {
      errors.push('mcp_config.json must contain mcpServers["context-relay"]');
    }
    if ("auto-handoff" in servers) {
      errors.push('mcp_config.json must not contain legacy "auto-handoff" key');
    }
    const args = Array.isArray(servers["context-relay"]?.args) ? servers["context-relay"].args : [];
    for (const arg of args) {
      if (typeof arg === "string" && arg.includes("${PLUGIN_ROOT}")) {
        const rel = arg.replace(/\$\{PLUGIN_ROOT\}[\\/]?/g, "");
        const target = path.resolve(root, rel);
        if (!isInsideRoot(root, target) || !isFile(target)) {
          errors.push(`mcp_config.json referenced file missing or outside root: ${arg}`);
        }
      }
    }
  }

  const sidecarsRoot = path.join(root, "sidecars");
  if (isDir(sidecarsRoot)) {
    for (const entry of fs.readdirSync(sidecarsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const scDir = path.join(sidecarsRoot, entry.name);
      const scFile = path.join(scDir, "sidecar.json");
      if (!isFile(scFile)) continue;
      const scObj =
        entry.name === "handoff" && sidecarJson
          ? sidecarJson
          : readJsonChecked(scFile, `sidecars/${entry.name}/sidecar.json`, errors);
      if (scObj && Array.isArray(scObj.args)) {
        for (const arg of scObj.args) {
          if (typeof arg !== "string" || arg.startsWith("-")) continue;
          const target = path.resolve(scDir, arg);
          if (!isInsideRoot(root, target) || !isFile(target)) {
            errors.push(`sidecars/${entry.name}/sidecar.json arg missing or outside root: ${arg}`);
          }
        }
      }
    }
  }

  for (const rel of ["rules/AGENTS.md", "skills/handoff/SKILL.md"]) {
    const target = path.resolve(root, rel);
    if (!isInsideRoot(root, target) || !isFile(target)) {
      errors.push(`Missing required plugin file: ${rel}`);
    }
  }
  for (const [rootRel, enRel] of [
    ["plugin.json", "locales/en/plugin.json"],
    ["rules/AGENTS.md", "locales/en/AGENTS.md"],
    ["skills/handoff/SKILL.md", "locales/en/SKILL.md"],
  ]) {
    const rPath = path.join(root, rootRel);
    const ePath = path.join(root, enRel);
    if (isFile(rPath) && isFile(ePath)) {
      if (fs.readFileSync(rPath, "utf8") !== fs.readFileSync(ePath, "utf8")) {
        errors.push(`${rootRel} does not match ${enRel} byte-for-byte`);
      }
    }
  }

  if (sidecarEn && sidecarZh) {
    const enKeys = Object.keys(sidecarEn).sort();
    const zhKeys = Object.keys(sidecarZh).sort();
    if (JSON.stringify(enKeys) !== JSON.stringify(zhKeys)) {
      errors.push("sidecars/handoff/locales/en.json and zh.json keys do not match");
    } else {
      for (const k of enKeys) {
        if (typeof sidecarEn[k] !== "string" || !sidecarEn[k].length) {
          errors.push(`Empty or non-string en locale value for key: ${k}`);
        }
        if (typeof sidecarZh[k] !== "string" || !sidecarZh[k].length) {
          errors.push(`Empty or non-string zh locale value for key: ${k}`);
        }
      }
    }
  }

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
    "scripts/doctor.mjs",
  ];
  for (const rel of pureEnglishFiles) {
    const full = path.join(root, rel);
    if (!isFile(full)) {
      errors.push(`Missing pure-English file: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, "utf8");
    if (CJK_RE.test(text)) {
      errors.push(`Unexpected CJK character in pure-English file: ${rel}`);
    }
  }

  const winAbsHomeRe = new RegExp("[A-Za-z]:(?:\\\\\\\\|/)Users(?:\\\\\\\\|/)", "i");
  const posixHomeRe = /(?:^|[\s"'`])\/(?:Users|home)\/[A-Za-z0-9._-]+\//;
  const scanDirs = ["lib", "locales", "hooks", "mcp", "scripts", "sidecars", "prompts", "rules", "skills", "assets"];
  for (const dir of scanDirs) {
    const rootScan = path.join(root, dir);
    if (!isDir(rootScan)) continue;
    const stack = [rootScan];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          if (/\.(png|jpg|jpeg|gif|ico)$/i.test(entry.name)) continue;
          const text = fs.readFileSync(full, "utf8");
          if (winAbsHomeRe.test(text) || posixHomeRe.test(text)) {
            const rel = path.relative(root, full).replace(/\\/g, "/");
            errors.push(`Machine-specific absolute home path found in ${rel}`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checks: {
      manifestVersion: pkgVersion || null,
      pluginName: rootPlugin?.name || null,
      pureEnglishChecked: pureEnglishFiles.length,
      localeKeys: sidecarEn ? Object.keys(sidecarEn).length : 0,
    },
  };
}

function findNewestNonEmptyDb(geminiDir) {
  const appStats = {};
  let newest = null;
  for (const appDir of getAppDirs("")) {
    const appPath = path.join(geminiDir, appDir);
    const convDir = path.join(appPath, "conversations");
    let dbCount = 0;
    let nonEmptyDbCount = 0;
    if (isDir(convDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(convDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".db")) {
          continue;
        }
        dbCount++;
        const fullPath = path.join(convDir, entry.name);
        try {
          const st = fs.statSync(fullPath);
          if (st.isFile() && st.size > 0) {
            nonEmptyDbCount++;
            if (!newest || st.mtimeMs > newest.mtimeMs) {
              newest = { dbPath: fullPath, appDir, mtimeMs: st.mtimeMs, size: st.size };
            }
          }
        } catch {
          // Ignore stat failures
        }
      }
    }
    appStats[appDir] = {
      exists: isDir(appPath),
      conversationsDirExists: isDir(convDir),
      dbCount,
      nonEmptyDbCount,
    };
  }
  return { appStats, newest };
}

export async function runDoctor(options = {}) {
  const pluginRoot = path.resolve(options.pluginRoot || PLUGIN_ROOT);
  const strict = Boolean(options.strict);
  const homeDir = options.homeDir || os.homedir();
  const geminiDir = getGeminiDir();
  const userStateDir = getUserStateDir();

  const sqliteMod = await import("node:sqlite").catch(() => null);
  const nodeSqliteAvailable = Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function");

  const runtime = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    nodeSqliteAvailable,
    sqliteNote: nodeSqliteAvailable
      ? "Native node:sqlite DatabaseSync available (Node >= 22.5)"
      : "node:sqlite unavailable (Node < 22.5); transcript fallback and stream search active",
  };

  const { appStats, newest } = findNewestNonEmptyDb(geminiDir);
  const existingCatalog = findExistingModelCatalogPath();
  const defaultCatalog = getModelCatalogPath();

  const pluginInstallDir = path.join(geminiDir, "config", "plugins", "context-relay");
  const legacyPluginDir = path.join(geminiDir, "config", "plugins", "auto-handoff");
  const pluginInstall = {
    dir: pluginInstallDir,
    exists: isDir(pluginInstallDir),
    legacyAutoHandoffExists: isDir(legacyPluginDir),
    legacyAutoHandoffDir: legacyPluginDir,
  };

  const configPath = getConfigPath();
  const chainsPath = getChainsPath();
  const historyIndexPath = getHistoryIndexPath();
  const legacyStateDir = getLegacyAutoHandoffStateDir();
  const effectiveConfig = readConfig(configPath);
  const userState = {
    dir: userStateDir,
    exists: isDir(userStateDir),
    configExists: isFile(configPath),
    chainsExists: isFile(chainsPath),
    historyIndexExists: isFile(historyIndexPath),
    legacyStateDirExists: isDir(legacyStateDir),
    activeConfigSummary: {
      language: effectiveConfig.language,
      mode: effectiveConfig.mode,
      thresholdMode: effectiveConfig.thresholdMode,
      handoffOnCompacted: effectiveConfig.handoffOnCompacted,
      seamlessMode: effectiveConfig.seamlessMode,
      autoArchivePrevious: effectiveConfig.autoArchivePrevious,
      subagentMode: effectiveConfig.subagentMode,
    },
  };

  let latestDbProbe;
  if (!newest) {
    latestDbProbe = {
      status: "skip",
      reason: "no-conversation-db",
    };
  } else {
    try {
      const rep = await generateContextReport({
        db: newest.dbPath,
        modelCatalogPath: existingCatalog || undefined,
      });
      if (!rep || rep.error) {
        latestDbProbe = {
          status: rep?.error === "sqlite-unavailable" ? "skip" : "warn",
          reason: rep?.error || "report-failed",
          dbFile: newest.dbPath,
          appDir: newest.appDir,
        };
      } else {
        latestDbProbe = {
          status: "ok",
          dbFile: newest.dbPath,
          appDir: newest.appDir,
          source: rep.source,
          model: rep.model || rep.model_id || "",
          used_tokens: rep.used_tokens ?? null,
          request_budget_tokens: rep.request_budget_tokens ?? null,
          limit_tokens: rep.limit_tokens ?? null,
          telemetry: rep.telemetry
            ? {
                turns: rep.telemetry.session_totals?.turns ?? 0,
                avg_cache_hit_pct: rep.telemetry.session_totals?.avg_cache_hit_pct ?? null,
              }
            : null,
          quota: rep.quota
            ? {
                available: true,
                remaining_pct: rep.quota.remaining_pct ?? null,
                model_id: rep.quota.model_id || "",
              }
            : { available: false },
        };
      }
    } catch (err) {
      latestDbProbe = {
        status: "warn",
        reason: err?.message || String(err),
        dbFile: newest.dbPath,
        appDir: newest.appDir,
      };
    }
  }

  const catalogProbe = {
    path: existingCatalog || defaultCatalog,
    exists: Boolean(existingCatalog && isFile(existingCatalog)),
    modelCount: 0,
    quotaModelCount: 0,
    ageMs: null,
    isFresh: false,
    lsEnvConfigured: Boolean(
      String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim() &&
        String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim()
    ),
  };
  if (catalogProbe.exists) {
    try {
      const st = fs.statSync(existingCatalog);
      const ageMs = Math.max(0, Date.now() - Math.round(st.mtimeMs));
      catalogProbe.ageMs = ageMs;
      catalogProbe.isFresh = ageMs <= 10 * 60 * 1000;
      const parsed = JSON.parse(fs.readFileSync(existingCatalog, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const entries = Object.values(parsed);
        catalogProbe.modelCount = entries.length;
        catalogProbe.quotaModelCount = entries.filter(
          (e) => e?.quotaInfo && Number.isFinite(Number(e.quotaInfo.remainingFraction))
        ).length;
      }
    } catch {
      // Leave counts at 0 on parse error
    }
  }

  const validation = validatePluginStrict(pluginRoot);
  const ok = Boolean(validation.ok);

  return redactDeep(
    {
      ok,
      strict,
      runtime,
      hostApps: {
        geminiDir,
        apps: appStats,
        modelCatalogAvailable: catalogProbe.exists,
      },
      pluginInstall,
      userState,
      latestDbProbe,
      catalogProbe,
      validation,
    },
    homeDir
  );
}

function formatHumanReport(res) {
  const lines = [
    `Context Relay Doctor (${res.ok ? "PASS" : "FAIL"}${res.strict ? " · strict" : ""})`,
    `Runtime: ${res.runtime.platform}/${res.runtime.arch} · Node ${res.runtime.nodeVersion} · ${res.runtime.sqliteNote}`,
    `Host Gemini Dir: ${res.hostApps.geminiDir}`,
  ];
  for (const [appDir, st] of Object.entries(res.hostApps.apps)) {
    lines.push(
      `  - ${appDir}: ${st.exists ? "present" : "absent"} (dbs=${st.dbCount}, nonEmpty=${st.nonEmptyDbCount})`
    );
  }
  lines.push(
    `Plugin Install: ${res.pluginInstall.dir} (${res.pluginInstall.exists ? "installed" : "not installed"}${
      res.pluginInstall.legacyAutoHandoffExists ? ", legacy auto-handoff present" : ""
    })`
  );
  lines.push(
    `User State: ${res.userState.dir} (config=${res.userState.configExists}, chains=${res.userState.chainsExists}, fts=${res.userState.historyIndexExists})`
  );
  if (res.latestDbProbe.status === "ok") {
    const p = res.latestDbProbe;
    lines.push(
      `Latest DB Probe: OK [${p.appDir}] ${p.dbFile} · source=${p.source} · model=${p.model} · used=${p.used_tokens}/${p.request_budget_tokens ?? "?"} · turns=${p.telemetry?.turns ?? 0} · avgCache=${p.telemetry?.avg_cache_hit_pct ?? "n/a"}%`
    );
  } else {
    lines.push(`Latest DB Probe: ${res.latestDbProbe.status} (${res.latestDbProbe.reason})`);
  }
  lines.push(
    `Catalog & LS: catalog=${res.catalogProbe.exists ? `yes (${res.catalogProbe.modelCount} models, ${res.catalogProbe.quotaModelCount} quota, fresh=${res.catalogProbe.isFresh})` : "no"} · lsEnv=${res.catalogProbe.lsEnvConfigured ? "configured" : "not set"}`
  );
  lines.push(
    `Strict Validation: ${res.validation.ok ? "OK" : `FAILED (${res.validation.errors.length} error(s))`}`
  );
  for (const err of res.validation.errors) {
    lines.push(`  [ERR] ${err}`);
  }
  return lines.join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Context Relay Doctor & Offline Strict Validator

Usage:
  node scripts/doctor.mjs [--strict] [--json] [--help]

Options:
  --strict    Run strict offline plugin validation (always evaluated, emphasized in exit status)
  --json      Output machine-readable redacted JSON report
  --help, -h  Show this help message
`);
    return;
  }

  const result = await runDoctor({ strict: argv.includes("--strict") });
  if (argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(formatHumanReport(result) + "\n");
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

if (isMainEntry(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${redactHome(err?.message || String(err))}\n`);
    process.exitCode = 1;
  });
}
