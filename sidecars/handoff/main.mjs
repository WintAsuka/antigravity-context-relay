// Sidecar backend for the Auto Handoff & Context panel.
//
// Serves the panel UI, /api/report (live context usage + handoff threshold +
// transcript/state metadata), /api/config, /api/prompt, and /api/chains endpoints.
//
// Live model catalog sync and monitor backend structure derived in part from
// antigravity-desktop-context (https://github.com/dimitr-io/antigravity-desktop-context),
// Copyright (c) 2026 Dimitrios Ioannidis, licensed under the MIT License.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { getDataDir, getStatePath, getChainsPath, findTranscriptPaths } from '../../lib/paths.mjs';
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
const PLUGIN_ROOT = resolve(HERE, '..', '..');
const CATALOG_TTL_MS = 10 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const app = new SidecarApp();

// --- live model catalog -------------------------------------------------------

let catalogFetchedAt = 0;

function getCatalogPath() {
  return join(getDataDir(), 'model-catalog.json');
}

function lsRequest(method, body) {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) return Promise.reject(new Error('no language server address'));
  const base = new URL(addr.startsWith('http') ? addr : `http://${addr}`);
  const data = JSON.stringify(body);
  const transport = base.protocol === 'https:' ? https : http;
  return new Promise((resolveReq, rejectReq) => {
    const req = transport.request({
      hostname: base.hostname,
      port: base.port,
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'Content-Length': Buffer.byteLength(data),
      },
      timeout: 5000,
      rejectUnauthorized: false,
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          rejectReq(new Error(`${method}: HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolveReq(JSON.parse(text));
        } catch (err) {
          rejectReq(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', rejectReq);
    req.end(data);
  });
}

async function refreshCatalog() {
  const catalogPath = getCatalogPath();
  if (Date.now() - catalogFetchedAt < CATALOG_TTL_MS && existsSync(catalogPath)) return;
  catalogFetchedAt = Date.now();
  try {
    const resp = await lsRequest('GetAvailableModels', {
      metadata: { ideName: 'antigravity', extensionName: 'antigravity' },
    });
    const models = resp?.response?.models || resp?.models || {};
    const catalog = {};
    for (const [id, m] of Object.entries(models)) {
      const maxTokens = Number(m?.maxTokens) || 0;
      if (maxTokens > 0) catalog[id] = { maxTokens, displayName: m.displayName || '' };
    }
    if (Object.keys(catalog).length) {
      mkdirSync(dirname(catalogPath), { recursive: true });
      writeFileSync(catalogPath, JSON.stringify(catalog));
    }
  } catch (err) {
    console.error('[auto-handoff] model catalog unavailable, using built-in limits:', err.message);
  }
}

// --- helpers ------------------------------------------------------------------

const cache = new Map(); // conversationId -> { key, report }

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
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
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
  candidates.push(
    join(geminiDir, 'antigravity', 'conversations', `${conversationId}.db`),
    join(geminiDir, 'antigravity-cli', 'conversations', `${conversationId}.db`),
  );
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates[0] || '';
}

function readStateEntry(conversationId, statePath) {
  if (!statePath || !existsSync(statePath)) return null;
  try {
    const raw = readFileSync(statePath, 'utf8');
    if (!raw.trim()) return null;
    const state = JSON.parse(raw);
    if (!state || typeof state !== 'object') return null;
    return state[conversationId] ?? null;
  } catch {
    return null;
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    contentType: 'application/json',
  });
}

// --- report -------------------------------------------------------------------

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
  const statePath = getStatePath();
  const chainsPath = getChainsPath();
  const catalogPath = getCatalogPath();
  const dbPath = findDbPath(convId, transcript);
  const hasDbFile = Boolean(dbPath && existsSync(dbPath));

  const key = [
    fileStamp(dbPath),
    fileStamp(dbPath ? `${dbPath}-wal` : ''),
    workspace,
    fileStamp(catalogPath),
    fileStamp(join(PLUGIN_ROOT, 'config.json')),
    fileStamp(join(dataDir, 'config.json')),
    fileStamp(join(dirname(statePath), 'config.json')),
    fileStamp(statePath),
    fileStamp(chainsPath),
    JSON.stringify(config),
  ].join('|');

  if (hasDbFile) {
    const cached = cache.get(convId);
    if (cached && cached.key === key) return cached.report;
  }

  const baseReport = await generateContextReport({
    conversationId: convId,
    workspace,
    modelCatalogPath: existsSync(catalogPath) ? catalogPath : undefined,
  });

  if (!baseReport || baseReport.error) {
    const msgs = getApiErrorMessages(config.language);
    return baseReport || { error: 'failed', message: msgs.emptyContextReport };
  }

  const threshold = resolveThreshold(baseReport, config);
  const stateEntry = readStateEntry(convId, statePath);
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

function loadUiLocale(lang = 'en') {
  const code = normalizeLanguage(lang);
  const candidate = join(HERE, 'locales', `${code}.json`);
  const fallback = join(HERE, 'locales', 'en.json');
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

// --- routes -------------------------------------------------------------------

app.page('/', async () => {
  const cfg = await readConfig();
  const lang = normalizeLanguage(cfg.language);
  const dict = loadUiLocale(lang);
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en';
  const payload = JSON.stringify({ language: lang, dict }).replace(/</g, '\\u003c');
  const html = readFileSync(join(HERE, 'index.html'), 'utf8')
    .replace(/<html\s+lang="[^"]*"/i, `<html lang="${htmlLang}"`)
    .replace('/*__AUTO_HANDOFF_I18N_BOOTSTRAP__*/', `window.__AUTO_HANDOFF_I18N__ = ${payload};`);
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
  });
});

app.api('/api/i18n', async (data) => {
  const cfg = await readConfig();
  const lang = normalizeLanguage(data?.lang || cfg.language);
  return {
    language: lang,
    dict: loadUiLocale(lang),
  };
}, 'GET');

app.api('/api/report', async (data) => {
  try {
    return await buildReport(data?.conversationId, data?.workspace);
  } catch (err) {
    return { error: 'failed', message: err.message };
  }
}, 'GET');

app.api('/api/config', async () => {
  return await readConfig();
}, 'GET');

app.api('/api/config', async (data) => {
  const cfg = await readConfig();
  const msgs = getApiErrorMessages(cfg.language);
  try {
    const patch = data && typeof data === 'object' ? data : {};
    const updated = await writeConfig(patch);
    if (cfg.language !== updated.language) {
      try {
        syncStaticLocaleFiles(PLUGIN_ROOT, updated.language);
      } catch {
        // Non-fatal static sync
      }
    }
    cache.clear();
    return updated;
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.invalidConfig }, 400);
  }
}, 'POST');

app.api('/api/prompt', async (data) => {
  const cfg = await readConfig();
  const conversationId = String(data?.conversationId || '').trim();
  return await getActivePromptInfo({
    conversationId,
    language: cfg.language,
    seamlessMode: Boolean(cfg.seamlessMode),
  });
}, 'GET');

app.api('/api/prompt', async (data) => {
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
      return await savePromptTemplate({
        id: data?.id || '',
        name: data?.name || '',
        description: data?.description || '',
        content,
        setAsGlobal: Boolean(data?.setAsGlobal),
        conversationId: String(data?.conversationId || '').trim(),
        setForConversation: Boolean(data?.setForConversation),
        language: cfg.language,
        seamlessMode: Boolean(cfg.seamlessMode),
      });
    }
    return await saveCustomPrompt(content, {
      language: cfg.language,
      seamlessMode: Boolean(cfg.seamlessMode),
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.savePromptFailed }, 400);
  }
}, 'POST');

app.api('/api/prompt/select', async (data) => {
  const cfg = await readConfig();
  const msgs = getApiErrorMessages(cfg.language);
  try {
    return await selectPromptTemplate({
      scope: data?.scope === 'conversation' ? 'conversation' : 'global',
      templateId: String(data?.templateId || '').trim(),
      conversationId: String(data?.conversationId || '').trim(),
      language: cfg.language,
      seamlessMode: Boolean(cfg.seamlessMode),
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.selectPromptFailed }, 400);
  }
}, 'POST');

app.api('/api/prompt/delete', async (data) => {
  const cfg = await readConfig();
  const msgs = getApiErrorMessages(cfg.language);
  try {
    return await deletePromptTemplate(String(data?.id || '').trim(), {
      conversationId: String(data?.conversationId || '').trim(),
      language: cfg.language,
      seamlessMode: Boolean(cfg.seamlessMode),
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.deletePromptFailed }, 400);
  }
}, 'POST');

app.api('/api/prompt/reset', async (data) => {
  const cfg = await readConfig();
  const msgs = getApiErrorMessages(cfg.language);
  try {
    return await resetCustomPrompt({
      conversationId: String(data?.conversationId || '').trim(),
      language: cfg.language,
      seamlessMode: Boolean(cfg.seamlessMode),
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.resetPromptFailed }, 400);
  }
}, 'POST');

app.api('/api/chains', async (data) => {
  const cfg = await readConfig();
  const convId = String(data?.conversationId || '').trim();
  const currentChain = UUID_RE.test(convId) ? getChainForConversation(convId) : null;
  const allChains = listAllChains({ language: cfg.language });
  return { currentChain, allChains };
}, 'GET');

app.api('/api/history/search', async (data) => {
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
      return await searchHandoffChain({
        conversationId: UUID_RE.test(convId) ? convId : '',
        query,
        includeFull,
        scope: searchScope,
        types,
        order,
        maxResults: 20,
        language: cfg.language,
      });
    }
    if (scope === 'all') {
      return await searchHandoffChain({
        conversationId: '*',
        query,
        includeFull,
        scope: searchScope,
        types,
        order,
        maxResults: 20,
        language: cfg.language,
      });
    }
    if (!UUID_RE.test(convId)) {
      return jsonResponse({ error: msgs.invalidConversationId }, 400);
    }
    return await searchTranscript({
      conversationId: convId,
      query,
      includeFull,
      scope: searchScope,
      types,
      order,
      limit: 15,
      language: cfg.language,
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.searchFailed }, 400);
  }
}, 'GET');

app.api('/api/history/timeline', async (data) => {
  const cfg = await readConfig();
  const msgs = getApiErrorMessages(cfg.language);
  const convId = String(data?.conversationId || '').trim();
  if (convId && !UUID_RE.test(convId)) {
    return jsonResponse({ error: msgs.invalidConversationId }, 400);
  }
  try {
    return await timelineHandoff({
      conversationId: convId,
      scope: String(data?.scope || 'chain').trim(),
      mode: String(data?.mode || '').trim(),
      reverse: data?.reverse === '1' || data?.reverse === 'true' || data?.reverse === true,
      offset: Number(data?.offset) || 0,
      limit: Number(data?.limit) || 40,
      maxChars: Number(data?.maxChars) || 9000,
      language: cfg.language,
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.timelineFailed }, 400);
  }
}, 'GET');

app.api('/api/history/slice', async (data) => {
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
    return await sliceTranscript({
      conversationId: convId,
      startLine: Number(data?.startLine) || 1,
      endLine: data?.endLine ? Number(data.endLine) : undefined,
      maxChars: Number(data?.maxChars) || 4500,
      maxItemChars: Number(data?.maxItemChars) || 1500,
      includeTools,
      includeThinking: data?.includeThinking === '1' || data?.includeThinking === 'true' || data?.includeThinking === true,
      includeFull: data?.includeFull === '1' || data?.includeFull === 'true' || data?.includeFull === true,
      language: cfg.language,
    });
  } catch (err) {
    return jsonResponse({ error: err.message || msgs.sliceFailed }, 400);
  }
}, 'GET');

app.run();
refreshCatalog();
