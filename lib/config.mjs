import fs from "node:fs";
import path from "node:path";
import { updateJsonLocked } from "./file-lock.mjs";
import {
  getConfigPath,
  getLegacyAutoHandoffStateDir,
  getLegacyConfigPath,
  migrateLegacyUserStateDir,
} from "./paths.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  language: "en",
  mode: "continue",
  thresholdMode: "budget_ratio",
  softBudgetRatio: 0.8,
  budgetRatio: 0.9,
  fixedSoftThresholdTokens: 160000,
  fixedThresholdTokens: 200000,
  fallbackThresholdTokens: 200000,
  minThresholdTokens: 80000,
  retriggerDeltaTokens: 30000,
  handoffOnCompacted: false,
  seamlessMode: false,
  autoArchivePrevious: false,
  subagentMode: "codex_relay",
  skipSubagents: false,
  modelOverrides: {},
});

const VALID_MODES = new Set(["continue", "remind_only"]);
const VALID_THRESHOLD_MODES = new Set(["budget_ratio", "limit_ratio", "fixed"]);
const VALID_SUBAGENT_MODES = new Set(["codex_relay", "skip", "standard"]);

export function normalizeLanguage(raw, fallback = DEFAULT_CONFIG.language) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return fallback;
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("en")) return "en";
  return fallback;
}

function normalizePositiveInt(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  const floored = Math.floor(num);
  return floored > 0 ? floored : fallback;
}

function deriveSoftFromHard(hardTokens, softRatio, hardRatio) {
  if (!Number.isFinite(hardTokens) || hardTokens <= 0) return 0;
  if (
    !Number.isFinite(softRatio) ||
    !Number.isFinite(hardRatio) ||
    hardRatio <= 0 ||
    softRatio >= hardRatio
  ) {
    return hardTokens;
  }
  const scaled = Math.floor(hardTokens * (softRatio / hardRatio));
  return Math.min(hardTokens, Math.max(1, scaled));
}

function normalizeModelOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      const hardNum = Number(
        rawVal.hard ?? rawVal.threshold ?? rawVal.hardThresholdTokens
      );
      if (Number.isFinite(hardNum) && hardNum > 0) {
        const hard = Math.floor(hardNum) > 0 ? Math.floor(hardNum) : hardNum;
        const softNum = Number(
          rawVal.soft ?? rawVal.softThreshold ?? rawVal.softThresholdTokens
        );
        if (Number.isFinite(softNum) && softNum > 0) {
          const soft = Math.min(
            hard,
            Math.floor(softNum) > 0 ? Math.floor(softNum) : softNum
          );
          out[key] = { soft, hard };
        } else {
          out[key] = { hard };
        }
      }
      continue;
    }
    const num = Number(rawVal);
    if (Number.isFinite(num) && num > 0) {
      out[key] = Math.floor(num) > 0 ? Math.floor(num) : num;
    }
  }
  return out;
}

export function normalizeConfig(raw) {
  const src =
    raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const language = normalizeLanguage(src.language);
  const mode = VALID_MODES.has(src.mode) ? src.mode : DEFAULT_CONFIG.mode;
  const thresholdMode = VALID_THRESHOLD_MODES.has(src.thresholdMode)
    ? src.thresholdMode
    : DEFAULT_CONFIG.thresholdMode;

  const rawRatio = Number(src.budgetRatio);
  const budgetRatio =
    Number.isFinite(rawRatio) && rawRatio >= 0.1 && rawRatio <= 1.0
      ? rawRatio
      : DEFAULT_CONFIG.budgetRatio;

  const rawSoftRatio = Number(src.softBudgetRatio);
  let softBudgetRatio;
  if (
    src.softBudgetRatio !== undefined &&
    Number.isFinite(rawSoftRatio) &&
    rawSoftRatio >= 0.1 &&
    rawSoftRatio <= 1.0
  ) {
    softBudgetRatio = Math.min(rawSoftRatio, budgetRatio);
  } else if (src.budgetRatio !== undefined) {
    // Legacy single-threshold configs without softBudgetRatio: keep <= budgetRatio cleanly
    softBudgetRatio = Math.min(DEFAULT_CONFIG.softBudgetRatio, budgetRatio);
  } else {
    softBudgetRatio = Math.min(DEFAULT_CONFIG.softBudgetRatio, budgetRatio);
  }

  const fixedThresholdTokens = normalizePositiveInt(
    src.fixedThresholdTokens,
    DEFAULT_CONFIG.fixedThresholdTokens
  );

  let fixedSoftThresholdTokens;
  if (src.fixedSoftThresholdTokens !== undefined) {
    const parsedSoft = normalizePositiveInt(
      src.fixedSoftThresholdTokens,
      DEFAULT_CONFIG.fixedSoftThresholdTokens
    );
    fixedSoftThresholdTokens = Math.min(fixedThresholdTokens, parsedSoft);
  } else if (src.fixedThresholdTokens !== undefined) {
    fixedSoftThresholdTokens = deriveSoftFromHard(
      fixedThresholdTokens,
      softBudgetRatio,
      budgetRatio
    );
  } else {
    fixedSoftThresholdTokens = Math.min(
      fixedThresholdTokens,
      DEFAULT_CONFIG.fixedSoftThresholdTokens
    );
  }

  let subagentMode;
  if (VALID_SUBAGENT_MODES.has(src.subagentMode)) {
    subagentMode = src.subagentMode;
  } else if (src.skipSubagents === true) {
    subagentMode = "skip";
  } else if (src.skipSubagents === false) {
    subagentMode = "standard";
  } else {
    subagentMode = DEFAULT_CONFIG.subagentMode;
  }

  return {
    language,
    mode,
    thresholdMode,
    softBudgetRatio,
    budgetRatio,
    fixedSoftThresholdTokens,
    fixedThresholdTokens,
    fallbackThresholdTokens: normalizePositiveInt(
      src.fallbackThresholdTokens,
      DEFAULT_CONFIG.fallbackThresholdTokens
    ),
    minThresholdTokens: normalizePositiveInt(
      src.minThresholdTokens,
      DEFAULT_CONFIG.minThresholdTokens
    ),
    retriggerDeltaTokens: normalizePositiveInt(
      src.retriggerDeltaTokens,
      DEFAULT_CONFIG.retriggerDeltaTokens
    ),
    handoffOnCompacted:
      typeof src.handoffOnCompacted === "boolean"
        ? src.handoffOnCompacted
        : DEFAULT_CONFIG.handoffOnCompacted,
    seamlessMode:
      typeof src.seamlessMode === "boolean"
        ? src.seamlessMode
        : DEFAULT_CONFIG.seamlessMode,
    autoArchivePrevious:
      typeof src.autoArchivePrevious === "boolean"
        ? src.autoArchivePrevious
        : DEFAULT_CONFIG.autoArchivePrevious,
    subagentMode,
    skipSubagents: subagentMode === "skip",
    modelOverrides: normalizeModelOverrides(src.modelOverrides),
  };
}

function hasExplicitDataDirOverride() {
  return Boolean(
    String(process.env.CONTEXT_RELAY_DATA_DIR || "").trim() ||
      String(process.env.AUTO_HANDOFF_DATA_DIR || "").trim()
  );
}

export function readConfig(configPath = getConfigPath()) {
  try {
    const isDefaultPath = path.resolve(configPath) === path.resolve(getConfigPath());
    if (isDefaultPath && !fs.existsSync(configPath) && !hasExplicitDataDirOverride()) {
      try {
        migrateLegacyUserStateDir();
      } catch {
        // Ignore migration errors on read
      }
    }
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      return normalizeConfig(JSON.parse(raw));
    }
    if (isDefaultPath) {
      const legacyAutoHandoffCfg = path.join(
        getLegacyAutoHandoffStateDir(),
        "config.json"
      );
      if (fs.existsSync(legacyAutoHandoffCfg)) {
        const raw = fs.readFileSync(legacyAutoHandoffCfg, "utf8");
        return normalizeConfig(JSON.parse(raw));
      }
      const legacyPath = getLegacyConfigPath();
      if (fs.existsSync(legacyPath)) {
        const raw = fs.readFileSync(legacyPath, "utf8");
        return normalizeConfig(JSON.parse(raw));
      }
    }
    return normalizeConfig({});
  } catch {
    return normalizeConfig({});
  }
}

export function writeConfig(patchOrFull, configPath = getConfigPath()) {
  const input =
    patchOrFull && typeof patchOrFull === "object" && !Array.isArray(patchOrFull)
      ? patchOrFull
      : {};
  const isDefaultPath = path.resolve(configPath) === path.resolve(getConfigPath());
  if (isDefaultPath && !fs.existsSync(configPath) && !hasExplicitDataDirOverride()) {
    try {
      migrateLegacyUserStateDir();
    } catch {
      // Ignore migration errors before write
    }
  }
  const legacyPath = isDefaultPath ? getLegacyConfigPath() : "";
  const opts =
    legacyPath && fs.existsSync(legacyPath) ? { seedFromPath: legacyPath } : {};

  return updateJsonLocked(
    configPath,
    (current) => {
      const hasKeys =
        current &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        Object.keys(current).length > 0;
      const base = hasKeys ? normalizeConfig(current) : readConfig(configPath);
      const merged = {
        ...base,
        ...input,
        modelOverrides:
          input.modelOverrides !== undefined
            ? input.modelOverrides
            : base.modelOverrides,
      };
      if (input.subagentMode !== undefined && input.skipSubagents === undefined) {
        merged.skipSubagents = merged.subagentMode === "skip";
      } else if (input.skipSubagents !== undefined && input.subagentMode === undefined) {
        merged.subagentMode = input.skipSubagents ? "skip" : "standard";
      }
      return normalizeConfig(merged);
    },
    {},
    opts
  );
}

function resolveOverrideValues(val, cfg) {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const hard = val.hard;
    const soft =
      val.soft !== undefined
        ? Math.min(hard, val.soft)
        : deriveSoftFromHard(hard, cfg.softBudgetRatio, cfg.budgetRatio);
    return { softThreshold: soft, threshold: hard };
  }
  const hard = Number(val);
  return {
    softThreshold: deriveSoftFromHard(hard, cfg.softBudgetRatio, cfg.budgetRatio),
    threshold: hard,
  };
}

function matchModelOverride(report, overrides, cfg) {
  if (!overrides || typeof overrides !== "object") return null;
  const targets = [report?.model_id, report?.model]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  if (targets.length === 0) return null;

  const entries = Object.entries(overrides).filter(([k, v]) => {
    if (!String(k || "").trim()) return false;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Number.isFinite(Number(v.hard)) && Number(v.hard) > 0;
    }
    return Number.isFinite(Number(v)) && Number(v) > 0;
  });

  for (const matcher of [
    (t, normKey) => t === normKey,
    (t, normKey) => t.includes(normKey),
  ]) {
    for (const [key, val] of entries) {
      const normKey = key.trim().toLowerCase();
      if (targets.some((t) => matcher(t, normKey))) {
        return { key, ...resolveOverrideValues(val, cfg) };
      }
    }
  }

  return null;
}

function parseEnvThreshold(rawThreshold, rawSoft) {
  const str = String(rawThreshold ?? "").trim();
  if (!str) return null;
  const rangeMatch = str.match(/^(\d+(?:\.\d+)?)\s*[-–:,]\s*(\d+(?:\.\d+)?)$/);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && a > 0 && Number.isFinite(b) && b > 0) {
      const hard = Math.max(a, b);
      const soft = Math.min(a, b);
      return {
        softThreshold: Math.floor(soft) > 0 ? Math.floor(soft) : Math.ceil(soft),
        threshold: Math.floor(hard) > 0 ? Math.floor(hard) : Math.ceil(hard),
      };
    }
  }
  const envNum = Number(str);
  if (!Number.isFinite(envNum) || envNum <= 0) return null;
  const threshold =
    Math.floor(envNum) > 0 ? Math.floor(envNum) : Math.ceil(envNum);
  const softNum = Number(rawSoft);
  const softThreshold =
    Number.isFinite(softNum) && softNum > 0
      ? Math.min(
          threshold,
          Math.floor(softNum) > 0 ? Math.floor(softNum) : Math.ceil(softNum)
        )
      : threshold;
  return { softThreshold, threshold };
}

function buildThresholdResult({
  softThreshold,
  threshold,
  source,
  cfg,
  matchedModel,
  budget,
  limit,
}) {
  const hard = Math.max(1, Math.floor(threshold));
  const soft = Math.min(hard, Math.max(1, Math.floor(softThreshold || hard)));
  const result = {
    language: cfg.language,
    threshold: hard,
    hardThreshold: hard,
    softThreshold: soft,
    hasSoftZone: soft < hard,
    source,
    mode: cfg.mode,
    thresholdMode: cfg.thresholdMode,
    budgetRatio: cfg.budgetRatio,
    softBudgetRatio: cfg.softBudgetRatio,
    seamlessMode: cfg.seamlessMode,
    autoArchivePrevious: cfg.autoArchivePrevious,
    subagentMode: cfg.subagentMode,
    skipSubagents: cfg.skipSubagents,
  };
  if (matchedModel) result.matchedModel = matchedModel;
  if (Number.isFinite(budget) && budget > 0) result.budget = budget;
  if (Number.isFinite(limit) && limit > 0) result.limit = limit;
  return result;
}

function computeRatioPair({ base, cfg, capAtBase = false }) {
  const hardRatio = cfg.budgetRatio;
  const softRatio = cfg.softBudgetRatio;
  const minThreshold = cfg.minThresholdTokens;

  let threshold = Math.floor(base * hardRatio);
  if (base > minThreshold) {
    threshold = Math.max(threshold, minThreshold);
  }
  if (capAtBase) {
    threshold = Math.min(Math.floor(base), threshold);
  }

  let softThreshold = threshold;
  if (softRatio < hardRatio) {
    softThreshold = Math.floor(base * softRatio);
    if (base > minThreshold) {
      const scaledMin = Math.floor(minThreshold * (softRatio / hardRatio));
      softThreshold = Math.max(softThreshold, scaledMin);
    }
    if (capAtBase) {
      softThreshold = Math.min(Math.floor(base), softThreshold);
    }
    softThreshold = Math.min(threshold, Math.max(1, softThreshold));
  }

  return { softThreshold, threshold };
}

export function resolveThreshold(
  report,
  config = {},
  envOverride =
    String(process.env.CONTEXT_RELAY_THRESHOLD || "").trim() ||
    process.env.AUTO_HANDOFF_THRESHOLD,
  envSoftOverride =
    String(process.env.CONTEXT_RELAY_SOFT_THRESHOLD || "").trim() ||
    process.env.AUTO_HANDOFF_SOFT_THRESHOLD
) {
  const cfg = normalizeConfig(config);
  const limit = Number(report?.limit_tokens);
  const budget = Number(report?.request_budget_tokens);

  const envParsed = parseEnvThreshold(envOverride, envSoftOverride);
  if (envParsed !== null) {
    return buildThresholdResult({
      ...envParsed,
      source: "env",
      cfg,
      budget,
      limit,
    });
  }

  const override = matchModelOverride(report, cfg.modelOverrides, cfg);
  if (override !== null) {
    return buildThresholdResult({
      softThreshold: override.softThreshold,
      threshold: override.threshold,
      source: "modelOverride",
      matchedModel: override.key,
      cfg,
      budget,
      limit,
    });
  }

  if (cfg.thresholdMode === "fixed") {
    return buildThresholdResult({
      softThreshold: cfg.fixedSoftThresholdTokens,
      threshold: cfg.fixedThresholdTokens,
      source: "fixed",
      cfg,
      budget,
      limit,
    });
  }

  if (cfg.thresholdMode === "limit_ratio" && Number.isFinite(limit) && limit > 0) {
    const pair = computeRatioPair({ base: limit, cfg, capAtBase: true });
    return buildThresholdResult({
      ...pair,
      source: "limit_tokens",
      cfg,
      budget,
      limit,
    });
  }

  if (Number.isFinite(budget) && budget > 0) {
    const pair = computeRatioPair({ base: budget, cfg, capAtBase: false });
    return buildThresholdResult({
      ...pair,
      source: "request_budget_tokens",
      cfg,
      budget,
      limit,
    });
  }

  if (Number.isFinite(limit) && limit > 0) {
    const fallbackThreshold = cfg.fallbackThresholdTokens;
    const threshold = Math.min(
      Math.floor(limit * cfg.budgetRatio),
      fallbackThreshold
    );
    const softThreshold = deriveSoftFromHard(
      threshold,
      cfg.softBudgetRatio,
      cfg.budgetRatio
    );
    return buildThresholdResult({
      softThreshold,
      threshold,
      source: "limit_tokens",
      cfg,
      budget,
      limit,
    });
  }

  const fallbackThreshold = cfg.fallbackThresholdTokens;
  return buildThresholdResult({
    softThreshold: deriveSoftFromHard(
      fallbackThreshold,
      cfg.softBudgetRatio,
      cfg.budgetRatio
    ),
    threshold: fallbackThreshold,
    source: "fallback",
    cfg,
    budget,
    limit,
  });
}
