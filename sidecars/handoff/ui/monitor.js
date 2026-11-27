(() => {
  const AH = window.__AH__;
  const {
    t,
    applyStaticI18n,
    esc,
    fmtTok,
    apiJson,
    copyPlainText,
    SEGMENT_COLORS,
    CONVERSATION,
    SYSTEM,
    POLL_MS,
    dom,
  } = AH;
  const {
    liveDot,
    modelNameEl,
    btnLangToggle,
    btnCopy,
    btnHandoff,
    handoffConfirm,
    btnHandoffYes,
    btnHandoffNo,
    handoffBanner,
    tabMonitor,
  } = dom;

  function gridCells(segments, limit, total) {
    const safeSegs = Array.isArray(segments) && segments.length === 5 ? segments : [0, 0, 0, 0, 0];
    let counts = safeSegs.map((tok) => (!tok || !limit ? 0 : Math.max(1, Math.floor(tok / limit * total))));
    const used = counts.reduce((a, b) => a + b, 0);
    if (used > total) counts = counts.map((c) => Math.floor(c * total / used));
    return [...counts, total - counts.reduce((a, b) => a + b, 0)];
  }

  function grid(r) {
    const counts = gridCells(r.grid_segments, r.limit_tokens, 100);
    let dots = '';
    counts.forEach((n, i) => {
      dots += (i === 5 ? '<span class="dot"></span>' : `<span class="dot" style="background:${SEGMENT_COLORS[i]}"></span>`).repeat(n);
    });
    return `<div class="grid" title="${esc(t('monitor.gridTitle'))}">${dots}</div><div class="legend">${esc(t('monitor.gridLegend'))}</div>`;
  }

  function formatThresholdSource(thInfo, r) {
    if (!thInfo) return '';
    const src = String(thInfo.source || '');
    const hardVal = thInfo.ratio ?? thInfo.budgetRatio;
    const softVal = thInfo.softBudgetRatio;
    const hasSoft = Boolean(thInfo.hasSoftZone && softVal && hardVal && softVal < hardVal);
    const ratioPct = hardVal
      ? hasSoft
        ? `${Math.round(Number(softVal) * 100)}–${Math.round(Number(hardVal) * 100)}%`
        : `${Math.round(Number(hardVal) * 100)}%`
      : '';
    const budget = Number(thInfo.budget ?? r.request_budget_tokens ?? 0);
    const limit = Number(thInfo.limit ?? r.limit_tokens ?? 0);
    if (src === 'budget_ratio' || src === 'request_budget_tokens') {
      return t('monitor.srcBudget', { ratio: ratioPct || t('monitor.srcRatioDefault'), budget: fmtTok(budget) });
    }
    if (src === 'limit_ratio' || src === 'limit_tokens') {
      return t('monitor.srcLimit', { ratio: ratioPct || t('monitor.srcRatioDefault'), limit: fmtTok(limit) });
    }
    if (src === 'fixed' || src === 'fixedThresholdTokens') {
      return t('monitor.srcFixed');
    }
    if (src === 'modelOverride') {
      return t('monitor.srcOverride', { model: r.model_id || r.model || 'custom' });
    }
    if (src === 'env') return t('monitor.srcEnv');
    if (src === 'fallback') return t('monitor.srcFallback');
    return src;
  }

  function watermark(r) {
    const thInfo = r.threshold || {};
    const hardTh = Number(thInfo.hardThreshold ?? thInfo.threshold) || 0;
    const softTh = Number(thInfo.softThreshold) || hardTh;
    const hasSoftZone = Boolean(
      thInfo.hasSoftZone ?? (softTh > 0 && hardTh > 0 && softTh < hardTh)
    );
    const used = Number(r.used_tokens) || 0;
    const limit = Number(r.limit_tokens) || 0;
    const budget = Number(thInfo.budget ?? r.request_budget_tokens ?? 0);
    const scale = Math.max(limit, budget, hardTh, softTh, used, 1);

    const fillPct = Math.min(100, (used / scale) * 100);
    const softPct = softTh > 0 ? Math.min(100, (softTh / scale) * 100) : 0;
    const hardPct = hardTh > 0 ? Math.min(100, (hardTh / scale) * 100) : 0;
    const budgetPct = budget > 0 && budget < scale ? (budget / scale) * 100 : 0;

    let fillCls = '';
    if (hardTh > 0 && used >= hardTh) fillCls = 'over';
    else if (hasSoftZone && softTh > 0 && used >= softTh) fillCls = 'warn';
    else if (!hasSoftZone && hardTh > 0 && used >= hardTh * 0.85) fillCls = 'warn';

    let remText = '';
    let remCls = 'wm-rem num';
    if (hardTh > 0) {
      if (hasSoftZone) {
        if (used < softTh) {
          remText = t('monitor.remToSoft', { rem: fmtTok(softTh - used), pct: ((used / softTh) * 100).toFixed(1) });
        } else if (used < hardTh) {
          remText = t('monitor.remInSoft', { rem: fmtTok(hardTh - used) });
          remCls += ' warn';
        } else {
          remText = t('monitor.remOverHard', { over: fmtTok(used - hardTh) });
          remCls += ' over';
        }
      } else if (used < hardTh) {
        remText = t('monitor.remToSingle', { rem: fmtTok(hardTh - used), pct: ((used / hardTh) * 100).toFixed(1) });
      } else {
        remText = t('monitor.remOverSingle', { over: fmtTok(used - hardTh) });
        remCls += ' over';
      }
    }

    const srcLabel = formatThresholdSource(thInfo, r);
    const modeLabel = r.config?.mode === 'remind_only' ? t('monitor.modeRemind') : t('monitor.modeContinue');
    const trackTitle = hasSoftZone
      ? t('monitor.trackZoneTitle', { used: fmtTok(used), soft: fmtTok(softTh), hard: fmtTok(hardTh) })
      : t('monitor.trackSingleTitle', { used: fmtTok(used), hard: fmtTok(hardTh) });
    const zoneHtml =
      hasSoftZone && hardPct > softPct
        ? `<div class="bar-zone" style="left:${softPct.toFixed(2)}%;width:${(hardPct - softPct).toFixed(2)}%" title="${esc(t('monitor.zoneTooltip', { soft: fmtTok(softTh), hard: fmtTok(hardTh) }))}"></div>`
        : '';

    return `
      <div class="watermark-card">
        <div class="wm-head">
          <span class="wm-title">${esc(t('monitor.watermarkTitle'))}</span>
          <span class="${remCls}">${esc(remText)}</span>
        </div>
        <div class="bar-track" title="${esc(trackTitle)}">
          ${zoneHtml}
          <div class="bar-fill ${fillCls}" style="width:${fillPct.toFixed(2)}%"></div>
          ${budgetPct > 0 ? `<div class="bar-budget" style="left:${budgetPct.toFixed(2)}%" title="${esc(t('monitor.reqBudgetTooltip', { budget: fmtTok(budget) }))}"></div>` : ''}
          ${hasSoftZone && softTh > 0 ? `<div class="bar-marker-soft" style="left:${softPct.toFixed(2)}%" title="${esc(t('monitor.softMarkerTooltip', { soft: fmtTok(softTh) }))}"></div>` : ''}
          ${hardTh > 0 ? `<div class="bar-marker" style="left:${hardPct.toFixed(2)}%" title="${esc(hasSoftZone ? t('monitor.hardMarkerTooltip', { hard: fmtTok(hardTh) }) : t('monitor.singleMarkerTooltip', { hard: fmtTok(hardTh) }))}"></div>` : ''}
        </div>
        <div class="wm-meta">
          <span>${esc(hasSoftZone ? t('monitor.metaZoneLabel') : t('monitor.metaThresholdLabel'))}<strong class="num">${hardTh ? (hasSoftZone ? `${fmtTok(softTh)}–${fmtTok(hardTh)}` : fmtTok(hardTh)) : '—'}</strong>${srcLabel ? ` (${esc(srcLabel)})` : ''}</span>
          <span>${esc(t('monitor.metaModeLabel'))}<strong>${esc(modeLabel)}</strong></span>
          <span>${esc(t('monitor.metaBudgetLabel'))}<strong class="num">${budget ? fmtTok(budget) : '—'}</strong></span>
          <span>${esc(t('monitor.metaLimitLabel'))}<strong class="num">${limit ? fmtTok(limit) : '—'}</strong></span>
        </div>
      </div>`;
  }

  function localizedCategoryName(c) {
    if (!c) return '';
    const key = c.key ? `monitor.cat.${c.key}` : '';
    if (key && Object.prototype.hasOwnProperty.call(AH.uiDict, key)) {
      return t(key);
    }
    return c.name || c.key || '';
  }

  function localizedReportHeading(heading) {
    if (!heading || heading === 'Token usage by category') return '';
    if (heading === 'Estimated after compaction · updates next turn') return t('monitor.headingCompacted');
    if (heading === 'Estimated usage (awaiting generation)') return t('monitor.headingEstimated');
    return heading;
  }

  function categoryRow(c) {
    const color = CONVERSATION[c.key] || (SYSTEM.has(c.key) ? 'var(--c-system)' : 'var(--c-custom)');
    const shape = CONVERSATION[c.key] ? '' : ' sq';
    return `<div class="row"><span class="mark${shape}" style="background:${color}"></span><span>${esc(localizedCategoryName(c))}</span>`
      + `<span class="tok num">${fmtTok(c.tokens)}</span><span class="p num">${Number(c.pct || 0).toFixed(1)}%</span></div>`;
  }

  function categories(r) {
    const list = Array.isArray(r.categories) ? r.categories : [];
    const conv = list.filter((c) => CONVERSATION[c.key]);
    const rest = list.filter((c) => !CONVERSATION[c.key]);
    const limit = r.limit_tokens;
    const freePct = limit ? (r.free_tokens / limit * 100).toFixed(1) : '0.0';
    const free = `<div class="row"><span class="mark free"></span><span class="dim">${esc(t('monitor.freeSpace'))}</span>`
      + `<span class="tok num">${fmtTok(r.free_tokens)}</span><span class="p num">${freePct}%</span></div>`;
    const noteText = localizedReportHeading(r.heading);
    const note = noteText ? `<p class="note">${esc(noteText)}</p>` : '';
    const buffer = r.checkpoint_buffer
      ? `<p class="note">${esc(t('monitor.checkpointBuffer', { tok: fmtTok(r.checkpoint_buffer) }))}</p>` : '';
    return `<section><h2>${esc(t('monitor.tokenUsageTitle'))}</h2>${note}
      <div class="group">${conv.map(categoryRow).join('')}</div>
      ${rest.length ? `<div class="group">${rest.map(categoryRow).join('')}</div>` : ''}
      <div class="group">${free}</div>${buffer}</section>`;
  }

  function checkpoints(r) {
    const ck = r.checkpoint_view;
    if (!ck) return '';
    const older = ck.historical ? `<div class="dim" style="font-size:12px">${esc(t('monitor.olderCheckpoints', { count: ck.historical }))}</div>` : '';
    return `<section><h2>${esc(t('monitor.checkpointsTitle'))} <span class="hint">${ck.count} · /rewind</span></h2>
      <div class="ck-main"><span>${esc(t('monitor.checkpointItem', { num: ck.active_number, text: ck.active_text }))}</span><span class="badge">${esc(t('monitor.inContext'))}</span></div>${older}</section>`;
  }

  function splitPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const trimmed = normalized.replace(/\/$/, '');
    const i = trimmed.lastIndexOf('/');
    const name = trimmed.slice(i + 1) + (normalized.endsWith('/') ? '/' : '');
    let dir = i > 0 ? trimmed.slice(0, i) : '';
    if (AH.conversationId) dir = dir.replace(new RegExp(`^.*/brain/${AH.conversationId}`), t('monitor.convFolder'));
    return { name, dir };
  }

  function files(title, hint, items) {
    if (!items || !items.length) return '';
    const rows = items.map((f) => {
      const { name, dir } = splitPath(f.path);
      return `<li title="${esc(f.path)}"><span class="name">${esc(name)}<span class="dir">&#x200E;${esc(dir)}</span></span>`
        + `<span class="tok num">${f.tokens > 0 ? fmtTok(f.tokens) : ''}</span></li>`;
    }).join('');
    return `<section><h2>${esc(title)} <span class="hint">${esc(hint)}</span></h2><ul class="files">${rows}</ul></section>`;
  }

  function chainStrip(r) {
    const c = r.chain;
    if (!c || !Array.isArray(c.chain) || c.chain.length <= 1) return '';
    const pills = c.chain.map((n, idx) => {
      const label = n.title ? esc(n.title) : `#${n.generation ?? idx} ${esc(n.conversationId.slice(0, 8))}`;
      const cls = n.isCurrent ? 'chain-pill current' : 'chain-pill';
      return `<button type="button" class="${cls}" data-chain-id="${esc(n.conversationId)}" title="${esc(t('monitor.chainPillTitle', { url: n.url }))}">${label}</button>`;
    }).join('<span class="dim">→</span>');
    return `<div class="chain-strip"><div class="chain-strip-head"><span>${esc(t('monitor.chainHeader', { count: c.chainLength }))}</span><button type="button" class="mini-btn" id="btn-open-history">${esc(t('monitor.chainOpenBtn'))}</button></div><div class="chain-pills">${pills}</div></div>`;
  }

  function renderMonitor(r) {
    const limit = r.limit_tokens;
    liveDot.classList.add('on');
    liveDot.title = t('topbar.live');
    modelNameEl.textContent = r.model || t('monitor.unknownModel');
    btnCopy.disabled = !r.text;
    btnHandoff.disabled = !AH.conversationId || AH.sendingHandoff;

    const badges = [];
    if (r.compacted) badges.push(`<span class="badge warn" title="${esc(t('monitor.badgeCompacted'))}">${esc(t('monitor.badgeCompactedShort'))}</span>`);
    if (r.estimated) badges.push(`<span class="badge est" title="${esc(t('monitor.badgeEstimated'))}">${esc(t('monitor.badgeEstimatedShort'))}</span>`);
    if (r.config?.seamlessMode) badges.push(`<span class="badge info">${esc(t('monitor.badgeSeamless'))}</span>`);
    if (r.stateEntry?.handoffAt) {
      badges.push(`<span class="badge info">${esc(t('monitor.badgeHandedOff'))}</span>`);
    } else if (r.stateEntry && typeof r.stateEntry.lastTokens === 'number') {
      badges.push(`<span class="badge info">${esc(t('monitor.badgeHardAt', { tok: fmtTok(r.stateEntry.lastTokens) }))}</span>`);
    } else if (r.stateEntry && typeof r.stateEntry.softLastTokens === 'number') {
      badges.push(`<span class="badge warn">${esc(t('monitor.badgeSoftAt', { tok: fmtTok(r.stateEntry.softLastTokens) }))}</span>`);
    }

    const updatedLabel = r.updatedAt
      ? new Date(r.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

    tabMonitor.innerHTML = `
      <div class="usage">
        <span class="big num">${fmtTok(r.used_tokens)}</span>
        <span class="of">${esc(t('monitor.ofTokens', { limit: limit ? fmtTok(limit) : t('monitor.tokensUnknown') }))}</span>
        ${limit ? `<span class="pct num">${Number(r.used_pct || 0).toFixed(1)}%</span>` : ''}
      </div>
      ${badges.length ? `<div class="badges">${badges.join('')}</div>` : ''}
      ${watermark(r)}
      ${chainStrip(r)}
      ${grid(r)}
      ${categories(r)}
      ${checkpoints(r)}
      ${files(t('monitor.filesKnowledge'), '/rules', r.knowledge_files)}
      ${files(t('monitor.filesArtifact'), '/artifact', r.artifact_files)}
      ${files(t('monitor.filesSkill'), '/skill', r.skill_files)}
      ${files(t('monitor.filesSystem'), t('monitor.autoLoaded'), r.system_files)}
      <footer><span>${esc(t('monitor.footerRelated'))}</span><span>${esc(t('monitor.footerUpdated', { time: updatedLabel }))}</span></footer>`;

    const btnOpenHist = document.getElementById('btn-open-history');
    if (btnOpenHist) {
      btnOpenHist.addEventListener('click', () => AH.switchTab('history'));
    }
    tabMonitor.querySelectorAll('.chain-pill[data-chain-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        AH.switchTab('history', btn.dataset.chainId || '');
      });
    });
  }

  function showMonitorMessage(text) {
    AH.report = null;
    AH.lastJson = '';
    liveDot.classList.remove('on');
    liveDot.title = t('topbar.idle');
    modelNameEl.textContent = 'Context Relay';
    btnCopy.disabled = true;
    btnHandoff.disabled = true;
    tabMonitor.innerHTML = `<p class="empty">${esc(text)}</p>`;
    if (typeof AH.updateSettingsPreview === 'function') AH.updateSettingsPreview();
  }

  function setHandoffBanner(type, text) {
    if (!text) {
      handoffBanner.className = 'handoff-banner hidden';
      handoffBanner.textContent = '';
      return;
    }
    handoffBanner.className = `handoff-banner ${type}`;
    handoffBanner.textContent = text;
  }

  btnLangToggle.addEventListener('click', async () => {
    const nextLang = AH.uiLang === 'zh' ? 'en' : 'zh';
    btnLangToggle.disabled = true;
    try {
      const updatedCfg = await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({ language: nextLang }),
      });
      const i18nData = await apiJson(`/api/i18n?lang=${encodeURIComponent(updatedCfg.language || nextLang)}`);
      AH.uiLang = i18nData.language || nextLang;
      AH.uiDict = i18nData.dict || {};
      applyStaticI18n();
      if (typeof AH.applyConfigToForm === 'function') AH.applyConfigToForm(updatedCfg);
      AH.lastJson = '';
      await Promise.all([
        typeof AH.loadPrompt === 'function' ? AH.loadPrompt(true) : Promise.resolve(),
        typeof AH.loadChains === 'function' ? AH.loadChains() : Promise.resolve(),
        refresh(true),
      ]);
      const okMsg = t('topbar.langSwitchedOk');
      setHandoffBanner('ok', okMsg);
      setTimeout(() => { if (handoffBanner.textContent === okMsg) setHandoffBanner('', ''); }, 2500);
    } catch (err) {
      setHandoffBanner('err', t('topbar.langSwitchErr', { err: err.message || err }));
    } finally {
      btnLangToggle.disabled = false;
    }
  });

  btnCopy.addEventListener('click', () => {
    if (!AH.report || !AH.report.text) return;
    copyPlainText(AH.report.text, btnCopy, t('topbar.copyBtn'), 'topbar.copied', 1500);
  });

  btnHandoff.addEventListener('click', () => {
    if (!AH.conversationId || AH.sendingHandoff) return;
    setHandoffBanner('', '');
    handoffConfirm.classList.toggle('hidden');
  });

  btnHandoffNo.addEventListener('click', () => {
    handoffConfirm.classList.add('hidden');
  });

  btnHandoffYes.addEventListener('click', async () => {
    if (!AH.conversationId || AH.sendingHandoff) return;
    if (!window.sidecar || !window.sidecar.agent || typeof window.sidecar.agent.sendMessage !== 'function') {
      handoffConfirm.classList.add('hidden');
      setHandoffBanner('err', t('confirm.noChannel'));
      return;
    }
    AH.sendingHandoff = true;
    btnHandoff.disabled = true;
    btnHandoffYes.disabled = true;
    btnHandoffYes.textContent = t('confirm.sending');
    try {
      await window.sidecar.agent.sendMessage('/handoff', AH.conversationId);
      handoffConfirm.classList.add('hidden');
      setHandoffBanner('ok', t('confirm.sentOk'));
      setTimeout(() => setHandoffBanner('', ''), 6000);
    } catch (err) {
      handoffConfirm.classList.add('hidden');
      setHandoffBanner('err', t('confirm.sendErr', { err: err.message || err }));
    } finally {
      AH.sendingHandoff = false;
      btnHandoffYes.disabled = false;
      btnHandoffYes.textContent = t('confirm.send');
      btnHandoff.disabled = !AH.conversationId || !AH.report;
    }
  });

  async function refresh(force = false) {
    if (!force && document.hidden) return;
    try {
      const qs = new URLSearchParams({ conversationId: AH.conversationId, workspace: AH.workspace });
      const res = await AH.doFetch(`/api/report?${qs}`);
      const data = await res.json();
      if (data.error === 'no-conversation') return showMonitorMessage(t('monitor.noConversation'));
      if (data.error === 'no-database') return showMonitorMessage(t('monitor.noDatabase'));
      if (data.error) return showMonitorMessage(t('monitor.loadErr', { err: data.message || data.error }));

      const json = JSON.stringify(data);
      if (!force && json === AH.lastJson) return;
      AH.lastJson = json;
      AH.report = data;

      const nextChainSig = `${data.chain?.rootId || ''}:${data.chain?.chainLength || 0}`;
      const chainChanged = AH.lastChainSig !== null && nextChainSig !== AH.lastChainSig;
      AH.lastChainSig = nextChainSig;

      renderMonitor(data);
      if (typeof AH.updateSettingsPreview === 'function') AH.updateSettingsPreview();
      if (chainChanged && typeof AH.loadChains === 'function') AH.loadChains();
    } catch {
      liveDot.classList.remove('on');
      liveDot.title = t('topbar.disconnected');
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });

  async function start() {
    if (!Object.keys(AH.uiDict).length) {
      try {
        const i18nData = await apiJson('/api/i18n');
        AH.uiLang = i18nData.language || AH.uiLang;
        AH.uiDict = i18nData.dict || {};
        applyStaticI18n();
      } catch {
        // Keep static English fallback
      }
    }
    if (window.sidecar && window.sidecar.getWorkspaceUris) {
      const uris = await window.sidecar.getWorkspaceUris();
      AH.workspace = uris[0] || '';
      window.sidecar.onWorkspaceChange((next) => {
        if ((next[0] || '') !== AH.workspace) {
          AH.workspace = next[0] || '';
          AH.lastJson = '';
          refresh(true);
        }
      });
    }
    if (typeof AH.loadConfig === 'function') AH.loadConfig();
    if (typeof AH.loadPrompt === 'function') AH.loadPrompt();
    if (typeof AH.loadChains === 'function') AH.loadChains();
    refresh(true);
    setInterval(() => refresh(false), POLL_MS);
  }

  AH.refresh = refresh;
  start();
})();
