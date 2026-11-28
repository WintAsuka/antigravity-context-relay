(() => {
  const AH = (window.__AH__ = window.__AH__ || {});

  AH.uiLang = (window.__AUTO_HANDOFF_I18N__ && window.__AUTO_HANDOFF_I18N__.language) || 'en';
  AH.uiDict = (window.__AUTO_HANDOFF_I18N__ && window.__AUTO_HANDOFF_I18N__.dict) || {};

  function t(key, vars = null) {
    let str = Object.prototype.hasOwnProperty.call(AH.uiDict, key) ? String(AH.uiDict[key]) : String(key);
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replaceAll(`{${k}}`, String(v ?? ''));
      }
    }
    return str;
  }

  function applyStaticI18n() {
    document.documentElement.lang = AH.uiLang === 'zh' ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key && Object.prototype.hasOwnProperty.call(AH.uiDict, key)) {
        el.textContent = t(key);
      }
    });
    document.querySelectorAll('[data-i18n-html]').forEach((el) => {
      const key = el.getAttribute('data-i18n-html');
      if (key && Object.prototype.hasOwnProperty.call(AH.uiDict, key)) {
        el.innerHTML = t(key);
      }
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key && Object.prototype.hasOwnProperty.call(AH.uiDict, key)) {
        el.setAttribute('placeholder', t(key));
      }
    });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key && Object.prototype.hasOwnProperty.call(AH.uiDict, key)) {
        el.setAttribute('title', t(key));
      }
    });
  }

  AH.t = t;
  AH.applyStaticI18n = applyStaticI18n;

  AH.POLL_MS = 3000;
  AH.SEGMENT_COLORS = ['var(--c-system)', 'var(--c-user)', 'var(--c-agent)', 'var(--c-tool)', 'var(--c-custom)'];
  AH.CONVERSATION = { user: 'var(--c-user)', agent: 'var(--c-agent)', tool: 'var(--c-tool)', system_messages: 'var(--c-sysmsg)' };
  AH.SYSTEM = new Set(['system_prompt', 'system_tools', 'system_overhead']);

  const params = new URLSearchParams(location.search);
  AH.conversationId = (window.sidecar && window.sidecar.conversationId) || params.get('conversationId') || '';
  AH.doFetch = (window.sidecar && typeof window.sidecar.fetch === 'function')
    ? (...args) => window.sidecar.fetch(...args)
    : (...args) => window.fetch(...args);

  AH.workspace = '';
  AH.report = null;
  AH.lastJson = '';
  AH.lastChainSig = null;
  AH.activeTab = 'monitor';
  AH.loadedConfig = null;
  AH.loadedPromptInfo = null;
  AH.sendingHandoff = false;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  function fmtTok(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) { const m = v / 1e6; return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`; }
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
    return String(Math.round(v));
  }

  async function apiJson(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    const res = await AH.doFetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }
    return data;
  }

  function setStatus(el, type, text) {
    el.className = `status-msg${type ? ` ${type}` : ''}`;
    el.textContent = text;
  }

  async function copyPlainText(text, btn, resetText, doneKey = 'topbar.copiedShort', delay = 1400) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (btn) {
      btn.textContent = t(doneKey);
      setTimeout(() => { btn.textContent = resetText; }, delay);
    }
  }

  AH.esc = esc;
  AH.fmtTok = fmtTok;
  AH.apiJson = apiJson;
  AH.setStatus = setStatus;
  AH.copyPlainText = copyPlainText;

  const dom = {
    liveDot: document.getElementById('live-dot'),
    modelNameEl: document.getElementById('model-name'),
    btnLangToggle: document.getElementById('btn-lang-toggle'),
    btnCopy: document.getElementById('btn-copy'),
    btnHandoff: document.getElementById('btn-handoff'),
    handoffConfirm: document.getElementById('handoff-confirm'),
    btnHandoffYes: document.getElementById('btn-handoff-yes'),
    btnHandoffNo: document.getElementById('btn-handoff-no'),
    handoffBanner: document.getElementById('handoff-banner'),

    tabMonitor: document.getElementById('tab-monitor'),
    tabHistory: document.getElementById('tab-history'),
    tabSettings: document.getElementById('tab-settings'),
    tabPrompt: document.getElementById('tab-prompt'),
    tabButtons: Array.from(document.querySelectorAll('.tab[data-tab]')),

    // History chain & slicer refs
    btnRefreshChains: document.getElementById('btn-refresh-chains'),
    chainsListEl: document.getElementById('chains-list'),
    histTargetEl: document.getElementById('hist-target'),
    histSearchScopeEl: document.getElementById('hist-search-scope'),
    histTypesEl: document.getElementById('hist-types'),
    histOrderEl: document.getElementById('hist-order'),
    histQueryEl: document.getElementById('hist-query'),
    btnHistSearch: document.getElementById('btn-hist-search'),
    btnHistChainDigests: document.getElementById('btn-hist-chain-digests'),
    btnHistTurns: document.getElementById('btn-hist-turns'),
    btnHistDigest: document.getElementById('btn-hist-digest'),
    histSearchStatus: document.getElementById('hist-search-status'),
    histMatchesEl: document.getElementById('hist-matches'),
    histStartEl: document.getElementById('hist-start'),
    histEndEl: document.getElementById('hist-end'),
    histMaxCharsEl: document.getElementById('hist-maxchars'),
    histIncludeToolsEl: document.getElementById('hist-include-tools'),
    btnHistSlice: document.getElementById('btn-hist-slice'),
    btnHistNext: document.getElementById('btn-hist-next'),
    histSliceStatus: document.getElementById('hist-slice-status'),
    histSliceOutEl: document.getElementById('hist-slice-out'),

    // Settings form refs
    cfgPresetCards: Array.from(document.querySelectorAll('.preset-card[data-preset]')),
    cfgModeSelect: document.getElementById('cfg-threshold-mode'),
    cfgRatioGroup: document.getElementById('cfg-ratio-group'),
    cfgSoftRatioRange: document.getElementById('cfg-soft-ratio-range'),
    cfgSoftRatioNum: document.getElementById('cfg-soft-ratio-num'),
    cfgRatioRange: document.getElementById('cfg-ratio-range'),
    cfgRatioNum: document.getElementById('cfg-ratio-num'),
    cfgRatioHint: document.getElementById('cfg-ratio-hint'),
    cfgRatioChips: Array.from(document.querySelectorAll('#cfg-ratio-chips .chip')),
    cfgFixedGroup: document.getElementById('cfg-fixed-group'),
    cfgFixedSoftRange: document.getElementById('cfg-fixed-soft-range'),
    cfgFixedSoftNum: document.getElementById('cfg-fixed-soft-num'),
    cfgFixedRange: document.getElementById('cfg-fixed-range'),
    cfgFixedNum: document.getElementById('cfg-fixed-num'),
    cfgFixedHint: document.getElementById('cfg-fixed-hint'),
    settingsPreview: document.getElementById('settings-preview'),
    cfgHandoffCompacted: document.getElementById('cfg-handoff-compacted'),
    cfgSeamlessMode: document.getElementById('cfg-seamless-mode'),
    cfgAutoArchivePrev: document.getElementById('cfg-auto-archive-prev'),
    cfgSubagentMode: document.getElementById('cfg-subagent-mode'),
    cfgRetrigger: document.getElementById('cfg-retrigger'),
    cfgMinThreshold: document.getElementById('cfg-min-threshold'),
    cfgFallback: document.getElementById('cfg-fallback'),
    cfgOverrides: document.getElementById('cfg-overrides'),
    btnSaveConfig: document.getElementById('btn-save-config'),
    cfgStatus: document.getElementById('cfg-status'),

    // Prompt editor refs
    promptConvSelect: document.getElementById('prompt-conv-select'),
    promptConvScope: document.getElementById('prompt-conv-scope'),
    promptConvHint: document.getElementById('prompt-conv-hint'),
    promptGlobalSelect: document.getElementById('prompt-global-select'),
    promptEditSelect: document.getElementById('prompt-edit-select'),
    promptBadge: document.getElementById('prompt-badge'),
    promptPathHint: document.getElementById('prompt-path-hint'),
    promptNameInput: document.getElementById('prompt-name-input'),
    promptDescInput: document.getElementById('prompt-desc-input'),
    promptEditor: document.getElementById('prompt-editor'),
    btnClonePrompt: document.getElementById('btn-clone-prompt'),
    btnDeletePrompt: document.getElementById('btn-delete-prompt'),
    btnSavePrompt: document.getElementById('btn-save-prompt'),
    btnApplyConv: document.getElementById('btn-apply-conv'),
    btnApplyGlobal: document.getElementById('btn-apply-global'),
    btnResetPrompt: document.getElementById('btn-reset-prompt'),
    promptStatus: document.getElementById('prompt-status'),
  };
  AH.dom = dom;

  applyStaticI18n();

  function switchTab(next, preselectId = '') {
    AH.activeTab = next;
    dom.tabButtons.forEach((b) => {
      const on = b.dataset.tab === next;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    dom.tabMonitor.classList.toggle('hidden', next !== 'monitor');
    dom.tabHistory.classList.toggle('hidden', next !== 'history');
    dom.tabSettings.classList.toggle('hidden', next !== 'settings');
    dom.tabPrompt.classList.toggle('hidden', next !== 'prompt');
    if (next === 'history' && typeof AH.loadChains === 'function') {
      AH.loadChains(preselectId);
    } else if (next === 'prompt' && typeof AH.loadPrompt === 'function') {
      AH.loadPrompt();
    }
  }

  AH.switchTab = switchTab;
  dom.tabButtons.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
})();
