// Route handlers, security validation, and HTML renderer for the Context Relay sidecar.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findExistingModelCatalogPath,
  findTranscriptPaths,
  getAppDirs,
  getChainsPath,
  getConfigPath,
  getDataDir,
  getGeminiDir,
  getLegacyConfigPath,
  getLegacyStatePath,
  getModelCatalogPath,
  getStatePath,
} from '../../lib/paths.mjs';
import { readConfig, writeConfig, resolveThreshold, normalizeLanguage } from '../../lib/config.mjs';
import { getApiErrorMessages, syncStaticLocaleFiles } from '../../lib/i18n.mjs';
import {
  getActivePromptInfo,
  savePromptTemplate,
  selectPromptTemplate,
  deletePromptTemplate,
  saveCustomPrompt,
  resetCustomPrompt,
} from '../../lib/prompt-loader.mjs';
import { generateContextReport } from '../../lib/context-report.mjs';
import { getChainForConversation, listAllChains } from '../../lib/chains.mjs';
import {
  searchTranscript,
  sliceTranscript,
  searchHandoffChain,
  timelineHandoff,
} from '../../mcp/history-server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');
const DEFAULT_UI_DIR = join(HERE, 'ui');
const DEFAULT_LOCALES_DIR = join(HERE, 'locales');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const ALLOWED_HTTP_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const ALLOWED_EMBED_ORIGIN_RE = /^(?:vscode-webview|app):\/\//i;
const UI_SCRIPT_ORDER = ['state.js', 'settings.js', 'prompt.js', 'history.js', 'monitor.js'];

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(headers, lower)) {
    return String(headers[lower] || '');
  }
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) {
      return String(v || '');
    }
  }
  return '';
}

function extractHostname(rawHost) {
  const trimmed = String(rawHost || '').trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    if (endIdx === -1) return '';
    const inner = trimmed.slice(1, endIdx);
    const rest = trimmed.slice(endIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return '';
    return inner;
  }
  const colonCount = (trimmed.match(/:/g) || []).length;
  if (colonCount > 1) {
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return '';
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

export function validateLocalRequest(req, { requireJson = false } = {}) {
  if (!req || !req.headers) {
    return { ok: true };
  }

  const host = readHeader(req.headers, 'host').trim();
  if (host) {
    const hostname = extractHostname(host);
    if (!ALLOWED_HOSTS.has(hostname)) {
      return { ok: false, status: 403, error: 'Forbidden host' };
    }
  }

  const origin = readHeader(req.headers, 'origin').trim();
  if (origin && origin.toLowerCase() !== 'null') {
    if (!ALLOWED_HTTP_ORIGIN_RE.test(origin) && !ALLOWED_EMBED_ORIGIN_RE.test(origin)) {
      return { ok: false, status: 403, error: 'Forbidden origin' };
    }
  }

  const contentType = readHeader(req.headers, 'content-type').trim();
  if (requireJson && contentType && !contentType.toLowerCase().includes('application/json')) {
    return { ok: false, status: 415, error: 'Expected application/json' };
  }

  return { ok: true };
}

export function renderSidecarHtml({ language = 'en', dict = {}, uiDir = DEFAULT_UI_DIR } = {}) {
  const lang = normalizeLanguage(language);
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en';
  const payload = JSON.stringify({ language: lang, dict }).replace(/</g, '\\u003c');
  const template = readFileSync(join(uiDir, 'template.html'), 'utf8');
  const styles = readFileSync(join(uiDir, 'styles.css'), 'utf8').replace(/<\/style/gi, '<\\/style');
  const scripts = UI_SCRIPT_ORDER
    .map((file) => readFileSync(join(uiDir, file), 'utf8'))
    .join('\n')
    .replace(/<\/script/gi, '<\\/script');

  return template
    .replace(/<html\s+lang="[^"]*"/i, `<html lang="${htmlLang}"`)
    .replace('/*__AUTO_HANDOFF_STYLES__*/', () => styles)
    .replace('/*__AUTO_HANDOFF_I18N_BOOTSTRAP__*/', () => `window.__AUTO_HANDOFF_I18N__ = ${payload};`)
    .replace('/*__AUTO_HANDOFF_SCRIPTS__*/', () => scripts);
}

function workspacePath(uri) {
  if (!uri) return '';
  const trimmed = String(uri).trim();
  if (!trimmed.startsWith('file:')) return trimmed;
  let p = decodeURIComponent(trimmed.replace(/^file:\/\/(?:localhost)?/i, ''));
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p;
}

function fileStamp(filePath) {
  if (!filePath) return '-';
  try {
    const s = statSync(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

function findDbPath(conversationId, transcript) {
  const geminiDir = getGeminiDir();
  const candidates = [];
  if (transcript?.brainDir) {
    candidates.push(join(dirname(dirname(transcript.brainDir)), 'conversations', `${conversationId}.db`));
  }
  if (transcript?.appDir) {
    const appDir = String(transcript.appDir);
    if (appDir.includes('/') || appDir.includes('\\')) {
      candidates.push(join(appDir, 'conversations', `${conversationId}.db`));
    } else {
      candidates.push(join(geminiDir, appDir, 'conversations', `${conversationId}.db`));
    }
  }
  for (const appDir of getAppDirs()) {
    candidates.push(join(geminiDir, appDir, 'conversations', `${conversationId}.db`));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates[0] || '';
}

function readJsonObjSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readStateEntry(conversationId, statePath, legacyStatePath) {
  const state = readJsonObjSafe(statePath);
  if (state && Object.prototype.hasOwnProperty.call(state, conversationId)) {
    return state[conversationId] ?? null;
  }
  if (legacyStatePath && legacyStatePath !== statePath) {
    const legacy = readJsonObjSafe(legacyStatePath);
    if (legacy && Object.prototype.hasOwnProperty.call(legacy, conversationId)) {
      return legacy[conversationId] ?? null;
    }
  }
  return null;
}

function jsonResponse(payload, status = 200) {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
}

function htmlResponse(html, status = 200) {
  return {
    status,
    contentType: 'text/html; charset=utf-8',
    body: html,
  };
}

function loadUiLocale(lang = 'en', localesDir = DEFAULT_LOCALES_DIR) {
  const code = normalizeLanguage(lang);
  const candidate = join(localesDir, `${code}.json`);
  const fallback = join(localesDir, 'en.json');
  for (const filePath of [candidate, fallback]) {
    try {
      if (existsSync(filePath)) {
        return JSON.parse(readFileSync(filePath, 'utf8'));
      }
    } catch {
      // Try next fallback
    }
  }
  return {};
}

function resolvePageReq(dataOrReq, maybeReq) {
  if (maybeReq !== undefined) return maybeReq;
  if (
    dataOrReq &&
    typeof dataOrReq === 'object' &&
    ('headers' in dataOrReq || 'method' in dataOrReq || 'url' in dataOrReq)
  ) {
    return dataOrReq;
  }
  return undefined;
}

export function createSidecarHandlers({
  refreshCatalog = async () => {},
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  uiDir = DEFAULT_UI_DIR,
  localesDir = DEFAULT_LOCALES_DIR,
} = {}) {
  const cache = new Map(); // conversationId -> { key, report }

  async function buildReport(conversationId, workspaceUri) {
    const convId = String(conversationId || '').trim();
    if (!UUID_RE.test(convId)) {
      return { error: 'no-conversation' };
    }

    await refreshCatalog();

    const workspace = workspacePath(workspaceUri);
    const transcript = findTranscriptPaths(convId);
    const config = await readConfig();
    const dataDir = getDataDir();
    const configPath = getConfigPath();
    const legacyConfigPath = getLegacyConfigPath();
    const statePath = getStatePath();
    const legacyStatePath = getLegacyStatePath();
    const chainsPath = getChainsPath();
    const catalogPath = getModelCatalogPath();
    const existingCatalogPath = findExistingModelCatalogPath();
    const dbPath = findDbPath(convId, transcript);
    const hasDbFile = Boolean(dbPath && existsSync(dbPath));

    const key = [
      fileStamp(dbPath),
      fileStamp(dbPath ? `${dbPath}-wal` : ''),
      workspace,
      fileStamp(catalogPath),
      fileStamp(existingCatalogPath),
      fileStamp(configPath),
      fileStamp(legacyConfigPath),
      fileStamp(join(dataDir, 'config.json')),
      fileStamp(statePath),
      fileStamp(legacyStatePath),
      fileStamp(chainsPath),
      JSON.stringify(config),
    ].join('|');

    if (hasDbFile) {
      const cached = cache.get(convId);
      if (cached && cached.key === key) return cached.report;
    }

    const effectiveCatalog = existsSync(catalogPath)
      ? catalogPath
      : existingCatalogPath || undefined;
    const baseReport = await generateContextReport({
      conversationId: convId,
      workspace,
      modelCatalogPath: effectiveCatalog,
    });

    if (!baseReport || baseReport.error) {
      const msgs = getApiErrorMessages(config.language);
      return baseReport || { error: 'failed', message: msgs.emptyContextReport };
    }

    const threshold = resolveThreshold(baseReport, config);
    const stateEntry = readStateEntry(convId, statePath, legacyStatePath);
    const chain = getChainForConversation(convId, baseReport.app_dir || '');
    const result = {
      ...baseReport,
      threshold,
      config,
      stateEntry,
      chain,
      transcript,
      updatedAt: new Date().toISOString(),
    };

    if (hasDbFile) {
      cache.set(convId, { key, report: result });
    }
    return result;
  }

  return {
    async home(dataOrReq, maybeReq) {
      const req = resolvePageReq(dataOrReq, maybeReq);
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const lang = normalizeLanguage(cfg.language);
      const dict = loadUiLocale(lang, localesDir);
      return htmlResponse(renderSidecarHtml({ language: lang, dict, uiDir }));
    },

    async i18n(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const lang = normalizeLanguage(data?.lang || cfg.language);
      return jsonResponse({
        language: lang,
        dict: loadUiLocale(lang, localesDir),
      });
    },

    async report(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      try {
        return jsonResponse(await buildReport(data?.conversationId, data?.workspace));
      } catch (err) {
        return jsonResponse({ error: 'failed', message: err.message });
      }
    },

    async getConfig(_data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      return jsonResponse(await readConfig());
    },

    async postConfig(data, req) {
      const check = validateLocalRequest(req, { requireJson: true });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      try {
        const patch = data && typeof data === 'object' ? data : {};
        const updated = await writeConfig(patch);
        if (cfg.language !== updated.language) {
          try {
            syncStaticLocaleFiles(pluginRoot, updated.language, { allowGitRepo: false });
          } catch {
            // Non-fatal static sync
          }
        }
        cache.clear();
        return jsonResponse(updated);
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.invalidConfig }, 400);
      }
    },

    async getPrompt(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const conversationId = String(data?.conversationId || '').trim();
      return jsonResponse(await getActivePromptInfo({
        conversationId,
        language: cfg.language,
        seamlessMode: Boolean(cfg.seamlessMode),
      }));
    },

    async postPrompt(data, req) {
      const check = validateLocalRequest(req, { requireJson: true });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      const content = typeof data?.content === 'string' ? data.content : '';
      if (!content.trim()) {
        return jsonResponse({ error: msgs.emptyPromptContent }, 400);
      }
      try {
        if (
          data?.id !== undefined ||
          data?.name !== undefined ||
          data?.description !== undefined ||
          data?.setAsGlobal !== undefined ||
          data?.setForConversation !== undefined
        ) {
          return jsonResponse(await savePromptTemplate({
            id: data?.id || '',
            name: data?.name || '',
            description: data?.description || '',
            content,
            setAsGlobal: Boolean(data?.setAsGlobal),
            conversationId: String(data?.conversationId || '').trim(),
            setForConversation: Boolean(data?.setForConversation),
            language: cfg.language,
            seamlessMode: Boolean(cfg.seamlessMode),
          }));
        }
        return jsonResponse(await saveCustomPrompt(content, {
          language: cfg.language,
          seamlessMode: Boolean(cfg.seamlessMode),
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.savePromptFailed }, 400);
      }
    },

    async selectPrompt(data, req) {
      const check = validateLocalRequest(req, { requireJson: true });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      try {
        return jsonResponse(await selectPromptTemplate({
          scope: data?.scope === 'conversation' ? 'conversation' : 'global',
          templateId: String(data?.templateId || '').trim(),
          conversationId: String(data?.conversationId || '').trim(),
          language: cfg.language,
          seamlessMode: Boolean(cfg.seamlessMode),
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.selectPromptFailed }, 400);
      }
    },

    async deletePrompt(data, req) {
      const check = validateLocalRequest(req, { requireJson: true });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      try {
        return jsonResponse(await deletePromptTemplate(String(data?.id || '').trim(), {
          conversationId: String(data?.conversationId || '').trim(),
          language: cfg.language,
          seamlessMode: Boolean(cfg.seamlessMode),
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.deletePromptFailed }, 400);
      }
    },

    async resetPrompt(data, req) {
      const check = validateLocalRequest(req, { requireJson: true });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      try {
        return jsonResponse(await resetCustomPrompt({
          conversationId: String(data?.conversationId || '').trim(),
          language: cfg.language,
          seamlessMode: Boolean(cfg.seamlessMode),
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.resetPromptFailed }, 400);
      }
    },

    async chains(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const convId = String(data?.conversationId || '').trim();
      const currentChain = UUID_RE.test(convId) ? getChainForConversation(convId) : null;
      const allChains = listAllChains({ language: cfg.language });
      return jsonResponse({ currentChain, allChains });
    },

    async historySearch(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      const query = String(data?.query || '').trim();
      if (!query) {
        return jsonResponse({ error: msgs.enterQuery }, 400);
      }
      const scope = String(data?.scope || 'single').trim();
      const convId = String(data?.conversationId || '').trim();
      const includeFull = data?.includeFull === '1' || data?.includeFull === 'true' || data?.includeFull === true;
      const searchScope = String(data?.searchScope || 'all').trim();
      const types = String(data?.types || '').trim();
      const order = String(data?.order || 'relevance').trim();
      try {
        if (scope === 'chain') {
          return jsonResponse(await searchHandoffChain({
            conversationId: UUID_RE.test(convId) ? convId : '',
            query,
            includeFull,
            scope: searchScope,
            types,
            order,
            maxResults: 20,
            language: cfg.language,
          }));
        }
        if (scope === 'all') {
          return jsonResponse(await searchHandoffChain({
            conversationId: '*',
            query,
            includeFull,
            scope: searchScope,
            types,
            order,
            maxResults: 20,
            language: cfg.language,
          }));
        }
        if (!UUID_RE.test(convId)) {
          return jsonResponse({ error: msgs.invalidConversationId }, 400);
        }
        return jsonResponse(await searchTranscript({
          conversationId: convId,
          query,
          includeFull,
          scope: searchScope,
          types,
          order,
          limit: 15,
          language: cfg.language,
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.searchFailed }, 400);
      }
    },

    async historyTimeline(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      const convId = String(data?.conversationId || '').trim();
      if (convId && !UUID_RE.test(convId)) {
        return jsonResponse({ error: msgs.invalidConversationId }, 400);
      }
      try {
        return jsonResponse(await timelineHandoff({
          conversationId: convId,
          scope: String(data?.scope || 'chain').trim(),
          mode: String(data?.mode || '').trim(),
          reverse: data?.reverse === '1' || data?.reverse === 'true' || data?.reverse === true,
          offset: Number(data?.offset) || 0,
          limit: Number(data?.limit) || 40,
          maxChars: Number(data?.maxChars) || 9000,
          language: cfg.language,
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.timelineFailed }, 400);
      }
    },

    async historySlice(data, req) {
      const check = validateLocalRequest(req, { requireJson: false });
      if (!check.ok) return jsonResponse({ error: check.error }, check.status);
      const cfg = await readConfig();
      const msgs = getApiErrorMessages(cfg.language);
      const convId = String(data?.conversationId || '').trim();
      if (!UUID_RE.test(convId)) {
        return jsonResponse({ error: msgs.invalidConversationId }, 400);
      }
      const rawTools = data?.includeTools;
      const includeTools =
        rawTools === 'none' || rawTools === 'summary' || rawTools === 'full'
          ? rawTools
          : rawTools === '1' || rawTools === 'true' || rawTools === true
            ? 'full'
            : rawTools === '0' || rawTools === 'false' || rawTools === false
              ? 'none'
              : 'summary';
      try {
        return jsonResponse(await sliceTranscript({
          conversationId: convId,
          startLine: Number(data?.startLine) || 1,
          endLine: data?.endLine ? Number(data.endLine) : undefined,
          maxChars: Number(data?.maxChars) || 4500,
          maxItemChars: Number(data?.maxItemChars) || 1500,
          includeTools,
          includeThinking: data?.includeThinking === '1' || data?.includeThinking === 'true' || data?.includeThinking === true,
          includeFull: data?.includeFull === '1' || data?.includeFull === 'true' || data?.includeFull === true,
          language: cfg.language,
        }));
      } catch (err) {
        return jsonResponse({ error: err.message || msgs.sliceFailed }, 400);
      }
    },
  };
}
