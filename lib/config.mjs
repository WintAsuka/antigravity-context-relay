import fs from "node:fs";
import path from "node:path";
import { getConfigPath } from "./paths.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  mode: "continue",
  thresholdMode: "budget_ratio",
  budgetRatio: 0.75,
  fixedThresholdTokens: 200000,
  fallbackThresholdTokens: 200000,
  minThresholdTokens: 80000,
  retriggerDeltaTokens: 30000,
  handoffOnCompacted: true,
  modelOverrides: {},
});

const VALID_MODES = new Set(["continue", "remind_only"]);
const VALID_THRESHOLD_MODES = new Set(["budget_ratio", "limit_ratio", "fixed"]);

function normalizePositiveInt(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  const floored = Math.floor(num);
  return floored > 0 ? floored : fallback;
}

function normalizeModelOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey || "").trim();
    const num = Number(rawVal);
    if (key && Number.isFinite(num) && num > 0) {
      out[key] = Math.floor(num) > 0 ? Math.floor(num) : num;
    }
  }
  return out;
}

export function normalizeConfig(raw) {
  const src =
    raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const mode = VALID_MODES.has(src.mode) ? src.mode : DEFAULT_CONFIG.mode;
  const thresholdMode = VALID_THRESHOLD_MODES.has(src.thresholdMode)
    ? src.thresholdMode
    : DEFAULT_CONFIG.thresholdMode;

  const rawRatio = Number(src.budgetRatio);
  const budgetRatio =
    Number.isFinite(rawRatio) && rawRatio >= 0.1 && rawRatio <= 1.0
      ? rawRatio
      : DEFAULT_CONFIG.budgetRatio;

  return {
    mode,
    thresholdMode,
    budgetRatio,
    fixedThresholdTokens: normalizePositiveInt(
      src.fixedThresholdTokens,
      DEFAULT_CONFIG.fixedThresholdTokens
    ),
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
    modelOverrides: normalizeModelOverrides(src.modelOverrides),
  };
}

export function readConfig(configPath = getConfigPath()) {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return normalizeConfig({});
  }
}

export function writeConfig(patchOrFull, configPath = getConfigPath()) {
  const base = readConfig(configPath);
  const input =
    patchOrFull && typeof patchOrFull === "object" && !Array.isArray(patchOrFull)
      ? patchOrFull
      : {};

  const merged = {
    ...base,
    ...input,
    modelOverrides:
      input.modelOverrides !== undefined
        ? input.modelOverrides
        : base.modelOverrides,
  };
  const normalized = normalizeConfig(merged);
  const content = JSON.stringify(normalized, null, 2) + "\n";

  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(configPath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, configPath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    fs.writeFileSync(configPath, content, "utf8");
  }
  return normalized;
}

function matchModelOverride(report, overrides) {
  if (!overrides || typeof overrides !== "object") return null;
  const targets = [report?.model_id, report?.model]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  if (targets.length === 0) return null;

  const entries = Object.entries(overrides).filter(
    ([k, v]) =>
      String(k || "").trim() && Number.isFinite(Number(v)) && Number(v) > 0
  );

  for (const [key, val] of entries) {
    const normKey = key.trim().toLowerCase();
    if (targets.includes(normKey)) {
      return { key, threshold: Math.floor(Number(val)) };
    }
  }

  for (const [key, val] of entries) {
    const normKey = key.trim().toLowerCase();
    if (targets.some((t) => t.includes(normKey))) {
      return { key, threshold: Math.floor(Number(val)) };
    }
  }

  return null;
}

export function resolveThreshold(
  report,
  config = {},
  envOverride = process.env.AUTO_HANDOFF_THRESHOLD
) {
  const cfg = normalizeConfig(config);

  const envNum = Number(envOverride);
  if (Number.isFinite(envNum) && envNum > 0) {
    const threshold = Math.floor(envNum) > 0 ? Math.floor(envNum) : Math.ceil(envNum);
    return {
      threshold,
      source: "env",
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio: cfg.budgetRatio,
    };
  }

  const override = matchModelOverride(report, cfg.modelOverrides);
  if (override !== null) {
    return {
      threshold: override.threshold,
      source: "modelOverride",
      matchedModel: override.key,
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio: cfg.budgetRatio,
    };
  }

  if (cfg.thresholdMode === "fixed") {
    return {
      threshold: cfg.fixedThresholdTokens,
      source: "fixed",
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio: cfg.budgetRatio,
    };
  }

  const budgetRatio = cfg.budgetRatio;
  const minThreshold = cfg.minThresholdTokens;
  const fallbackThreshold = cfg.fallbackThresholdTokens;
  const limit = Number(report?.limit_tokens);
  const budget = Number(report?.request_budget_tokens);

  if (cfg.thresholdMode === "limit_ratio" && Number.isFinite(limit) && limit > 0) {
    const raw = Math.max(minThreshold, Math.floor(limit * budgetRatio));
    const threshold = Math.min(Math.floor(limit), raw);
    return {
      threshold,
      source: "limit_tokens",
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio,
    };
  }

  if (Number.isFinite(budget) && budget > 0) {
    let threshold = Math.floor(budget * budgetRatio);
    if (budget > minThreshold) {
      threshold = Math.max(threshold, minThreshold);
    }
    return {
      threshold,
      source: "request_budget_tokens",
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio,
    };
  }

  if (Number.isFinite(limit) && limit > 0) {
    const threshold = Math.min(Math.floor(limit * budgetRatio), fallbackThreshold);
    return {
      threshold,
      source: "limit_tokens",
      mode: cfg.mode,
      thresholdMode: cfg.thresholdMode,
      budgetRatio,
    };
  }

  return {
    threshold: fallbackThreshold,
    source: "fallback",
    mode: cfg.mode,
    thresholdMode: cfg.thresholdMode,
    budgetRatio,
  };
}
