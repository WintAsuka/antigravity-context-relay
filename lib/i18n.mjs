import fs from "node:fs";
import path from "node:path";
import { normalizeLanguage, readConfig } from "./config.mjs";
import { writeTextAtomic } from "./file-lock.mjs";
import { getLocaleDir } from "./paths.mjs";

export { normalizeLanguage };

export function getRuntimeLanguage(explicitLang = "") {
  const trimmed = String(explicitLang || "").trim();
  if (trimmed) {
    return normalizeLanguage(trimmed);
  }
  return normalizeLanguage(readConfig().language);
}

const PRESET_DEFS = [
  {
    id: "default",
    file: "default",
    aliases: ["default", "general", "universal", "通用", "默认", "通用全能版"],
    en: {
      name: "General Purpose (Default)",
      description:
        "Balanced coverage of root goal, hard constraints, verbatim last user input, plan checklist, file/line map, decisions, and references.",
    },
    zh: {
      name: "通用全能版（默认）",
      description:
        "平衡覆盖初代根目标、用户约束、最后输入完整转载、规划大纲、代码落点、决策与参考链接。",
    },
  },
  {
    id: "coding-strict",
    file: "coding-strict",
    aliases: [
      "coding-strict",
      "coding",
      "engineering",
      "debug",
      "研发",
      "工程",
      "代码",
      "工程研发严密版",
    ],
    en: {
      name: "Engineering & Debugging",
      description:
        "Emphasizes repo baseline, exact file/line symbols, API contracts, verification outputs, and dead ends.",
    },
    zh: {
      name: "工程研发严密版",
      description:
        "强化仓库状态、精确符号行号、接口契约、验证命令输出与已排除方案（Dead Ends）。",
    },
  },
  {
    id: "research-writing",
    file: "research-writing",
    aliases: [
      "research-writing",
      "research",
      "writing",
      "paper",
      "调研",
      "写作",
      "论文",
      "调研与文档写作版",
    ],
    en: {
      name: "Research & Writing",
      description:
        "Emphasizes core research questions, section outline progress, verified source URLs, evidence gaps, and style rules.",
    },
    zh: {
      name: "调研与文档写作版",
      description:
        "强化研究问题、章节大纲进度、已核实参考文献/URL 出处、论据缺口与文风约束。",
    },
  },
  {
    id: "creative-rp",
    file: "creative-rp",
    aliases: [
      "creative-rp",
      "creative",
      "story",
      "rp",
      "roleplay",
      "创意",
      "剧情",
      "创意写作",
      "小说",
      "故事",
      "角色扮演",
      "创意写作与剧情版",
    ],
    en: {
      name: "Creative Writing & Roleplay",
      description:
        "Strips engineering noise; preserves voice, character state, foreshadowing/tokens, world rules, and scene pause point.",
    },
    zh: {
      name: "创意写作与剧情版",
      description:
        "去除工程噪音，强化人设语气、关键信物伏笔、世界观红线与最新剧情停顿现场。",
    },
  },
  {
    id: "codex-seamless",
    file: "codex-seamless",
    aliases: [
      "codex-seamless",
      "codex",
      "seamless",
      "fast",
      "compact",
      "无感",
      "极速",
      "无感续跑",
      "极速无感续跑版",
    ],
    en: {
      name: "Codex Seamless (Fast Invisible)",
      description:
        "Ultra-concise Codex-style handoff brief for fast invisible continuation without recapping or re-read thrashing.",
    },
    zh: {
      name: "极速无感续跑版（Codex 风格）",
      description:
        "类 Codex 极简高密度工作记忆，极速交接且新会话假装从未中断直接续跑，附防重读风暴锚点。",
    },
  },
];

export function getBuiltinPresets(lang = "en") {
  const code = normalizeLanguage(lang);
  return PRESET_DEFS.map((def) => ({
    id: def.id,
    file: def.file,
    name: def[code].name,
    description: def[code].description,
    aliases: def.aliases,
    allNames: [def.en.name, def.zh.name],
  }));
}

export function getPresetMeta(id, lang = "en") {
  const cleanId = String(id || "").trim();
  const code = normalizeLanguage(lang);
  const def = PRESET_DEFS.find((p) => p.id === cleanId);
  if (!def) return null;
  return {
    id: def.id,
    file: def.file,
    name: def[code].name,
    description: def[code].description,
    aliases: def.aliases,
    allNames: [def.en.name, def.zh.name],
  };
}

const READONLY_ERR_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/**
 * Sync host-read static plugin files (plugin.json, rules/AGENTS.md, skills/handoff/SKILL.md)
 * from locales/<lang>/ into the target plugin root directory.
 */
export function syncStaticLocaleFiles(
  pluginRoot,
  lang = "en",
  { allowGitRepo = false } = {}
) {
  const code = normalizeLanguage(lang);
  if (!allowGitRepo && fs.existsSync(path.join(pluginRoot, ".git"))) {
    return {
      language: code,
      synced: false,
      skipped: true,
      reason: "git-repo",
      files: [],
    };
  }

  const srcLocaleDir = getLocaleDir(code);
  const explicitDir = path.join(pluginRoot, "locales", code);
  const effectiveSrcDir = fs.existsSync(explicitDir) ? explicitDir : srcLocaleDir;

  const mappings = [
    ["plugin.json", path.join(pluginRoot, "plugin.json")],
    ["AGENTS.md", path.join(pluginRoot, "rules", "AGENTS.md")],
    ["SKILL.md", path.join(pluginRoot, "skills", "handoff", "SKILL.md")],
  ];

  const files = [];
  for (const [srcName, destPath] of mappings) {
    const srcPath = path.join(effectiveSrcDir, srcName);
    if (!fs.existsSync(srcPath)) continue;
    const content = fs.readFileSync(srcPath, "utf8");
    try {
      writeTextAtomic(destPath, content);
    } catch (err) {
      if (READONLY_ERR_CODES.has(err?.code)) {
        return {
          language: code,
          synced: false,
          skipped: true,
          reason: "readonly",
          files: [],
        };
      }
      throw err;
    }
    files.push(destPath);
  }
  return {
    language: code,
    synced: files.length > 0,
    files,
  };
}

export function getGuardDenyMessage(targetDesc, lang = "en") {
  if (normalizeLanguage(lang) === "zh") {
    return (
      `[context-relay guard] 禁止直接整文件或大段读取对话日志 (${targetDesc})，以免旧对话原始记录撑爆当前上下文。` +
      `请改用内置 MCP 工具：先调用 \`handoff_search(conversationId, query)\` 检索关键词定位行号，再调用 \`handoff_slice(conversationId, startLine, endLine)\` 按可控范围切片读取。`
    );
  }
  return (
    `[context-relay guard] Direct full-file or oversized reads of conversation logs (${targetDesc}) are blocked to prevent context bloat. ` +
    `Use the built-in MCP tools instead: call \`handoff_search(conversationId, query)\` to locate line numbers, then call \`handoff_slice(conversationId, startLine, endLine)\` for bounded slices.`
  );
}

export function getApiErrorMessages(lang = "en") {
  if (normalizeLanguage(lang) === "zh") {
    return {
      enterQuery: "请输入搜索关键词",
      invalidConversationId: "请选择有效的对话 ID",
      emptyPromptContent: "模板内容不能为空",
      emptyContextReport: "上下文报告为空",
      invalidConfig: "配置参数无效",
      savePromptFailed: "保存模板失败",
      selectPromptFailed: "切换模板失败",
      deletePromptFailed: "删除模板失败",
      resetPromptFailed: "重置模板失败",
      searchFailed: "检索失败",
      timelineFailed: "加载时间线失败",
      sliceFailed: "切片读取失败",
    };
  }
  return {
    enterQuery: "Enter a search query",
    invalidConversationId: "Select a valid conversation ID",
    emptyPromptContent: "Prompt content cannot be empty.",
    emptyContextReport: "Empty context report",
    invalidConfig: "Invalid configuration",
    savePromptFailed: "Failed to save custom prompt.",
    selectPromptFailed: "Failed to select prompt template.",
    deletePromptFailed: "Failed to delete prompt template.",
    resetPromptFailed: "Failed to reset custom prompt.",
    searchFailed: "Search failed",
    timelineFailed: "Timeline failed",
    sliceFailed: "Slice failed",
  };
}

export function getDefaultChainTitle(lang = "en") {
  return normalizeLanguage(lang) === "zh" ? "未命名对话链" : "Untitled Chain";
}
