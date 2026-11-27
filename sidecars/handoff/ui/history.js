(() => {
  const AH = window.__AH__;
  const { t, esc, fmtTok, apiJson, setStatus, copyPlainText, dom } = AH;
  const {
    btnRefreshChains,
    chainsListEl,
    histTargetEl,
    histSearchScopeEl,
    histTypesEl,
    histOrderEl,
    histQueryEl,
    btnHistSearch,
    btnHistChainDigests,
    btnHistTurns,
    btnHistDigest,
    histSearchStatus,
    histMatchesEl,
    histStartEl,
    histEndEl,
    histMaxCharsEl,
    histIncludeToolsEl,
    btnHistSlice,
    btnHistNext,
    histSliceStatus,
    histSliceOutEl,
  } = dom;

  let nextSliceStart = null;

  function populateTargetSelect(data) {
    const prevVal = histTargetEl.value;
    const opts = [];
    if (AH.conversationId) {
      opts.push({ value: `chain:${AH.conversationId}`, label: t('history.optChain') });
      opts.push({ value: AH.conversationId, label: t('history.optCurrent', { id: AH.conversationId.slice(0, 8) }) });
    }
    opts.push({ value: 'all', label: t('history.optAll') });

    const seenIds = new Set(AH.conversationId ? [AH.conversationId] : []);
    const addNode = (n) => {
      if (!n || !n.conversationId || seenIds.has(n.conversationId)) return;
      seenIds.add(n.conversationId);
      const tag = n.title || `#${n.generation ?? n.index ?? 0}`;
      opts.push({ value: n.conversationId, label: `${tag} (${n.conversationId.slice(0, 8)}…)` });
    };
    if (data?.currentChain?.chain) data.currentChain.chain.forEach(addNode);
    if (data?.allChains?.chains) data.allChains.chains.forEach((c) => c.nodes.forEach(addNode));

    histTargetEl.innerHTML = opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if (prevVal && histTargetEl.querySelector(`option[value="${prevVal}"]`)) {
      histTargetEl.value = prevVal;
    }
  }

  function renderChainNodes(nodes) {
    return nodes.map((n) => {
      const genNum = n.generation ?? n.index ?? 0;
      const title = n.title || t('history.genDefaultTitle', { n: genNum });
      const curTag = n.isCurrent ? `<span class="badge">${esc(t('history.badgeCurrent'))}</span>` : '';
      const digestTag = n.digestExists
        ? `<span class="badge digest">${esc(t('history.badgeDigest'))}</span>`
        : n.summaryExists
          ? `<span class="badge">${esc(t('history.badgeSummary'))}</span>`
          : '';
      const trTag = n.transcriptExists
        ? `<span class="badge info">${esc(t('history.badgeHasLog'))}</span>`
        : `<span class="badge warn">${esc(t('history.badgeNoLog'))}</span>`;
      const seedTag = n.seedTokens
        ? `<span class="badge info">${esc(t('history.badgeSeed', { tok: fmtTok(n.seedTokens) }))}</span>`
        : '';
      let cacheRelayTag = '';
      if (n.modelInherited === false) {
        cacheRelayTag = `<span class="badge warn">${esc(t('history.badgeModelFallbackCold'))}</span>`;
      } else if (n.cacheWarmAtHandoff && n.modelInherited !== false) {
        cacheRelayTag = `<span class="badge warm">${esc(t('history.badgeWarmRelay'))}</span>`;
      }
      const statStr = n.stats?.totalLines
        ? t('history.statFmt', { lines: n.stats.totalLines, turns: n.stats.userTurnCount || 0 })
        : '';
      const timeStr = n.handoffAt || n.createdAt
        ? new Date(n.handoffAt || n.createdAt).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      return `
        <div class="chain-node">
          <div class="chain-node-top">
            <span><strong>#${genNum}</strong> ${esc(title)} ${curTag} ${digestTag} ${trTag} ${seedTag} ${cacheRelayTag}</span>
            <div class="chain-node-actions">
              <button type="button" class="mini-btn" data-copy-link="[${esc(title)}](${esc(n.url)})">${esc(t('history.actCopy'))}</button>
              <button type="button" class="mini-btn" data-view-digest="${esc(n.conversationId)}">${esc(t('history.actDigest'))}</button>
              <button type="button" class="mini-btn" data-view-turns="${esc(n.conversationId)}">${esc(t('history.actTimeline'))}</button>
              <button type="button" class="mini-btn" data-pick-conv="${esc(n.conversationId)}">${esc(t('history.actSlice'))}</button>
            </div>
          </div>
          <div class="chain-node-meta">
            <span class="num">${esc(n.conversationId.slice(0, 13))}…</span>
            ${n.model ? `<span>${esc(n.model)}</span>` : ''}
            ${statStr ? `<span>${esc(statStr)}</span>` : ''}
            ${timeStr ? `<span>${esc(timeStr)}</span>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  async function loadChains(preselectId = '') {
    try {
      const qs = new URLSearchParams({ conversationId: AH.conversationId });
      const data = await apiJson(`/api/chains?${qs}`);
      populateTargetSelect(data);
      if (preselectId && histTargetEl.querySelector(`option[value="${preselectId}"]`)) {
        histTargetEl.value = preselectId;
      }

      const blocks = [];
      if (data.currentChain && data.currentChain.chainLength > 0) {
        blocks.push(`
          <div class="chain-card">
            <div class="chain-card-head">
              <span>${esc(t('history.curChainTitle', { n: data.currentChain.chainLength }))}</span>
              <button type="button" class="mini-btn" data-chain-digests="${esc(data.currentChain.rootId)}">${esc(t('history.overviewBtn'))}</button>
            </div>
            ${renderChainNodes(data.currentChain.chain)}
          </div>`);
      }

      const otherChains = (data.allChains?.chains || []).filter(
        (c) => !data.currentChain || c.rootId !== data.currentChain.rootId
      );
      const otherMainChains = otherChains.filter((c) => c.kind !== 'subagent');
      const otherSubagentChains = otherChains.filter((c) => c.kind === 'subagent');

      const renderChainCard = (c) => {
        const ownerBadge = c.kind === 'subagent' && c.ownerConversationId
          ? `<span class="chain-kind-badge">${esc(t('history.subagentOwnerBadge', { id: c.ownerConversationId.slice(0, 8) }))}</span>`
          : '';
        return `
          <div class="chain-card">
            <div class="chain-card-head">
              <span>${esc(c.rootTitle)} ${ownerBadge}</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span class="dim">${esc(t('history.genCountFmt', { n: c.length }))}</span>
                <button type="button" class="mini-btn" data-chain-digests="${esc(c.rootId)}">${esc(t('history.overviewBtn'))}</button>
              </div>
            </div>
            ${renderChainNodes(c.nodes)}
          </div>`;
      };

      otherMainChains.forEach((c) => blocks.push(renderChainCard(c)));
      if (otherSubagentChains.length > 0) {
        blocks.push(`
          <details class="subagent-chains">
            <summary>${esc(t('history.subagentChainsTitle', { n: otherSubagentChains.length }))}</summary>
            ${otherSubagentChains.map(renderChainCard).join('')}
          </details>`);
      }

      if (!blocks.length) {
        chainsListEl.innerHTML = `<p class="dim" style="font-size:12px">${esc(t('history.noChains'))}</p>`;
      } else {
        chainsListEl.innerHTML = blocks.join('');
      }

      chainsListEl.querySelectorAll('[data-copy-link]').forEach((b) => {
        b.addEventListener('click', () => copyPlainText(b.dataset.copyLink, b, t('history.actCopy')));
      });
      chainsListEl.querySelectorAll('[data-chain-digests]').forEach((b) => {
        b.addEventListener('click', () => runTimeline('chain', 'digests', b.dataset.chainDigests));
      });
      chainsListEl.querySelectorAll('[data-view-digest]').forEach((b) => {
        b.addEventListener('click', () => {
          const cid = b.dataset.viewDigest;
          if (histTargetEl.querySelector(`option[value="${cid}"]`)) histTargetEl.value = cid;
          runTimeline('single', 'digest', cid);
        });
      });
      chainsListEl.querySelectorAll('[data-view-turns]').forEach((b) => {
        b.addEventListener('click', () => {
          const cid = b.dataset.viewTurns;
          if (histTargetEl.querySelector(`option[value="${cid}"]`)) histTargetEl.value = cid;
          runTimeline('single', 'turns', cid);
        });
      });
      chainsListEl.querySelectorAll('[data-pick-conv]').forEach((b) => {
        b.addEventListener('click', () => {
          const cid = b.dataset.pickConv;
          if (histTargetEl.querySelector(`option[value="${cid}"]`)) {
            histTargetEl.value = cid;
          }
          histStartEl.value = '1';
          histEndEl.value = '15';
          runSlice(cid);
        });
      });
    } catch (err) {
      chainsListEl.innerHTML = `<p class="status-msg err">${esc(t('history.loadChainsErr', { err: err.message }))}</p>`;
    }
  }

  function resolveSingleConvId(explicitId = '') {
    let target = explicitId || histTargetEl.value;
    if (target.startsWith('chain:')) target = target.slice(6);
    if (!target || target === 'all') return AH.conversationId || '';
    return target;
  }

  async function runTimeline(scope = 'chain', mode = 'digests', explicitConvId = '') {
    const cid = resolveSingleConvId(explicitConvId);
    if (!cid) {
      setStatus(histSliceStatus, 'err', t('history.selectConvErr'));
      return;
    }
    setStatus(histSliceStatus, '', t('history.loadingTimeline'));
    btnHistNext.classList.add('hidden');
    nextSliceStart = null;
    try {
      const qs = new URLSearchParams({
        conversationId: cid,
        scope,
        mode,
        maxChars: histMaxCharsEl.value || '8000',
      });
      const res = await apiJson(`/api/history/timeline?${qs}`);
      if (mode === 'turns' && Array.isArray(res.items) && res.items.length > 0) {
        setStatus(histSearchStatus, 'ok', t('history.loadedMilestones', { n: res.items.length }));
        histMatchesEl.innerHTML = res.items.map((item) => `
          <div class="match-item" data-m-conv="${esc(cid)}" data-m-line="${esc(item.line)}">
            <div class="match-meta">
              <span>L${esc(item.line)} · ${esc(item.type)}</span>
              <span>${esc((item.createdAt || '').slice(11, 19))}</span>
            </div>
            <div class="match-excerpt">${esc(item.preview)}</div>
          </div>`).join('');
        histMatchesEl.querySelectorAll('.match-item').forEach((el) => {
          el.addEventListener('click', () => {
            const lineNum = Math.max(1, Number(el.dataset.mLine) || 1);
            histStartEl.value = String(Math.max(1, lineNum - 1));
            histEndEl.value = String(lineNum + 6);
            runSlice(el.dataset.mConv);
          });
        });
      }
      setStatus(histSliceStatus, 'ok', t('history.loadedTimeline', { chars: (res.text || '').length }));
      histSliceOutEl.textContent = res.text || t('history.emptyContent');
      histSliceOutEl.classList.remove('hidden');
    } catch (err) {
      setStatus(histSliceStatus, 'err', t('history.readErr', { err: err.message }));
    }
  }

  async function runHistorySearch() {
    const query = histQueryEl.value.trim();
    if (!query) {
      setStatus(histSearchStatus, 'err', t('history.enterQueryErr'));
      return;
    }
    const target = histTargetEl.value;
    let scope = 'single';
    let convId = target;
    if (target === 'all') {
      scope = 'all';
      convId = '';
    } else if (target.startsWith('chain:')) {
      scope = 'chain';
      convId = target.slice(6);
    }

    setStatus(histSearchStatus, '', t('history.searching'));
    histMatchesEl.innerHTML = '';
    try {
      const qs = new URLSearchParams({
        conversationId: convId,
        query,
        scope,
        searchScope: histSearchScopeEl.value || 'all',
        types: histTypesEl.value || '',
        order: histOrderEl.value || 'relevance',
      });
      const res = await apiJson(`/api/history/search?${qs}`);
      const matches = res.matches || [];
      if (!matches.length) {
        setStatus(histSearchStatus, '', t('history.noMatches', { engine: res.engine || 'index' }));
        return;
      }
      const engineLabel = res.engine === 'sqlite-fts5' ? t('history.engineFts5') : t('history.engineStream');
      setStatus(
        histSearchStatus,
        'ok',
        t('history.matchSummary', { total: res.totalMatches ?? matches.length, shown: matches.length, engine: engineLabel })
      );
      histMatchesEl.innerHTML = matches.map((m) => {
        const badge = m.docKind === 'digest' ? t('history.badgeDigest') : m.docKind === 'summary' ? t('history.badgeSummary') : m.type;
        const sec = m.section && (m.docKind === 'digest' || m.docKind === 'summary') ? ` · ${m.section}` : '';
        return `
        <div class="match-item" data-m-conv="${esc(m.conversationId || convId)}" data-m-line="${esc(m.line)}" data-m-kind="${esc(m.docKind || '')}">
          <div class="match-meta">
            <span>${m.title ? `${esc(m.title)} · ` : ''}${esc(badge)}${esc(sec)} · L${esc(m.line)}</span>
            <span>${esc((m.conversationId || convId).slice(0, 8))}</span>
          </div>
          <div class="match-excerpt">${esc(m.excerpt)}</div>
        </div>`;
      }).join('');
      histMatchesEl.querySelectorAll('.match-item').forEach((el) => {
        el.addEventListener('click', () => {
          const cid = el.dataset.mConv;
          const kind = el.dataset.mKind;
          if (histTargetEl.querySelector(`option[value="${cid}"]`)) histTargetEl.value = cid;
          if (kind === 'digest' || kind === 'summary') {
            runTimeline('single', 'digest', cid);
            return;
          }
          const lineNum = Math.max(1, Number(el.dataset.mLine) || 1);
          histStartEl.value = String(Math.max(1, lineNum - 2));
          histEndEl.value = String(lineNum + 4);
          runSlice(cid);
        });
      });
    } catch (err) {
      setStatus(histSearchStatus, 'err', t('history.searchErr', { err: err.message }));
    }
  }

  async function runSlice(explicitConvId = '') {
    let target = explicitConvId || histTargetEl.value;
    if (target === 'all') {
      setStatus(histSliceStatus, 'err', t('history.selectSingleErr'));
      return;
    }
    if (target.startsWith('chain:')) target = target.slice(6);
    if (!target) {
      setStatus(histSliceStatus, 'err', t('history.missingConvErr'));
      return;
    }

    setStatus(histSliceStatus, '', t('history.slicing'));
    try {
      const qs = new URLSearchParams({
        conversationId: target,
        startLine: histStartEl.value || '1',
        endLine: histEndEl.value || '',
        maxChars: histMaxCharsEl.value || '4000',
        includeTools: histIncludeToolsEl.value || 'summary',
      });
      const res = await apiJson(`/api/history/slice?${qs}`);
      if (!res.exists) {
        setStatus(histSliceStatus, 'err', t('history.noTranscript'));
        histSliceOutEl.classList.add('hidden');
        btnHistNext.classList.add('hidden');
        return;
      }
      nextSliceStart = res.hasMore && res.nextStartLine ? res.nextStartLine : null;
      btnHistNext.classList.toggle('hidden', !nextSliceStart);
      setStatus(
        histSliceStatus,
        'ok',
        t('history.sliceDone', {
          chars: res.charCount,
          tools: res.toolsMode || 'summary',
          skipped: res.skippedToolLines,
          more: res.hasMore ? t('history.sliceMore') : '',
        })
      );
      histSliceOutEl.textContent = res.text || t('history.sliceEmpty');
      histSliceOutEl.classList.remove('hidden');
    } catch (err) {
      setStatus(histSliceStatus, 'err', t('history.sliceErr', { err: err.message }));
    }
  }

  btnRefreshChains.addEventListener('click', () => loadChains());
  btnHistSearch.addEventListener('click', runHistorySearch);
  btnHistChainDigests.addEventListener('click', () => runTimeline('chain', 'digests'));
  btnHistTurns.addEventListener('click', () => runTimeline('single', 'turns'));
  btnHistDigest.addEventListener('click', () => runTimeline('single', 'digest'));
  histQueryEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') runHistorySearch(); });
  btnHistSlice.addEventListener('click', () => runSlice());
  btnHistNext.addEventListener('click', () => {
    if (!nextSliceStart) return;
    const span = Math.max(5, (Number(histEndEl.value) || 15) - (Number(histStartEl.value) || 1));
    histStartEl.value = String(nextSliceStart);
    histEndEl.value = String(nextSliceStart + span);
    runSlice();
  });

  AH.loadChains = loadChains;
})();
