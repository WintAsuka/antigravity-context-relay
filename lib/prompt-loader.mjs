import fs from "node:fs";
import path from "node:path";
import { readJsonSafe, updateJsonLocked, writeTextAtomic } from "./file-lock.mjs";
import {
  UUID_RE,
  getCustomPromptPath,
  getDefaultPromptPath,
  getPresetsDir,
  getUserPromptsDir,
} from "./paths.mjs";
import { readChainsRegistry } from "./chains.mjs";
import {
  getBuiltinPresets,
  getPresetMeta,
  getRuntimeLanguage,
} from "./i18n.mjs";

export const BUILTIN_PRESETS = Object.freeze(getBuiltinPresets("en"));

const BUILTIN_IDS = new Set(BUILTIN_PRESETS.map((p) => p.id));

function promptLocaleText(lang = "en") {
  if (lang === "zh") {
    return {
      customDesc: "用户自定义模板",
      legacyName: "自定义模板 (原 custom.md)",
      legacyDesc: "从旧版 prompts/custom.md 自动迁移保留的模板",
      legacySaveName: "自定义模板",
      legacySaveDesc: "通过编辑保存的自定义模板",
      emptyContentErr: "模板内容不能为空",
      needConvIdErr: "需要有效的 conversationId 才能为当前对话绑定模板",
      notFoundErr: (id) => `未找到模板: ${id}`,
      builtinProtectedErr: "内置预设模板受保护，不能删除",
      customNotFoundErr: (id) => `未找到自定义模板: ${id}`,
    };
  }
  return {
    customDesc: "Custom user template",
    legacyName: "Custom Template (migrated custom.md)",
    legacyDesc: "Automatically migrated from legacy prompts/custom.md",
    legacySaveName: "Custom Template",
    legacySaveDesc: "Custom template saved from editor",
    emptyContentErr: "Prompt content cannot be empty.",
    needConvIdErr: "A valid conversationId is required to bind a template to a conversation.",
    notFoundErr: (id) => `Template not found: ${id}`,
    builtinProtectedErr: "Built-in preset templates are protected and cannot be deleted.",
    customNotFoundErr: (id) => `Custom template not found: ${id}`,
  };
}

function readTextIfNonEmpty(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

function sanitizeTemplateId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned;
}

function getRegistryPath(userDir = getUserPromptsDir()) {
  return path.join(userDir, "registry.json");
}

function getBuiltinFilePath(id, lang = "en") {
  if (id === "default") return getDefaultPromptPath(lang);
  return path.join(getPresetsDir(lang), `${id}.md`);
}

function getCustomFilePath(id, userDir = getUserPromptsDir()) {
  return path.join(userDir, `${id}.md`);
}

function normalizeRegistry(raw) {
  const convMap = {};
  if (raw?.conversationTemplates && typeof raw.conversationTemplates === "object") {
    for (const [k, v] of Object.entries(raw.conversationTemplates)) {
      const id = String(k || "").trim().toLowerCase();
      const tplId = String(v || "").trim();
      if (id && tplId) convMap[id] = tplId;
    }
  }
  const customMap = {};
  if (raw?.customTemplates && typeof raw.customTemplates === "object") {
    for (const [k, v] of Object.entries(raw.customTemplates)) {
      const id = sanitizeTemplateId(k);
      if (!id || BUILTIN_IDS.has(id) || !v || typeof v !== "object") continue;
      customMap[id] = {
        id,
        name: String(v.name || id).trim() || id,
        description: String(v.description || "").trim(),
        updatedAt: v.updatedAt || null,
      };
    }
  }
  return {
    version: 1,
    globalTemplateId: String(raw?.globalTemplateId || "default").trim() || "default",
    conversationTemplates: convMap,
    customTemplates: customMap,
  };
}

function mergeDiscoveredCustomTemplates(reg, userDir, txt) {
  if (!fs.existsSync(userDir)) return;
  try {
    for (const entry of fs.readdirSync(userDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const id = sanitizeTemplateId(entry.name.slice(0, -3));
      if (id && !BUILTIN_IDS.has(id) && !reg.customTemplates[id]) {
        reg.customTemplates[id] = {
          id,
          name: id,
          description: txt.customDesc,
          updatedAt: null,
        };
      }
    }
  } catch {
    // Ignore scan errors
  }
}

function hydrateRegistry(
  raw,
  { regPath, userDir, legacyCustomPath, migrateLegacy, txt }
) {
  const reg = normalizeRegistry(raw);
  mergeDiscoveredCustomTemplates(reg, userDir, txt);

  if (migrateLegacy && !fs.existsSync(regPath)) {
    const legacyContent = readTextIfNonEmpty(legacyCustomPath);
    if (legacyContent !== null) {
      const legacyId = "custom-legacy";
      const destPath = getCustomFilePath(legacyId, userDir);
      if (!fs.existsSync(destPath)) {
        writeTextAtomic(destPath, legacyContent.trim() + "\n");
      }
      reg.customTemplates[legacyId] = {
        id: legacyId,
        name: txt.legacyName,
        description: txt.legacyDesc,
        updatedAt: new Date().toISOString(),
      };
      reg.globalTemplateId = legacyId;
    }
  }

  return reg;
}

/**
 * Load user template registry and migrate any legacy `prompts/custom.md` once
 * so existing user customizations remain active without losing new presets.
 */
export function readPromptRegistry({
  userDir = getUserPromptsDir(),
  legacyCustomPath = getCustomPromptPath(),
  migrateLegacy = true,
  language = "",
} = {}) {
  const lang = getRuntimeLanguage(language);
  const txt = promptLocaleText(lang);
  const regPath = getRegistryPath(userDir);

  if (
    migrateLegacy &&
    !fs.existsSync(regPath) &&
    readTextIfNonEmpty(legacyCustomPath) !== null
  ) {
    return updateJsonLocked(
      regPath,
      (raw) =>
        hydrateRegistry(raw, {
          regPath,
          userDir,
          legacyCustomPath,
          migrateLegacy: true,
          txt,
        }),
      {}
    );
  }

  return hydrateRegistry(readJsonSafe(regPath, {}), {
    regPath,
    userDir,
    legacyCustomPath,
    migrateLegacy: false,
    txt,
  });
}

function readTemplateById(
  id,
  { userDir = getUserPromptsDir(), reg, language = "" } = {}
) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const lang = getRuntimeLanguage(language);
  const txt = promptLocaleText(lang);

  if (BUILTIN_IDS.has(cleanId)) {
    const meta = getPresetMeta(cleanId, lang);
    const filePath = getBuiltinFilePath(cleanId, lang);
    const content =
      readTextIfNonEmpty(filePath) ||
      readTextIfNonEmpty(getDefaultPromptPath(lang)) ||
      "";
    return {
      id: meta.id,
      name: meta.name,
      description: meta.description,
      builtin: true,
      isCustom: cleanId !== "default",
      path: filePath,
      content,
    };
  }

  const registry = reg || readPromptRegistry({ userDir, language: lang });
  const customMeta = registry.customTemplates[cleanId];
  const filePath = getCustomFilePath(cleanId, userDir);
  const content = readTextIfNonEmpty(filePath);
  if (content !== null) {
    return {
      id: cleanId,
      name: customMeta?.name || cleanId,
      description: customMeta?.description || txt.customDesc,
      builtin: false,
      isCustom: true,
      path: filePath,
      content,
      updatedAt: customMeta?.updatedAt || null,
    };
  }

  return null;
}

function buildTemplateList(
  reg,
  { userDir = getUserPromptsDir(), language = "" } = {}
) {
  const lang = getRuntimeLanguage(language);
  const templates = [];

  for (const preset of getBuiltinPresets(lang)) {
    const loaded = readTemplateById(preset.id, { userDir, reg, language: lang });
    if (loaded) templates.push(loaded);
  }

  for (const id of Object.keys(reg.customTemplates)) {
    const loaded = readTemplateById(id, { userDir, reg, language: lang });
    if (loaded) templates.push(loaded);
  }

  return templates;
}

function findMatchingTemplate(query, templates, lang = "en") {
  const q = String(query || "").trim();
  if (!q) return null;
  const qLower = q.toLowerCase();

  const getSearchTerms = (tpl) => {
    if (!tpl.builtin) return [];
    const meta = getPresetMeta(tpl.id, lang);
    return meta ? [...(meta.allNames || []), ...(meta.aliases || [])] : [];
  };

  return (
    templates.find((t) => t.id.toLowerCase() === qLower) ||
    templates.find((t) => t.name.toLowerCase() === qLower) ||
    templates.find((t) =>
      getSearchTerms(t).some((term) => term.toLowerCase() === qLower)
    ) ||
    templates.find((t) => t.id.toLowerCase().includes(qLower)) ||
    templates.find((t) => t.name.toLowerCase().includes(qLower)) ||
    templates.find((t) =>
      getSearchTerms(t).some((term) => term.toLowerCase().includes(qLower))
    ) ||
    null
  );
}

export function listPromptTemplates({
  userDir = getUserPromptsDir(),
  language = "",
} = {}) {
  const lang = getRuntimeLanguage(language);
  const reg = readPromptRegistry({ userDir, language: lang });
  const templates = buildTemplateList(reg, { userDir, language: lang });
  return { reg, templates };
}

/**
 * Find a template by exact ID, exact name, bilingual alias, or partial case-insensitive match.
 */
export function matchPromptTemplate(
  query,
  { userDir = getUserPromptsDir(), language = "" } = {}
) {
  const q = String(query || "").trim();
  if (!q) return null;
  const lang = getRuntimeLanguage(language);
  const { templates } = listPromptTemplates({ userDir, language: lang });
  return findMatchingTemplate(q, templates, lang);
}

export const GLOBAL_OVERRIDE_SENTINEL = "@global";

function findInheritedTemplateId(conversationId, reg, { ignoreSelf = false } = {}) {
  const convClean = String(conversationId || "").trim().toLowerCase();
  if (!UUID_RE.test(convClean)) return { templateId: "", scope: "global", inheritedFrom: "" };

  if (!ignoreSelf && reg.conversationTemplates[convClean]) {
    if (reg.conversationTemplates[convClean] === GLOBAL_OVERRIDE_SENTINEL) {
      return { templateId: "", scope: "global", inheritedFrom: "" };
    }
    return {
      templateId: reg.conversationTemplates[convClean],
      scope: "conversation",
      inheritedFrom: convClean,
    };
  }

  const registry = readChainsRegistry();
  const nodes = registry?.nodes || {};
  let cur = nodes[convClean];
  const seen = new Set([convClean]);
  while (cur && cur.parentId) {
    const pKey = String(cur.parentId).trim().toLowerCase();
    if (!pKey || seen.has(pKey)) break;
    seen.add(pKey);
    if (reg.conversationTemplates[pKey]) {
      if (reg.conversationTemplates[pKey] === GLOBAL_OVERRIDE_SENTINEL) {
        return { templateId: "", scope: "global", inheritedFrom: "" };
      }
      return {
        templateId: reg.conversationTemplates[pKey],
        scope: "chain",
        inheritedFrom: pKey,
      };
    }
    cur = nodes[pKey];
  }

  return { templateId: "", scope: "global", inheritedFrom: "" };
}

/**
 * Resolve the effective prompt template for a conversation:
 * 1) Explicit templateQuery (--template)
 * 2) Conversation-bound template or ancestor chain-inherited template
 * 3) Seamless mode default (codex-seamless when globalTemplateId is "default")
 * 4) Global default template or built-in default template
 */
export function getActivePromptInfo({
  conversationId = "",
  templateQuery = "",
  userDir = getUserPromptsDir(),
  legacyCustomPath = getCustomPromptPath(),
  language = "",
  seamlessMode = false,
} = {}) {
  const lang = getRuntimeLanguage(language);
  const defaultPath = getDefaultPromptPath(lang);
  const customPath = legacyCustomPath;
  const { reg, templates } = listPromptTemplates({ userDir, language: lang });

  // 1) Explicit template override
  if (templateQuery) {
    const matched = matchPromptTemplate(templateQuery, { userDir, language: lang });
    if (matched) {
      return {
        ...matched,
        language: lang,
        scope: "explicit",
        inheritedFrom: "",
        globalTemplateId: reg.globalTemplateId,
        conversationTemplateId:
          findInheritedTemplateId(conversationId, reg).templateId || "",
        defaultPath,
        customPath,
        templates,
      };
    }
  }

  // 2) Conversation or inherited chain template
  const inherited = findInheritedTemplateId(conversationId, reg);
  if (inherited.templateId) {
    const tpl = readTemplateById(inherited.templateId, {
      userDir,
      reg,
      language: lang,
    });
    if (tpl) {
      return {
        ...tpl,
        language: lang,
        scope: inherited.scope,
        inheritedFrom: inherited.inheritedFrom,
        globalTemplateId: reg.globalTemplateId,
        conversationTemplateId: inherited.templateId,
        defaultPath,
        customPath,
        templates,
      };
    }
  }

  // 2.5) Seamless mode defaults to codex-seamless when globalTemplateId is "default"
  if (seamlessMode && reg.globalTemplateId === "default") {
    const seamlessTpl = readTemplateById("codex-seamless", {
      userDir,
      reg,
      language: lang,
    });
    if (seamlessTpl) {
      return {
        ...seamlessTpl,
        language: lang,
        scope: "seamless",
        inheritedFrom: "",
        globalTemplateId: reg.globalTemplateId,
        conversationTemplateId: "",
        defaultPath,
        customPath,
        templates,
      };
    }
  }

  // 3) Global default template
  const globalTpl = readTemplateById(reg.globalTemplateId, {
    userDir,
    reg,
    language: lang,
  });
  if (globalTpl) {
    return {
      ...globalTpl,
      language: lang,
      scope: globalTpl.id === "default" ? "default" : "global",
      inheritedFrom: "",
      globalTemplateId: globalTpl.id,
      conversationTemplateId: "",
      defaultPath,
      customPath,
      templates,
    };
  }

  // 4) Fallback to built-in default
  const fallbackMeta = getPresetMeta("default", lang);
  const fallbackTpl = readTemplateById("default", { userDir, reg, language: lang }) || {
    id: "default",
    name: fallbackMeta.name,
    description: fallbackMeta.description,
    builtin: true,
    isCustom: false,
    path: defaultPath,
    content: readTextIfNonEmpty(defaultPath) || "",
  };

  return {
    ...fallbackTpl,
    language: lang,
    scope: "default",
    inheritedFrom: "",
    globalTemplateId: "default",
    conversationTemplateId: "",
    defaultPath,
    customPath,
    templates,
  };
}

export function savePromptTemplate(
  {
    id = "",
    name = "",
    description = "",
    content = "",
    setAsGlobal = false,
    conversationId = "",
    setForConversation = false,
    language = "",
    seamlessMode = false,
  } = {},
  { userDir = getUserPromptsDir(), language: optLang = "", seamlessMode: optSeamless = false } = {}
) {
  const effectiveSeamless = Boolean(seamlessMode || optSeamless);
  const lang = getRuntimeLanguage(language || optLang);
  const txt = promptLocaleText(lang);
  if (typeof content !== "string" || !content.trim()) {
    throw new Error(txt.emptyContentErr);
  }

  const regPath = getRegistryPath(userDir);
  const legacyCustomPath = getCustomPromptPath();
  const requestedId = sanitizeTemplateId(id);
  const cleanName = String(name || "").trim();
  const convKey = String(conversationId || "").trim().toLowerCase();

  let savedId = "";
  updateJsonLocked(
    regPath,
    (raw) => {
      const reg = hydrateRegistry(raw, {
        regPath,
        userDir,
        legacyCustomPath,
        migrateLegacy: true,
        txt,
      });

      let targetId = requestedId;
      if (!targetId || BUILTIN_IDS.has(targetId)) {
        const base = sanitizeTemplateId(cleanName) || "custom";
        let candidate = BUILTIN_IDS.has(base) ? `${base}-custom` : base;
        if (!candidate) candidate = "custom";
        let suffix = 2;
        while (BUILTIN_IDS.has(candidate) || reg.customTemplates[candidate]) {
          candidate = `${base}-${suffix++}`;
        }
        targetId = candidate;
      }

      const destPath = getCustomFilePath(targetId, userDir);
      writeTextAtomic(destPath, content.trim() + "\n");

      const prevMeta = reg.customTemplates[targetId] || {};
      reg.customTemplates[targetId] = {
        id: targetId,
        name: cleanName || prevMeta.name || targetId,
        description:
          typeof description === "string" && description.trim()
            ? description.trim()
            : prevMeta.description || txt.customDesc,
        updatedAt: new Date().toISOString(),
      };

      if (setAsGlobal) {
        reg.globalTemplateId = targetId;
      }
      if (setForConversation && UUID_RE.test(convKey)) {
        reg.conversationTemplates[convKey] = targetId;
      }

      savedId = targetId;
      return normalizeRegistry(reg);
    },
    {}
  );

  return {
    savedId,
    ...getActivePromptInfo({
      conversationId,
      userDir,
      language: lang,
      seamlessMode: effectiveSeamless,
    }),
  };
}

export function selectPromptTemplate(
  {
    scope = "global",
    templateId = "",
    conversationId = "",
    language = "",
    seamlessMode = false,
  } = {},
  { userDir = getUserPromptsDir(), language: optLang = "", seamlessMode: optSeamless = false } = {}
) {
  const lang = getRuntimeLanguage(language || optLang);
  const effectiveSeamless = Boolean(seamlessMode || optSeamless);
  const txt = promptLocaleText(lang);
  const regPath = getRegistryPath(userDir);
  const legacyCustomPath = getCustomPromptPath();
  const cleanId = String(templateId || "").trim();

  if (scope === "conversation") {
    const convKey = String(conversationId || "").trim().toLowerCase();
    if (!UUID_RE.test(convKey)) {
      throw new Error(txt.needConvIdErr);
    }
    updateJsonLocked(
      regPath,
      (raw) => {
        const reg = hydrateRegistry(raw, {
          regPath,
          userDir,
          legacyCustomPath,
          migrateLegacy: true,
          txt,
        });
        if (!cleanId) {
          const ancestorInherited = findInheritedTemplateId(convKey, reg, {
            ignoreSelf: true,
          });
          if (ancestorInherited.templateId) {
            reg.conversationTemplates[convKey] = GLOBAL_OVERRIDE_SENTINEL;
          } else {
            delete reg.conversationTemplates[convKey];
          }
        } else {
          const templates = buildTemplateList(reg, { userDir, language: lang });
          const matched = findMatchingTemplate(cleanId, templates, lang);
          if (!matched) {
            throw new Error(txt.notFoundErr(cleanId));
          }
          reg.conversationTemplates[convKey] = matched.id;
        }
        return normalizeRegistry(reg);
      },
      {}
    );
    return getActivePromptInfo({
      conversationId,
      userDir,
      language: lang,
      seamlessMode: effectiveSeamless,
    });
  }

  updateJsonLocked(
    regPath,
    (raw) => {
      const reg = hydrateRegistry(raw, {
        regPath,
        userDir,
        legacyCustomPath,
        migrateLegacy: true,
        txt,
      });
      const templates = buildTemplateList(reg, { userDir, language: lang });
      const matched = findMatchingTemplate(cleanId || "default", templates, lang);
      if (!matched) {
        throw new Error(txt.notFoundErr(cleanId));
      }
      reg.globalTemplateId = matched.id;
      return normalizeRegistry(reg);
    },
    {}
  );
  return getActivePromptInfo({
    conversationId,
    userDir,
    language: lang,
    seamlessMode: effectiveSeamless,
  });
}

export function bindConversationTemplate(
  conversationId,
  templateId,
  { userDir = getUserPromptsDir(), language = "" } = {}
) {
  const convKey = String(conversationId || "").trim().toLowerCase();
  const cleanId = String(templateId || "").trim();
  if (!UUID_RE.test(convKey) || !cleanId) return null;

  const lang = getRuntimeLanguage(language);
  const txt = promptLocaleText(lang);
  const regPath = getRegistryPath(userDir);
  const legacyCustomPath = getCustomPromptPath();

  updateJsonLocked(
    regPath,
    (raw) => {
      const reg = hydrateRegistry(raw, {
        regPath,
        userDir,
        legacyCustomPath,
        migrateLegacy: true,
        txt,
      });
      reg.conversationTemplates[convKey] = cleanId;
      return normalizeRegistry(reg);
    },
    {}
  );
  return cleanId;
}

export function deletePromptTemplate(
  templateId,
  { conversationId = "", userDir = getUserPromptsDir(), language = "", seamlessMode = false } = {}
) {
  const lang = getRuntimeLanguage(language);
  const txt = promptLocaleText(lang);
  const cleanId = sanitizeTemplateId(templateId);
  if (!cleanId || BUILTIN_IDS.has(cleanId)) {
    throw new Error(txt.builtinProtectedErr);
  }

  const regPath = getRegistryPath(userDir);
  const legacyCustomPath = getCustomPromptPath();

  updateJsonLocked(
    regPath,
    (raw) => {
      const reg = hydrateRegistry(raw, {
        regPath,
        userDir,
        legacyCustomPath,
        migrateLegacy: true,
        txt,
      });
      if (!reg.customTemplates[cleanId]) {
        throw new Error(txt.customNotFoundErr(templateId));
      }

      delete reg.customTemplates[cleanId];
      const filePath = getCustomFilePath(cleanId, userDir);
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // Ignore file delete errors
      }

      if (reg.globalTemplateId === cleanId) {
        reg.globalTemplateId = "default";
      }
      for (const [convKey, boundId] of Object.entries(reg.conversationTemplates)) {
        if (boundId === cleanId) {
          delete reg.conversationTemplates[convKey];
        }
      }

      return normalizeRegistry(reg);
    },
    {}
  );

  return getActivePromptInfo({
    conversationId,
    userDir,
    language: lang,
    seamlessMode: Boolean(seamlessMode),
  });
}

/**
 * Legacy helper preserved for compatibility: saves a single custom template and activates it globally.
 */
export function saveCustomPrompt(content, opts = {}) {
  const lang = getRuntimeLanguage(opts?.language);
  const txt = promptLocaleText(lang);
  const res = savePromptTemplate(
    {
      id: "custom",
      name: txt.legacySaveName,
      description: txt.legacySaveDesc,
      content,
      setAsGlobal: true,
      language: lang,
    },
    opts
  );
  return res;
}

/**
 * Legacy helper preserved for compatibility: switches global active template back to built-in default.
 */
export function resetCustomPrompt({
  userDir = getUserPromptsDir(),
  legacyCustomPath = getCustomPromptPath(),
  conversationId = "",
  language = "",
  seamlessMode = false,
} = {}) {
  const lang = getRuntimeLanguage(language);
  const txt = promptLocaleText(lang);
  try {
    if (fs.existsSync(legacyCustomPath)) {
      fs.unlinkSync(legacyCustomPath);
    }
  } catch {
    // Ignore missing/unlink errors
  }

  const regPath = getRegistryPath(userDir);
  updateJsonLocked(
    regPath,
    (raw) => {
      const reg = hydrateRegistry(raw, {
        regPath,
        userDir,
        legacyCustomPath,
        migrateLegacy: false,
        txt,
      });
      reg.globalTemplateId = "default";
      if (reg.customTemplates.custom) {
        delete reg.customTemplates.custom;
        const customFile = getCustomFilePath("custom", userDir);
        try {
          if (fs.existsSync(customFile)) fs.unlinkSync(customFile);
        } catch {
          // Ignore
        }
      }
      return normalizeRegistry(reg);
    },
    {}
  );

  return getActivePromptInfo({
    conversationId,
    userDir,
    legacyCustomPath,
    language: lang,
    seamlessMode: Boolean(seamlessMode),
  });
}
