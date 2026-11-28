(() => {
  const AH = window.__AH__;
  const { t, esc, fmtTok, apiJson, setStatus, dom } = AH;
  const {
    cfgPresetCards,
    cfgModeSelect,
    cfgRatioGroup,
    cfgSoftRatioRange,
    cfgSoftRatioNum,
    cfgRatioRange,
    cfgRatioNum,
    cfgRatioHint,
    cfgRatioChips,
    cfgFixedGroup,
    cfgFixedSoftRange,
    cfgFixedSoftNum,
    cfgFixedRange,
    cfgFixedNum,
    cfgFixedHint,
    settingsPreview,
    cfgHandoffCompacted,
    cfgSeamlessMode,
    cfgAutoArchivePrev,
    cfgSubagentMode,
    cfgRetrigger,
    cfgMinThreshold,
    cfgFallback,
    cfgOverrides,
    btnSaveConfig,
    cfgStatus,
  } = dom;

  const SCENARIO_PRESETS = {
    observer: {
      mode: 'remind_only',
      thresholdMode: 'budget_ratio',
      softBudgetRatio: 0.80,
      budgetRatio: 0.90,
      handoffOnCompacted: false,
      seamlessMode: false,
      autoArchivePrevious: false,
      subagentMode: 'codex_relay',
    },
    seamless: {
      mode: 'continue',
      thresholdMode: 'budget_ratio',
      softBudgetRatio: 0.80,
      budgetRatio: 0.90,
      handoffOnCompacted: false,
      seamlessMode: true,
      autoArchivePrevious: false,
      subagentMode: 'codex_relay',
    },
    archive: {
      mode: 'continue',
      thresholdMode: 'budget_ratio',
      softBudgetRatio: 0.80,
      budgetRatio: 0.90,
      handoffOnCompacted: true,
      seamlessMode: false,
      autoArchivePrevious: true,
      subagentMode: 'codex_relay',
    },
  };

  function syncPresetActiveState() {
    if (!Array.isArray(cfgPresetCards) || !cfgPresetCards.length) return;
    const modeRadio = document.querySelector('input[name="cfg-mode"]:checked');
    const curMode = modeRadio ? modeRadio.value : 'continue';
    const curThresholdMode = cfgModeSelect.value;
    const curSoftPct = clampInt(cfgSoftRatioNum.value, 15, 95, 80);
    const curHardPct = clampInt(cfgRatioNum.value, 20, 95, 90);
    const curCompacted = Boolean(cfgHandoffCompacted.checked);
    const curSeamless = Boolean(cfgSeamlessMode.checked);
    const curArchive = Boolean(cfgAutoArchivePrev.checked);
    const curSubagent = cfgSubagentMode ? cfgSubagentMode.value : 'codex_relay';

    cfgPresetCards.forEach((btn) => {
      const p = SCENARIO_PRESETS[btn.dataset.preset];
      const matches = Boolean(
        p &&
          curMode === p.mode &&
          curThresholdMode === p.thresholdMode &&
          curSoftPct === Math.round(p.softBudgetRatio * 100) &&
          curHardPct === Math.round(p.budgetRatio * 100) &&
          curCompacted === p.handoffOnCompacted &&
          curSeamless === p.seamlessMode &&
          curArchive === p.autoArchivePrevious &&
          curSubagent === p.subagentMode
      );
      btn.classList.toggle('active', matches);
      btn.setAttribute('aria-pressed', String(matches));
    });
  }

  function applyPresetToForm(presetKey) {
    const p = SCENARIO_PRESETS[presetKey];
    if (!p) return;
    cfgModeSelect.value = p.thresholdMode;
    setRatioPair(Math.round(p.softBudgetRatio * 100), Math.round(p.budgetRatio * 100));
    const radio = document.querySelector(`input[name="cfg-mode"][value="${p.mode}"]`);
    if (radio) radio.checked = true;
    cfgHandoffCompacted.checked = p.handoffOnCompacted;
    cfgSeamlessMode.checked = p.seamlessMode;
    cfgAutoArchivePrev.checked = p.autoArchivePrevious;
    if (cfgSubagentMode) cfgSubagentMode.value = p.subagentMode;
    syncModeVisibility();
    syncPresetActiveState();
    setStatus(cfgStatus, '', t('settings.presetAppliedHint'));
  }

  function clampInt(val, min, max, fallback) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function syncModeVisibility() {
    const mode = cfgModeSelect.value;
    const isFixed = mode === 'fixed';
    cfgRatioGroup.classList.toggle('hidden', isFixed);
    cfgFixedGroup.classList.toggle('hidden', !isFixed);
    updateSettingsPreview();
    syncPresetActiveState();
  }

  function setRatioPair(softPct, hardPct, anchor = 'hard') {
    let hard = clampInt(hardPct, 20, 95, 90);
    let soft = clampInt(softPct, 15, 95, 80);
    if (soft > hard) {
      if (anchor === 'soft') hard = clampInt(soft, 20, 95, 95);
      soft = Math.min(soft, hard);
    }
    cfgSoftRatioRange.value = String(soft);
    cfgSoftRatioNum.value = String(soft);
    cfgRatioRange.value = String(hard);
    cfgRatioNum.value = String(hard);
    cfgRatioHint.textContent = soft < hard
      ? t('settings.ratioHintZone', { soft, hard, width: hard - soft })
      : t('settings.ratioHintSingle', { hard });
    cfgRatioChips.forEach((c) =>
      c.classList.toggle('active', Number(c.dataset.soft) === soft && Number(c.dataset.hard) === hard)
    );
    updateSettingsPreview();
    syncPresetActiveState();
  }

  function setFixedPair(softTok, hardTok, anchor = 'hard') {
    let hard = clampInt(hardTok, 50000, 950000, 200000);
    let soft = clampInt(softTok, 30000, 950000, 160000);
    if (soft > hard) {
      if (anchor === 'soft') hard = clampInt(soft, 50000, 950000, 950000);
      soft = Math.min(soft, hard);
    }
    cfgFixedSoftRange.value = String(soft);
    cfgFixedSoftNum.value = String(soft);
    cfgFixedRange.value = String(hard);
    cfgFixedNum.value = String(hard);
    cfgFixedHint.textContent = soft < hard
      ? t('settings.fixedHintZone', { soft: fmtTok(soft), hard: fmtTok(hard) })
      : t('settings.fixedHintSingle', { hard: fmtTok(hard) });
    updateSettingsPreview();
  }

  function deriveSoftPreview(hard, softRatio, hardRatio) {
    if (!hard || softRatio >= hardRatio || hardRatio <= 0) return hard;
    return Math.min(hard, Math.max(1, Math.floor(hard * (softRatio / hardRatio))));
  }

  function matchOverridePreview(r, overrides, softRatio, hardRatio) {
    if (!r || !overrides || typeof overrides !== 'object') return null;
    const targets = [r.model_id, r.model].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
    if (!targets.length) return null;
    const entries = Object.entries(overrides).filter(([k, v]) => {
      if (!String(k).trim()) return false;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return Number(v.hard ?? v.threshold) > 0;
      }
      return Number(v) > 0;
    });
    const toPair = (v) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const hard = Math.floor(Number(v.hard ?? v.threshold));
        const rawSoft = Number(v.soft ?? v.softThreshold);
        const soft = Number.isFinite(rawSoft) && rawSoft > 0
          ? Math.min(hard, Math.floor(rawSoft))
          : deriveSoftPreview(hard, softRatio, hardRatio);
        return { soft, hard };
      }
      const hard = Math.floor(Number(v));
      return { soft: deriveSoftPreview(hard, softRatio, hardRatio), hard };
    };
    for (const matcher of [(t2, nk) => t2 === nk, (t2, nk) => t2.includes(nk)]) {
      for (const [k, v] of entries) {
        if (targets.some((t2) => matcher(t2, k.trim().toLowerCase()))) return toPair(v);
      }
    }
    return null;
  }

  function updateSettingsPreview() {
    const r = AH.report;
    const mode = cfgModeSelect.value;
    const hardRatio = clampInt(cfgRatioNum.value, 20, 95, 90) / 100;
    const softRatio = Math.min(hardRatio, clampInt(cfgSoftRatioNum.value, 15, 95, 80) / 100);
    const fixedHard = clampInt(cfgFixedNum.value, 50000, 950000, 200000);
    const fixedSoft = Math.min(fixedHard, clampInt(cfgFixedSoftNum.value, 30000, 950000, 160000));
    const minTh = Math.max(10000, Number(cfgMinThreshold.value) || 80000);
    const fallbackTh = Math.max(10000, Number(cfgFallback.value) || 200000);

    let overrides = {};
    try {
      const parsed = JSON.parse(cfgOverrides.value || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) overrides = parsed;
    } catch { /* ignore invalid JSON while typing */ }

    if (!r) {
      const previewHard = mode === 'fixed' ? fixedHard : fallbackTh;
      const previewSoft = mode === 'fixed' ? fixedSoft : deriveSoftPreview(fallbackTh, softRatio, hardRatio);
      const valStr = previewSoft < previewHard
        ? `${fmtTok(previewSoft)} → ${fmtTok(previewHard)} tokens`
        : `${fmtTok(previewHard)} tokens`;
      settingsPreview.innerHTML = `${esc(t('settings.previewNoReport'))} <strong class="num">${valStr}</strong>`;
      return;
    }

    const overrideHit = matchOverridePreview(r, overrides, softRatio, hardRatio);
    if (overrideHit !== null) {
      const valStr = overrideHit.soft < overrideHit.hard
        ? `${fmtTok(overrideHit.soft)} → ${fmtTok(overrideHit.hard)} tokens`
        : `${fmtTok(overrideHit.hard)} tokens`;
      settingsPreview.innerHTML = `${esc(t('settings.previewOverride', { model: r.model }))} <strong class="num">${valStr}</strong>`;
      return;
    }

    const budget = Number(r.request_budget_tokens) || 0;
    const limit = Number(r.limit_tokens) || 0;
    let hardEst = fallbackTh;
    let softEst = deriveSoftPreview(fallbackTh, softRatio, hardRatio);
    let basis = t('settings.previewBasisFallback');

    const pctLabel = softRatio < hardRatio
      ? `${Math.round(softRatio * 100)}–${Math.round(hardRatio * 100)}%`
      : `${Math.round(hardRatio * 100)}%`;

    if (mode === 'fixed') {
      hardEst = fixedHard;
      softEst = fixedSoft;
      basis = t('settings.previewBasisFixed');
    } else if (mode === 'limit_ratio') {
      if (limit > 0) {
        hardEst = Math.min(Math.floor(limit), Math.max(minTh, Math.floor(limit * hardRatio)));
        softEst = softRatio < hardRatio
          ? Math.min(hardEst, Math.floor(limit), Math.max(Math.floor(minTh * (softRatio / hardRatio)), Math.floor(limit * softRatio)))
          : hardEst;
        basis = t('settings.previewBasisLimit', { pct: pctLabel, limit: fmtTok(limit) });
      }
    } else {
      if (budget > 0) {
        hardEst = Math.floor(budget * hardRatio);
        if (budget > minTh) hardEst = Math.max(hardEst, minTh);
        softEst = softRatio < hardRatio
          ? Math.min(hardEst, Math.max(budget > minTh ? Math.floor(minTh * (softRatio / hardRatio)) : 1, Math.floor(budget * softRatio)))
          : hardEst;
        basis = t('settings.previewBasisBudget', { pct: pctLabel, budget: fmtTok(budget) });
      } else if (limit > 0) {
        hardEst = Math.min(Math.floor(limit * hardRatio), fallbackTh);
        softEst = deriveSoftPreview(hardEst, softRatio, hardRatio);
        basis = t('settings.previewBasisLimitFallback', { pct: pctLabel, limit: fmtTok(limit) });
      }
    }

    const spanHtml = softEst < hardEst
      ? `${esc(t('settings.previewZone', { model: r.model }))} <strong class="num">${fmtTok(softEst)} → ${fmtTok(hardEst)} tokens</strong>`
      : `${esc(t('settings.previewSingle', { model: r.model }))} <strong class="num">${fmtTok(hardEst)} tokens</strong>`;
    const budgetWarn = budget > 0 && hardEst > budget
      ? `<div style="margin-top:4px;color:var(--c-warn)">${esc(t('settings.previewBudgetWarn', { hard: fmtTok(hardEst), budget: fmtTok(budget) }))}</div>`
      : '';
    settingsPreview.innerHTML = `${spanHtml} <span class="dim">(${esc(basis)})</span>${budgetWarn}`;
  }

  function applyConfigToForm(cfg) {
    AH.loadedConfig = cfg;
    const tMode = ['budget_ratio', 'limit_ratio', 'fixed'].includes(cfg.thresholdMode)
      ? cfg.thresholdMode
      : 'budget_ratio';
    cfgModeSelect.value = tMode;
    const hardPct = Math.round((Number(cfg.budgetRatio) || 0.9) * 100);
    const softPct = cfg.softBudgetRatio !== undefined
      ? Math.round(Number(cfg.softBudgetRatio) * 100)
      : Math.min(80, hardPct);
    setRatioPair(softPct, hardPct);

    const fixedHard = Number(cfg.fixedThresholdTokens) || 200000;
    const fixedSoft = cfg.fixedSoftThresholdTokens !== undefined
      ? Number(cfg.fixedSoftThresholdTokens)
      : Math.min(160000, fixedHard);
    setFixedPair(fixedSoft, fixedHard);

    const hMode = cfg.mode === 'remind_only' ? 'remind_only' : 'continue';
    const radio = document.querySelector(`input[name="cfg-mode"][value="${hMode}"]`);
    if (radio) radio.checked = true;

    cfgHandoffCompacted.checked = Boolean(cfg.handoffOnCompacted);
    cfgSeamlessMode.checked = Boolean(cfg.seamlessMode);
    cfgAutoArchivePrev.checked = Boolean(cfg.autoArchivePrevious);
    if (cfgSubagentMode) {
      const modeVal =
        cfg.subagentMode === 'skip' || cfg.subagentMode === 'standard' || cfg.subagentMode === 'codex_relay'
          ? cfg.subagentMode
          : cfg.skipSubagents
            ? 'skip'
            : 'codex_relay';
      cfgSubagentMode.value = modeVal;
    }
    cfgRetrigger.value = String(Number(cfg.retriggerDeltaTokens) || 30000);
    cfgMinThreshold.value = String(Number(cfg.minThresholdTokens) || 80000);
    cfgFallback.value = String(Number(cfg.fallbackThresholdTokens) || 200000);
    cfgOverrides.value = JSON.stringify(cfg.modelOverrides || {}, null, 2);
    syncModeVisibility();
    syncPresetActiveState();
  }

  if (Array.isArray(cfgPresetCards)) {
    cfgPresetCards.forEach((btn) =>
      btn.addEventListener('click', () => applyPresetToForm(btn.dataset.preset))
    );
  }
  document.querySelectorAll('input[name="cfg-mode"]').forEach((r) =>
    r.addEventListener('change', syncPresetActiveState)
  );
  [cfgHandoffCompacted, cfgSeamlessMode, cfgAutoArchivePrev, cfgSubagentMode].forEach((el) => {
    if (el) el.addEventListener('change', syncPresetActiveState);
  });

  cfgModeSelect.addEventListener('change', syncModeVisibility);
  cfgSoftRatioRange.addEventListener('input', () => setRatioPair(cfgSoftRatioRange.value, cfgRatioNum.value, 'soft'));
  cfgSoftRatioNum.addEventListener('input', () => {
    const n = Number(cfgSoftRatioNum.value);
    if (n >= 15 && n <= 95) setRatioPair(n, cfgRatioNum.value, 'soft');
    else updateSettingsPreview();
  });
  cfgSoftRatioNum.addEventListener('change', () => setRatioPair(cfgSoftRatioNum.value, cfgRatioNum.value, 'soft'));

  cfgRatioRange.addEventListener('input', () => setRatioPair(cfgSoftRatioNum.value, cfgRatioRange.value, 'hard'));
  cfgRatioNum.addEventListener('input', () => {
    const n = Number(cfgRatioNum.value);
    if (n >= 20 && n <= 95) setRatioPair(cfgSoftRatioNum.value, n, 'hard');
    else updateSettingsPreview();
  });
  cfgRatioNum.addEventListener('change', () => setRatioPair(cfgSoftRatioNum.value, cfgRatioNum.value, 'hard'));
  cfgRatioChips.forEach((c) => c.addEventListener('click', () => setRatioPair(c.dataset.soft, c.dataset.hard)));

  cfgFixedSoftRange.addEventListener('input', () => setFixedPair(cfgFixedSoftRange.value, cfgFixedNum.value, 'soft'));
  cfgFixedSoftNum.addEventListener('input', () => {
    const n = Number(cfgFixedSoftNum.value);
    if (n >= 30000 && n <= 950000) setFixedPair(n, cfgFixedNum.value, 'soft');
    else updateSettingsPreview();
  });
  cfgFixedSoftNum.addEventListener('change', () => setFixedPair(cfgFixedSoftNum.value, cfgFixedNum.value, 'soft'));

  cfgFixedRange.addEventListener('input', () => setFixedPair(cfgFixedSoftNum.value, cfgFixedRange.value, 'hard'));
  cfgFixedNum.addEventListener('input', () => {
    const n = Number(cfgFixedNum.value);
    if (n >= 50000 && n <= 950000) setFixedPair(cfgFixedSoftNum.value, n, 'hard');
    else updateSettingsPreview();
  });
  cfgFixedNum.addEventListener('change', () => setFixedPair(cfgFixedSoftNum.value, cfgFixedNum.value, 'hard'));
  [cfgMinThreshold, cfgFallback, cfgOverrides].forEach((el) => el.addEventListener('input', updateSettingsPreview));

  async function loadConfig() {
    try {
      const cfg = await apiJson('/api/config');
      applyConfigToForm(cfg);
    } catch (err) {
      setStatus(cfgStatus, 'err', t('settings.loadErr', { err: err.message }));
    }
  }

  btnSaveConfig.addEventListener('click', async () => {
    let overrides;
    try {
      overrides = JSON.parse(cfgOverrides.value.trim() || '{}');
      if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new Error(t('settings.overridesObjectErr'));
      }
    } catch (err) {
      setStatus(cfgStatus, 'err', t('settings.jsonErr', { err: err.message }));
      return;
    }

    const modeRadio = document.querySelector('input[name="cfg-mode"]:checked');
    const hardPct = clampInt(cfgRatioNum.value, 20, 95, 90);
    const softPct = Math.min(hardPct, clampInt(cfgSoftRatioNum.value, 15, 95, 80));
    const fixedHard = clampInt(cfgFixedNum.value, 50000, 950000, 200000);
    const fixedSoft = Math.min(fixedHard, clampInt(cfgFixedSoftNum.value, 30000, 950000, 160000));
    const payload = {
      mode: modeRadio ? modeRadio.value : 'continue',
      thresholdMode: cfgModeSelect.value,
      softBudgetRatio: softPct / 100,
      budgetRatio: hardPct / 100,
      fixedSoftThresholdTokens: fixedSoft,
      fixedThresholdTokens: fixedHard,
      handoffOnCompacted: Boolean(cfgHandoffCompacted.checked),
      seamlessMode: Boolean(cfgSeamlessMode.checked),
      autoArchivePrevious: Boolean(cfgAutoArchivePrev.checked),
      subagentMode: cfgSubagentMode ? cfgSubagentMode.value : 'codex_relay',
      skipSubagents: cfgSubagentMode ? cfgSubagentMode.value === 'skip' : false,
      retriggerDeltaTokens: Math.max(1000, Math.round(Number(cfgRetrigger.value) || 30000)),
      minThresholdTokens: Math.max(10000, Math.round(Number(cfgMinThreshold.value) || 80000)),
      fallbackThresholdTokens: Math.max(10000, Math.round(Number(cfgFallback.value) || 200000)),
      modelOverrides: overrides,
    };

    btnSaveConfig.disabled = true;
    setStatus(cfgStatus, '', t('settings.saving'));
    try {
      const updated = await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      applyConfigToForm(updated);
      const savedText = t('settings.savedOk');
      setStatus(cfgStatus, 'ok', savedText);
      AH.lastJson = '';
      if (typeof AH.refresh === 'function') AH.refresh(true);
      if (typeof AH.loadPrompt === 'function') AH.loadPrompt(true);
      setTimeout(() => { if (cfgStatus.textContent === savedText) setStatus(cfgStatus, '', ''); }, 2500);
    } catch (err) {
      setStatus(cfgStatus, 'err', t('settings.saveErr', { err: err.message }));
    } finally {
      btnSaveConfig.disabled = false;
    }
  });

  AH.updateSettingsPreview = updateSettingsPreview;
  AH.applyConfigToForm = applyConfigToForm;
  AH.loadConfig = loadConfig;
})();
