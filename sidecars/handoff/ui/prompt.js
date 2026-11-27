(() => {
  const AH = window.__AH__;
  const { t, esc, apiJson, setStatus, dom } = AH;
  const {
    promptConvSelect,
    promptConvScope,
    promptConvHint,
    promptGlobalSelect,
    promptEditSelect,
    promptBadge,
    promptPathHint,
    promptNameInput,
    promptDescInput,
    promptEditor,
    btnClonePrompt,
    btnDeletePrompt,
    btnSavePrompt,
    btnApplyConv,
    btnApplyGlobal,
    btnResetPrompt,
    promptStatus,
  } = dom;

  let editingTemplateId = '';
  let isDraftNewTemplate = false;

  function buildTemplateOptionGroups(templates) {
    const builtins = (templates || []).filter((tpl) => tpl.builtin);
    const customs = (templates || []).filter((tpl) => !tpl.builtin);
    let html = '';
    if (builtins.length) {
      html += `<optgroup label="${esc(t('prompt.groupBuiltins'))}">${builtins.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}</optgroup>`;
    }
    if (customs.length) {
      html += `<optgroup label="${esc(t('prompt.groupCustoms'))}">${customs.map((tpl) => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}</optgroup>`;
    }
    return html;
  }

  function renderPromptEditorSelection(tpl) {
    if (!tpl) return;
    isDraftNewTemplate = false;
    editingTemplateId = tpl.id;
    const isBuiltin = Boolean(tpl.builtin);
    promptBadge.textContent = isBuiltin ? t('prompt.badgeBuiltin') : t('prompt.badgeCustom');
    promptBadge.className = isBuiltin ? 'badge' : 'badge info';
    promptBadge.title = tpl.path || '';
    promptPathHint.textContent = tpl.path
      ? `${isBuiltin ? t('prompt.pathReadonly') : t('prompt.pathUser')} · ${tpl.path.split(/[/\\]/).slice(-2).join('/')}`
      : '';
    promptNameInput.value = tpl.name || '';
    promptDescInput.value = tpl.description || '';
    promptNameInput.readOnly = isBuiltin;
    promptDescInput.readOnly = isBuiltin;
    promptEditor.value = tpl.content || '';
    btnSavePrompt.textContent = isBuiltin ? t('prompt.saveAsCopyBtn') : t('prompt.saveChangesBtn');
    btnDeletePrompt.disabled = isBuiltin;
    btnApplyConv.disabled = !AH.conversationId;
  }

  function applyPromptInfo(info, keepEditorSelection = false) {
    AH.loadedPromptInfo = info;
    const templates = Array.isArray(info?.templates) ? info.templates : [];
    const groupsHtml = buildTemplateOptionGroups(templates);

    const globalId = info?.globalTemplateId || 'default';
    const globalTpl = templates.find((tpl) => tpl.id === globalId) || templates[0];
    promptGlobalSelect.innerHTML = groupsHtml;
    if (globalTpl) promptGlobalSelect.value = globalTpl.id;

    const convBoundId = info?.conversationTemplateId || '';
    const globalName = globalTpl ? globalTpl.name : 'Default';
    promptConvSelect.innerHTML = `<option value="">${esc(t('prompt.followGlobal', { name: globalName }))}</option>${groupsHtml}`;
    promptConvSelect.disabled = !AH.conversationId;
    if (AH.conversationId && convBoundId) {
      promptConvSelect.value = convBoundId;
    } else {
      promptConvSelect.value = '';
    }

    const scope = info?.scope || 'default';
    if (!AH.conversationId) {
      promptConvScope.textContent = t('prompt.scopeNoConv');
      promptConvScope.className = 'badge';
      promptConvHint.textContent = t('prompt.hintNoConv');
    } else if (scope === 'conversation') {
      promptConvScope.textContent = t('prompt.scopeConv');
      promptConvScope.className = 'badge info';
      promptConvHint.textContent = t('prompt.hintConv');
    } else if (scope === 'chain') {
      promptConvScope.textContent = t('prompt.scopeChain');
      promptConvScope.className = 'badge info';
      promptConvHint.textContent = t('prompt.hintChain', { id: String(info?.inheritedFrom || '').slice(0, 8) });
    } else if (scope === 'seamless') {
      promptConvScope.textContent = t('prompt.scopeSeamless');
      promptConvScope.className = 'badge info';
      promptConvHint.textContent = t('prompt.hintSeamless');
    } else {
      promptConvScope.textContent = t('prompt.scopeGlobal');
      promptConvScope.className = 'badge';
      promptConvHint.textContent = t('prompt.hintGlobal');
    }

    promptEditSelect.innerHTML = groupsHtml;
    const targetEditId = keepEditorSelection && editingTemplateId ? editingTemplateId : info?.id;
    const selected = templates.find((tpl) => tpl.id === targetEditId) || templates.find((tpl) => tpl.id === info?.id) || templates[0];
    if (selected) {
      promptEditSelect.value = selected.id;
      renderPromptEditorSelection(selected);
    }
    btnResetPrompt.disabled = globalId === 'default' && !convBoundId;
  }

  async function loadPrompt(keepEditorSelection = false) {
    try {
      const qs = new URLSearchParams(AH.conversationId ? { conversationId: AH.conversationId } : {});
      const info = await apiJson(`/api/prompt${qs.toString() ? `?${qs}` : ''}`);
      applyPromptInfo(info, keepEditorSelection);
    } catch (err) {
      setStatus(promptStatus, 'err', t('prompt.loadErr', { err: err.message }));
    }
  }

  promptEditSelect.addEventListener('change', () => {
    const templates = AH.loadedPromptInfo?.templates || [];
    const found = templates.find((tpl) => tpl.id === promptEditSelect.value);
    if (found) renderPromptEditorSelection(found);
  });

  btnClonePrompt.addEventListener('click', () => {
    const baseName = promptNameInput.value.trim() || t('prompt.cloneDefaultName');
    const suffix = t('prompt.cloneSuffix');
    isDraftNewTemplate = true;
    editingTemplateId = '';
    promptBadge.textContent = t('prompt.cloneBadge');
    promptBadge.className = 'badge warn';
    promptPathHint.textContent = t('prompt.clonePathHint');
    promptNameInput.readOnly = false;
    promptDescInput.readOnly = false;
    promptNameInput.value = baseName.endsWith(suffix) ? baseName : `${baseName} (${suffix})`;
    promptDescInput.value = promptDescInput.value.trim() || t('prompt.cloneDescDefault');
    btnSavePrompt.textContent = t('prompt.cloneSaveBtn');
    btnDeletePrompt.disabled = true;
    promptNameInput.focus();
  });

  async function selectTemplateScope(scope, templateId, okText) {
    setStatus(promptStatus, '', t('prompt.switching'));
    try {
      const updated = await apiJson('/api/prompt/select', {
        method: 'POST',
        body: JSON.stringify({ scope, templateId, conversationId: AH.conversationId }),
      });
      applyPromptInfo(updated, true);
      setStatus(promptStatus, 'ok', okText);
      setTimeout(() => { if (promptStatus.textContent === okText) setStatus(promptStatus, '', ''); }, 2200);
    } catch (err) {
      setStatus(promptStatus, 'err', t('prompt.switchErr', { err: err.message }));
    }
  }

  promptConvSelect.addEventListener('change', () => {
    const val = promptConvSelect.value;
    const msg = val ? t('prompt.boundChainOk') : t('prompt.unboundChainOk');
    selectTemplateScope('conversation', val, msg);
  });

  promptGlobalSelect.addEventListener('change', () => {
    selectTemplateScope('global', promptGlobalSelect.value, t('prompt.updatedGlobalOk'));
  });

  async function saveEditorTemplate({ setAsGlobal = false, setForConversation = false } = {}) {
    const content = promptEditor.value;
    if (!content.trim()) {
      setStatus(promptStatus, 'err', t('prompt.emptyContentErr'));
      return;
    }
    const templates = AH.loadedPromptInfo?.templates || [];
    const currentTpl = templates.find((tpl) => tpl.id === editingTemplateId);
    const isCreatingCopy = isDraftNewTemplate || !currentTpl || currentTpl.builtin;

    let name = promptNameInput.value.trim();
    if (isCreatingCopy && (!name || (currentTpl && currentTpl.builtin && name === currentTpl.name))) {
      name = `${currentTpl?.name || t('prompt.cloneDefaultName')} (${t('prompt.customSuffix')})`;
    }

    btnSavePrompt.disabled = true;
    setStatus(promptStatus, '', t('settings.saving'));
    try {
      const updated = await apiJson('/api/prompt', {
        method: 'POST',
        body: JSON.stringify({
          id: isCreatingCopy ? '' : currentTpl.id,
          name,
          description: promptDescInput.value.trim(),
          content,
          setAsGlobal,
          conversationId: AH.conversationId,
          setForConversation,
        }),
      });
      editingTemplateId = updated.savedId || updated.id;
      applyPromptInfo(updated, true);
      const savedText = t('prompt.savedOk');
      setStatus(promptStatus, 'ok', savedText);
      setTimeout(() => { if (promptStatus.textContent === savedText) setStatus(promptStatus, '', ''); }, 2500);
    } catch (err) {
      setStatus(promptStatus, 'err', t('prompt.saveErr', { err: err.message }));
    } finally {
      btnSavePrompt.disabled = false;
    }
  }

  btnSavePrompt.addEventListener('click', () => saveEditorTemplate());

  function hasUnsavedEditorChanges(currentTpl) {
    if (isDraftNewTemplate) return true;
    if (!currentTpl) return false;
    if (promptEditor.value !== (currentTpl.content || '')) return true;
    if (!currentTpl.builtin) {
      if (promptNameInput.value.trim() !== (currentTpl.name || '')) return true;
      if (promptDescInput.value.trim() !== (currentTpl.description || '')) return true;
    }
    return false;
  }

  btnApplyConv.addEventListener('click', async () => {
    if (!AH.conversationId) return;
    const templates = AH.loadedPromptInfo?.templates || [];
    const currentTpl = templates.find((tpl) => tpl.id === editingTemplateId);
    if (hasUnsavedEditorChanges(currentTpl)) {
      await saveEditorTemplate({ setForConversation: true });
    } else if (editingTemplateId) {
      await selectTemplateScope('conversation', editingTemplateId, t('prompt.boundChainOk'));
    }
  });

  btnApplyGlobal.addEventListener('click', async () => {
    const templates = AH.loadedPromptInfo?.templates || [];
    const currentTpl = templates.find((tpl) => tpl.id === editingTemplateId);
    if (hasUnsavedEditorChanges(currentTpl)) {
      await saveEditorTemplate({ setAsGlobal: true });
    } else if (editingTemplateId) {
      await selectTemplateScope('global', editingTemplateId, t('prompt.updatedGlobalOk'));
    }
  });

  btnDeletePrompt.addEventListener('click', async () => {
    if (!editingTemplateId) return;
    btnDeletePrompt.disabled = true;
    setStatus(promptStatus, '', t('prompt.deleting'));
    try {
      const updated = await apiJson('/api/prompt/delete', {
        method: 'POST',
        body: JSON.stringify({ id: editingTemplateId, conversationId: AH.conversationId }),
      });
      editingTemplateId = updated.id;
      applyPromptInfo(updated, false);
      const okText = t('prompt.deletedOk');
      setStatus(promptStatus, 'ok', okText);
      setTimeout(() => { if (promptStatus.textContent === okText) setStatus(promptStatus, '', ''); }, 2200);
    } catch (err) {
      setStatus(promptStatus, 'err', t('prompt.deleteErr', { err: err.message }));
      btnDeletePrompt.disabled = false;
    }
  });

  btnResetPrompt.addEventListener('click', async () => {
    btnResetPrompt.disabled = true;
    setStatus(promptStatus, '', t('prompt.resetting'));
    try {
      if (
        AH.conversationId &&
        (AH.loadedPromptInfo?.conversationTemplateId ||
          AH.loadedPromptInfo?.scope === 'conversation' ||
          AH.loadedPromptInfo?.scope === 'chain')
      ) {
        await apiJson('/api/prompt/select', {
          method: 'POST',
          body: JSON.stringify({ scope: 'conversation', templateId: '', conversationId: AH.conversationId }),
        });
      }
      const updated = await apiJson('/api/prompt/select', {
        method: 'POST',
        body: JSON.stringify({ scope: 'global', templateId: 'default', conversationId: AH.conversationId }),
      });
      editingTemplateId = 'default';
      applyPromptInfo(updated, true);
      const okText = t('prompt.resetOk');
      setStatus(promptStatus, 'ok', okText);
      setTimeout(() => { if (promptStatus.textContent === okText) setStatus(promptStatus, '', ''); }, 2500);
    } catch (err) {
      setStatus(promptStatus, 'err', t('prompt.resetErr', { err: err.message }));
      btnResetPrompt.disabled = false;
    }
  });

  AH.applyPromptInfo = applyPromptInfo;
  AH.loadPrompt = loadPrompt;
})();
