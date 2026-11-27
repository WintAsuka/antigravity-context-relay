// Sidecar backend entrypoint for the Context Relay panel.
//
// Serves the panel UI, /api/report (live context usage + handoff threshold +
// transcript/state metadata), /api/config, /api/prompt, and /api/chains endpoints.
//
// Live model catalog sync and monitor backend structure derived in part from
// antigravity-desktop-context (https://github.com/dimitr-io/antigravity-desktop-context),
// Copyright (c) 2026 Dimitrios Ioannidis, licensed under the MIT License.

import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { writeJsonAtomic } from '../../lib/file-lock.mjs';
import { getModelCatalogPath } from '../../lib/paths.mjs';
import { createSidecarHandlers } from './handlers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..', '..');
const CATALOG_TTL_MS = 60 * 1000;

const app = new SidecarApp();

let catalogFetchedAt = 0;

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
  const catalogPath = getModelCatalogPath();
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
      const quotaInfo = m?.quotaInfo && typeof m.quotaInfo === 'object'
        ? {
            remainingFraction: Number.isFinite(Number(m.quotaInfo.remainingFraction))
              ? Number(m.quotaInfo.remainingFraction)
              : undefined,
            resetTime: typeof m.quotaInfo.resetTime === 'string' ? m.quotaInfo.resetTime : undefined,
          }
        : undefined;
      if (maxTokens > 0) catalog[id] = { maxTokens, displayName: m.displayName || '', ...(quotaInfo ? { quotaInfo } : {}) };
    }
    if (Object.keys(catalog).length) {
      writeJsonAtomic(catalogPath, catalog);
    }
  } catch (err) {
    console.error('[context-relay] model catalog unavailable, using built-in limits:', err.message);
  }
}

function toResponse(result) {
  if (result instanceof Response) return result;
  return new Response(result.body, {
    status: result.status || 200,
    contentType: result.contentType || 'application/json',
  });
}

const handlers = createSidecarHandlers({ refreshCatalog, pluginRoot: PLUGIN_ROOT });

app.page('/', async (req) => toResponse(await handlers.home(req)));
app.api('/api/i18n', async (data, req) => toResponse(await handlers.i18n(data, req)), 'GET');
app.api('/api/report', async (data, req) => toResponse(await handlers.report(data, req)), 'GET');
app.api('/api/config', async (data, req) => toResponse(await handlers.getConfig(data, req)), 'GET');
app.api('/api/config', async (data, req) => toResponse(await handlers.postConfig(data, req)), 'POST');
app.api('/api/prompt', async (data, req) => toResponse(await handlers.getPrompt(data, req)), 'GET');
app.api('/api/prompt', async (data, req) => toResponse(await handlers.postPrompt(data, req)), 'POST');
app.api('/api/prompt/select', async (data, req) => toResponse(await handlers.selectPrompt(data, req)), 'POST');
app.api('/api/prompt/delete', async (data, req) => toResponse(await handlers.deletePrompt(data, req)), 'POST');
app.api('/api/prompt/reset', async (data, req) => toResponse(await handlers.resetPrompt(data, req)), 'POST');
app.api('/api/chains', async (data, req) => toResponse(await handlers.chains(data, req)), 'GET');
app.api('/api/history/search', async (data, req) => toResponse(await handlers.historySearch(data, req)), 'GET');
app.api('/api/history/timeline', async (data, req) => toResponse(await handlers.historyTimeline(data, req)), 'GET');
app.api('/api/history/slice', async (data, req) => toResponse(await handlers.historySlice(data, req)), 'GET');

app.run();
refreshCatalog();
