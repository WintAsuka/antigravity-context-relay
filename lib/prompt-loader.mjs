import fs from "node:fs";
import path from "node:path";
import {
  UUID_RE,
  getCustomPromptPath,
  getDefaultPromptPath,
  getPresetsDir,
  getUserPromptsDir,
} from "./paths.mjs";
import { readChainsRegistry } from "./chains.mjs";

export const BUILTIN_PRESETS = Object.freeze([
  {
    id: "default",
    name: "通用全能版（默认）",
    description:
      "平衡覆盖初代根目标、用户约束、最后输入完整转载、规划大纲、代码落点、决策与参考链接。",
    file: "default",
  },
  {
    id: "coding-strict",
    name: "工程研发严密版",
    description:
      "强化仓库状态、精确符号行号、接口契约、验证命令输出与已排除方案（Dead Ends）。",
    file: "coding-strict",
  },
  {
    id: "research-writing",
    name: "调研与文档写作版",
    description:
      "强化研究问题、章节大纲进度、已核实参考文献/URL 出处、论据缺口与文风约束。",
    file: "research-writing",
  },
  {
    id: "creative-rp",
    name: "创意写作与剧情版",
    description:
      "去除工程噪音，强化人设语气、关键信物伏笔、世界观红线与最新剧情停顿现场。",
    file: "creative-rp",
  },
]);

const BUILTIN_MAP = new Map(BUILTIN_PRESETS.map((p) => [p.id, p]));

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

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    fs.writeFileSync(filePath, content, "utf8");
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

function getBuiltinFilePath(id) {
  if (id === "default") return getDefaultPromptPath();
  return path.join(getPresetsDir(), `${id}.md`);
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
      if (!id || BUILTIN_MAP.has(id) || !v || typeof v !== "object") continue;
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

/**
 * Load user template registry and migrate any legacy `prompts/custom.md` once
 * so existing user customizations remain active without losing new presets.
 */
export function readPromptRegistry({
  userDir = getUserPromptsDir(),
  legacyCustomPath = getCustomPromptPath(),
  migrateLegacy = true,
} = {}) {
  const regPath = getRegistryPath(userDir);
  const existsReg = fs.existsSync(regPath);
  const reg = normalizeRegistry(readJsonSafe(regPath, {}));

  // Discover any user .md files placed directly into userDir
  if (fs.existsSync(userDir)) {
    try {
      for (const entry of fs.readdirSync(userDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const id = sanitizeTemplateId(entry.name.slice(0, -3));
        if (id && !BUILTIN_MAP.has(id) && !reg.customTemplates[id]) {
          reg.customTemplates[id] = {
            id,
            name: id,
            description: "用户自定义模板",
            updatedAt: null,
          };
        }
      }
    } catch {
      // Ignore scan errors
    }
  }

  if (migrateLegacy && !existsReg) {
    const legacyContent = readTextIfNonEmpty(legacyCustomPath);
    if (legacyContent !== null) {
      const legacyId = "custom-legacy";
      const destPath = getCustomFilePath(legacyId, userDir);
      if (!fs.existsSync(destPath)) {
        writeAtomic(destPath, legacyContent.trim() + "\n");
      }
      reg.customTemplates[legacyId] = {
        id: legacyId,
        name: "自定义模板 (原 custom.md)",
        description: "从旧版 prompts/custom.md 自动迁移保留的模板",
        updatedAt: new Date().toISOString(),
      };
      reg.globalTemplateId = legacyId;
      writeAtomic(regPath, JSON.stringify(reg, null, 2) + "\n");
    }
  }

  return reg;
}

function writePromptRegistry(reg, userDir = getUserPromptsDir()) {
  const normalized = normalizeRegistry(reg);
  writeAtomic(getRegistryPath(userDir), JSON.stringify(normalized, null, 2) + "\n");
  return normalized;
}

function readTemplateById(id, { userDir = getUserPromptsDir(), reg } = {}) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;

  if (BUILTIN_MAP.has(cleanId)) {
    const meta = BUILTIN_MAP.get(cleanId);
    const filePath = getBuiltinFilePath(cleanId);
    const content = readTextIfNonEmpty(filePath) || readTextIfNonEmpty(getDefaultPromptPath()) || "";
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

  const registry = reg || readPromptRegistry({ userDir });
  const customMeta = registry.customTemplates[cleanId];
  const filePath = getCustomFilePath(cleanId, userDir);
  const content = readTextIfNonEmpty(filePath);
  if (content !== null) {
    return {
      id: cleanId,
      name: customMeta?.name || cleanId,
      description: customMeta?.description || "用户自定义模板",
      builtin: false,
      isCustom: true,
      path: filePath,
      content,
      updatedAt: customMeta?.updatedAt || null,
    };
  }

  return null;
}

export function listPromptTemplates({ userDir = getUserPromptsDir() } = {}) {
  const reg = readPromptRegistry({ userDir });
  const templates = [];

  for (const preset of BUILTIN_PRESETS) {
    const loaded = readTemplateById(preset.id, { userDir, reg });
    if (loaded) templates.push(loaded);
  }

  for (const id of Object.keys(reg.customTemplates)) {
    const loaded = readTemplateById(id, { userDir, reg });
    if (loaded) templates.push(loaded);
  }

  return { reg, templates };
}

/**
 * Find a template by exact ID, exact name, or partial case-insensitive match.
 */
export function matchPromptTemplate(query, { userDir = getUserPromptsDir() } = {}) {
  const q = String(query || "").trim();
  if (!q) return null;
  const { templates } = listPromptTemplates({ userDir });
  const qLower = q.toLowerCase();

  return (
    templates.find((t) => t.id.toLowerCase() === qLower) ||
    templates.find((t) => t.name.toLowerCase() === qLower) ||
    templates.find((t) => t.id.toLowerCase().includes(qLower)) ||
    templates.find((t) => t.name.toLowerCase().includes(qLower)) ||
    null
  );
}

function findInheritedTemplateId(conversationId, reg) {
  const convClean = String(conversationId || "").trim().toLowerCase();
  if (!UUID_RE.test(convClean)) return { templateId: "", scope: "global", inheritedFrom: "" };

  if (reg.conversationTemplates[convClean]) {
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
 * 3) Legacy custom.md (when no registry exists) or globalTemplateId
 * 4) Built-in default template
 */
export function getActivePromptInfo({
  conversationId = "",
  templateQuery = "",
  userDir = getUserPromptsDir(),
  legacyCustomPath = getCustomPromptPath(),
} = {}) {
  const defaultPath = getDefaultPromptPath();
  const customPath = legacyCustomPath;
  const { reg, templates } = listPromptTemplates({ userDir });

  // 1) Explicit template override
  if (templateQuery) {
    const matched = matchPromptTemplate(templateQuery, { userDir });
    if (matched) {
      return {
        ...matched,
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
    const tpl = readTemplateById(inherited.templateId, { userDir, reg });
    if (tpl) {
      return {
        ...tpl,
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

  // 3) Global default template
  const globalTpl = readTemplateById(reg.globalTemplateId, { userDir, reg });
  if (globalTpl) {
    return {
      ...globalTpl,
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
  const fallbackTpl = readTemplateById("default", { userDir, reg }) || {
    id: "default",
    name: "通用全能版（默认）",
    description: "",
    builtin: true,
    isCustom: false,
    path: defaultPath,
    content: readTextIfNonEmpty(defaultPath) || "",
  };

  return {
    ...fallbackTpl,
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
  } = {},
  { userDir = getUserPromptsDir() } = {}
) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("模板内容不能为空");
  }

  const reg = readPromptRegistry({ userDir });
  const requestedId = sanitizeTemplateId(id);
  const cleanName = String(name || "").trim();

  let targetId = requestedId;
  if (!targetId || BUILTIN_MAP.has(targetId)) {
    const base = sanitizeTemplateId(cleanName) || "custom";
    let candidate = BUILTIN_MAP.has(base) ? `${base}-custom` : base;
    if (!candidate) candidate = "custom";
    let suffix = 2;
    while (BUILTIN_MAP.has(candidate) || reg.customTemplates[candidate]) {
      candidate = `${base}-${suffix++}`;
    }
    targetId = candidate;
  }

  const destPath = getCustomFilePath(targetId, userDir);
  writeAtomic(destPath, content.trim() + "\n");

  const prevMeta = reg.customTemplates[targetId] || {};
  reg.customTemplates[targetId] = {
    id: targetId,
    name: cleanName || prevMeta.name || targetId,
    description:
      typeof description === "string" && description.trim()
        ? description.trim()
        : prevMeta.description || "用户自定义模板",
    updatedAt: new Date().toISOString(),
  };

  if (setAsGlobal) {
    reg.globalTemplateId = targetId;
  }
  const convKey = String(conversationId || "").trim().toLowerCase();
  if (setForConversation && UUID_RE.test(convKey)) {
    reg.conversationTemplates[convKey] = targetId;
  }

  writePromptRegistry(reg, userDir);
  return {
    savedId: targetId,
    ...getActivePromptInfo({ conversationId, userDir }),
  };
}

export function selectPromptTemplate(
  { scope = "global", templateId = "", conversationId = "" } = {},
  { userDir = getUserPromptsDir() } = {}
) {
  const reg = readPromptRegistry({ userDir });
  const cleanId = String(templateId || "").trim();

  if (scope === "conversation") {
    const convKey = String(conversationId || "").trim().toLowerCase();
    if (!UUID_RE.test(convKey)) {
      throw new Error("需要有效的 conversationId 才能为当前对话绑定模板");
    }
    if (!cleanId) {
      delete reg.conversationTemplates[convKey];
    } else {
      const matched = matchPromptTemplate(cleanId, { userDir });
      if (!matched) {
        throw new Error(`未找到模板: ${cleanId}`);
      }
      reg.conversationTemplates[convKey] = matched.id;
    }
    writePromptRegistry(reg, userDir);
    return getActivePromptInfo({ conversationId, userDir });
  }

  const matched = matchPromptTemplate(cleanId || "default", { userDir });
  if (!matched) {
    throw new Error(`未找到模板: ${cleanId}`);
  }
  reg.globalTemplateId = matched.id;
  writePromptRegistry(reg, userDir);
  return getActivePromptInfo({ conversationId, userDir });
}

export function bindConversationTemplate(
  conversationId,
  templateId,
  { userDir = getUserPromptsDir() } = {}
) {
  const convKey = String(conversationId || "").trim().toLowerCase();
  const cleanId = String(templateId || "").trim();
  if (!UUID_RE.test(convKey) || !cleanId) return null;
  const reg = readPromptRegistry({ userDir });
  reg.conversationTemplates[convKey] = cleanId;
  writePromptRegistry(reg, userDir);
  return cleanId;
}

export function deletePromptTemplate(
  templateId,
  { conversationId = "", userDir = getUserPromptsDir() } = {}
) {
  const cleanId = sanitizeTemplateId(templateId);
  if (!cleanId || BUILTIN_MAP.has(cleanId)) {
    throw new Error("内置预设模板受保护，不能删除");
  }

  const reg = readPromptRegistry({ userDir });
  if (!reg.customTemplates[cleanId]) {
    throw new Error(`未找到自定义模板: ${templateId}`);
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

  writePromptRegistry(reg, userDir);
  return getActivePromptInfo({ conversationId, userDir });
}

/**
 * Legacy helper preserved for compatibility: saves a single custom template and activates it globally.
 */
export function saveCustomPrompt(content, opts = {}) {
  const res = savePromptTemplate(
    {
      id: "custom",
      name: "自定义模板",
      description: "通过编辑保存的自定义模板",
      content,
      setAsGlobal: true,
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
} = {}) {
  try {
    if (fs.existsSync(legacyCustomPath)) {
      fs.unlinkSync(legacyCustomPath);
    }
  } catch {
    // Ignore missing/unlink errors
  }
  const reg = readPromptRegistry({ userDir, legacyCustomPath, migrateLegacy: false });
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
  writePromptRegistry(reg, userDir);
  return getActivePromptInfo({ conversationId, userDir, legacyCustomPath });
}
