import { bootSession } from './session.js';

if (await bootSession()) (() => {
  'use strict';
  const $ = (selector) => document.querySelector(selector);
  const state = { tenders: [], current: null, lastFocus: null, lastFocusTenderId: null };
  const statuses = ['NEW', 'REVIEW', 'INTERESTED', 'HOLD', 'PARTICIPATING', 'EXCLUDED', 'COMPLETED'];
  const api = async (path, options = {}) => {
    const response = await fetch(`/api${path}`, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
    const payload = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(payload?.error || `요청 처리에 실패했습니다 (${response.status}).`);
    return payload;
  };
  const escapeHtml = (value = '') => String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]);
  const formatNumber = (value) => value == null || value === '' || !Number.isFinite(Number(value)) ? '—' : new Intl.NumberFormat('ko-KR').format(Number(value));
  const formatMoney = (value) => value == null || !Number.isFinite(Number(value)) ? '금액 미기재' : `${formatNumber(value)}원`;
  const formatDate = (value) => value && Number.isFinite(new Date(value).getTime()) ? new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : '미정';
  const safeSourceUrl = (value) => {
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  };
  const toast = (message, error = false) => { const el = $('#toast'); el.textContent = message; el.className = `toast show${error ? ' error' : ''}`; window.clearTimeout(toast.timer); toast.timer = window.setTimeout(() => el.className = 'toast', 4200); };
  const statusLabel = (status) => ({ NEW: '신규', REVIEW: '검토', INTERESTED: '관심', HOLD: '보류', PARTICIPATING: '참여', EXCLUDED: '제외', COMPLETED: '완료' }[status] || status);
  const priorityLabel = (priority) => ({ MUST_REVIEW: '반드시 검토', RECOMMENDED: '추천', ADDITIONAL_REVIEW: '추가 검토', EXCLUDED: '제외' }[priority] || priority);
  const factorLabel = (label) => ({
    'Keyword fit': '키워드 적합도',
    'Region fit': '지역 적합도',
    'Amount fit': '금액 적합도',
    'Deadline readiness': '마감 준비도',
    'Past-performance fit': '수행실적 적합도',
    'Competition signal': '경쟁 신호',
  }[label] || label);
  const factorReason = (reason) => ({
    'Approved capabilities match tender text.': '승인된 회사 역량 키워드가 공고와 일치합니다.',
    'No evidenced keyword match.': '근거가 확인된 키워드 일치가 없습니다.',
    'Company region can serve the tender.': '회사의 수행 가능 지역과 일치합니다.',
    'No evidenced region fit.': '근거가 확인된 지역 적합성이 없습니다.',
    'Amount is in the preferred range.': '선호 금액 범위 안입니다.',
    'Amount is near the preferred range.': '선호 금액 범위에 가깝습니다.',
    'No evidenced amount fit.': '근거가 확인된 금액 적합성이 없습니다.',
    'Preparation time meets the minimum.': '최소 준비 기간을 충족합니다.',
    'Preparation time is below the minimum.': '최소 준비 기간보다 짧습니다.',
    'No evidenced deadline readiness.': '마감 준비도 근거가 없습니다.',
    'Past performance meets the requirement.': '수행실적 요건을 충족합니다.',
    'Some past performance exists but does not meet the requirement.': '수행실적은 있으나 요구 기준에 미달합니다.',
    'No evidenced past-performance fit.': '수행실적 적합 근거가 없습니다.',
    'Provided competition signal is favorable.': '제공된 경쟁 신호가 유리합니다.',
    'Provided competition signal is moderate.': '제공된 경쟁 신호가 보통입니다.',
    'Competition signal is unavailable or unfavorable.': '경쟁 신호가 없거나 불리합니다.',
  }[reason] || reason);
  const renderDashboard = ({ metrics = {}, dailyBrief, prioritizedNotices = [], sourceHealth, sourceImpact, sourceAsOf, asOf, todayLabel, dataMode, provenance }) => {
    $('#kpiNew').textContent = formatNumber(metrics.todayNew); $('#kpiUrgent').textContent = formatNumber(metrics.urgentDeadlines);
    $('#kpiUndecided').textContent = formatNumber(metrics.undecided); $('#kpiInterested').textContent = formatNumber(metrics.interestedParticipating); $('#kpiExcluded').textContent = formatNumber(metrics.excluded);
    $('#dailyBrief').textContent = dailyBrief || '원문 공고와 근거를 함께 검토해 결정하세요.';
    $('#noticeList').innerHTML = prioritizedNotices.length ? prioritizedNotices.map((notice) => `<li><button class="row-action" type="button" data-priority-id="${escapeHtml(notice.id)}">${escapeHtml(notice.title)} · ${escapeHtml(notice.score)}점</button></li>`).join('') : '<li>현재 우선 알림이 없습니다.</li>';
    const health = sourceHealth && typeof sourceHealth === 'object' ? sourceHealth.status : sourceHealth || sourceImpact?.status || '확인 중';
    const healthLabel = ({ FAILED: '수집 실패', EMPTY: '수집 항목 없음', STALE: '수집 정보 오래됨', SUCCEEDED: '수집 성공' }[health] || health);
    const live = dataMode === 'LIVE';
    $('#sourceHealth').textContent = healthLabel; $('#mobileHealth').textContent = `소스 ${healthLabel}`;
    $('#todayText').textContent = todayLabel || (live ? '수집 시각과 공고 원천 시각은 별도입니다.' : '합성 데이터 기준');
    const sourceRange = sourceAsOf?.known
      ? `서버 응답: ${formatDate(asOf)} · 공고 원천: ${formatDate(sourceAsOf.oldest)} ~ ${formatDate(sourceAsOf.newest)}`
      : `서버 응답: ${formatDate(asOf)} · 공고 원천 시각 미기재`;
    $('#sourceTiming').textContent = sourceRange;
    $('#dataProvenance').textContent = live
      ? '공공데이터포털 API 수집 데이터 · 현재 수집 범위의 표본이며 실시간 전체 공고를 의미하지 않습니다.'
      : dataMode === 'SYNTHETIC' ? 'SYNTHETIC DATA · 모든 수치와 공고는 내부 데모용 합성 데이터이며 공식 실시간 정보가 아닙니다.'
        : '데이터 출처 확인 실패';
    if (health === 'FAILED' || health === 'EMPTY' || health === 'STALE') $('#dataProvenance').textContent += ` · ${healthLabel}`;
  };
  const renderTenders = ({ items = [], pagination = {} }) => {
    state.tenders = items; $('#resultCount').textContent = `${formatNumber(pagination.total ?? items.length)}건`; $('#tableState').textContent = items.length ? '' : '조건에 맞는 공고가 없습니다.';
    $('#tenderRows').innerHTML = items.map((tender) => `<tr><td><div class="tender-title">${escapeHtml(tender.title)}</div><div class="tender-org">${escapeHtml(tender.agency || '')}</div></td><td>${formatDate(tender.deadline)}</td><td>${formatMoney(tender.amount)}</td><td class="score">${tender.recommendation?.score == null ? '평가 대기' : `${escapeHtml(tender.recommendation.score)}점`}</td><td><span class="status-pill ${escapeHtml(tender.status)}">${escapeHtml(statusLabel(tender.status))}</span></td><td><button class="row-action" type="button" data-detail-id="${escapeHtml(tender.id)}">상세</button></td></tr>`).join('');
  };
  const loadTenders = async () => {
    const query = new URLSearchParams(new FormData($('#filterForm'))); for (const [key, value] of [...query]) if (!String(value).trim()) query.delete(key); if (!query.get('sort')) query.set('sort', 'score'); $('#tableState').textContent = '공고 목록을 불러오는 중입니다.';
    try { renderTenders(await api(`/tenders?${query}`)); } catch (error) { $('#tableState').textContent = error.message; toast(error.message, true); }
  };
  const renderAnalysisItems = (label, entries = []) => `<h4>${escapeHtml(label)}</h4><ul>${entries.map((entry) => `<li>${escapeHtml(entry.value || 'UNKNOWN')}${entry.reason ? ` — ${escapeHtml(entry.reason)}` : ''} ${entry.citations?.length ? `<small>[${escapeHtml(entry.citations.map((cite) => cite.field).join(', '))}]</small>` : ''}</li>`).join('')}</ul>`;
  const renderAnalysis = (analysis) => {
    if (analysis.status !== 'DRAFT') return `<p>${escapeHtml(analysis.reason || '분석을 사용할 수 없습니다.')}</p>`;
    return `${renderAnalysisItems('요약', analysis.summary)}${renderAnalysisItems('참여 조건', analysis.participationConditions)}${renderAnalysisItems('제출 서류', analysis.submissionDocuments)}${renderAnalysisItems('위험', analysis.risks)}${renderAnalysisItems('일정', analysis.schedule)}<p>안전: ${analysis.safety?.injectionDetected ? '의심 지시문 제외됨' : '로컬 allowlist 기반'}</p>`;
  };
  const renderDetail = (tender) => {
    $('#drawerTitle').textContent = tender.title || '공고 상세';
    const factors = tender.recommendation?.factors || []; const choices = tender.allowedTransitions || [];
    const isLive = tender.dataMode === 'LIVE';
    const isSynthetic = tender.dataMode === 'SYNTHETIC';
    const provenanceTitle = isLive ? 'OFFICIAL DATA SAMPLE' : isSynthetic ? 'SYNTHETIC DATA' : 'DATA SOURCE UNCONFIRMED';
    const provenanceText = isLive ? '공공데이터포털 API 수집 표본입니다. 전체 공고와 최신성은 원문으로 확인하세요.' : isSynthetic ? '실시간 공식 데이터가 아닌 내부 fixture입니다.' : '데이터 출처를 확인할 수 없습니다.';
    $('#drawerContent').innerHTML = `
      <section class="drawer-section"><p class="provenance"><strong>${provenanceTitle}</strong><br>${provenanceText}</p><dl class="metadata"><dt>발주기관</dt><dd>${escapeHtml(tender.agency || '미기재')}</dd><dt>공고번호</dt><dd>${escapeHtml(tender.noticeNumber || '미기재')}</dd><dt>마감</dt><dd>${formatDate(tender.deadline)}</dd><dt>예산</dt><dd>${formatMoney(tender.amount)}</dd><dt>분류 · 지역</dt><dd>${escapeHtml(tender.category || '미분류')} · ${escapeHtml(tender.region || '미기재')}</dd>${isLive ? `<dt>수집 시각</dt><dd>${formatDate(tender.collectedAt)}</dd><dt>원천 시각</dt><dd>${formatDate(tender.sourceAsOf)}</dd><dt>정정 식별값</dt><dd class="revision-hash">${escapeHtml(tender.revisionHash || '미기재')}</dd><dt>원문</dt><dd id="sourceLinkSlot">원문 링크 미제공</dd>` : ''}</dl></section>
      <section class="drawer-section"><h3>내부 처리 상태</h3><p>현재 상태: <strong>${escapeHtml(statusLabel(tender.status))}</strong>${tender.statusReason ? ` · 사유: ${escapeHtml(tender.statusReason)}` : ''}</p><div class="control-row"><label for="statusSelect">변경 상태</label><select id="statusSelect"><option value="" selected>변경할 상태 선택</option>${choices.map((status) => `<option value="${escapeHtml(status)}">${escapeHtml(statusLabel(status))}</option>`).join('')}</select><label for="statusReason">보류/제외 사유</label><input id="statusReason" type="text" value="" placeholder="HOLD 또는 EXCLUDED에는 필수" /><button id="saveStatus" class="button" type="button">상태 저장</button><button id="toggleFavorite" class="button secondary" type="button" aria-pressed="${Boolean(tender.favorite)}">${tender.favorite ? '★ 관심 해제' : '☆ 관심 등록'}</button></div></section>
      <section class="drawer-section"><h3>추천 근거</h3><p><strong class="score">${tender.recommendation?.score == null ? '평가 대기' : `${escapeHtml(tender.recommendation.score)}점`}</strong> · ${escapeHtml(priorityLabel(tender.recommendation?.priority || '검토 필요'))}</p><ul class="notice-list">${factors.map((factor) => `<li>${escapeHtml(factorLabel(factor.label))}: ${escapeHtml(factor.contribution)}/${escapeHtml(factor.maxPoints)} — ${escapeHtml(factorReason(factor.reason))}</li>`).join('')}</ul></section>
      <section class="drawer-section"><h3>AI 분석 초안</h3><button id="loadAi" class="button secondary" type="button">AI 분석 불러오기</button><div id="aiAnalysis" class="safety-note">로컬 allowlist 분석과 인용을 원문과 함께 검토하세요.</div></section>
      <section class="drawer-section"><h3>내부 메모</h3><ul class="notice-list">${(tender.memos || []).map((memo) => `<li>${escapeHtml(memo.text)} <button type="button" class="row-action" data-delete-memo="${escapeHtml(memo.id)}">삭제</button></li>`).join('') || '<li>등록된 메모가 없습니다.</li>'}</ul><form id="memoForm" class="memo-form"><label for="memoText">메모 추가</label><textarea id="memoText" maxlength="2000" required></textarea><button class="button" type="submit">메모 저장</button></form></section>`;
    const sourceUrl = isLive && safeSourceUrl(tender.sourceUrl);
    if (sourceUrl) {
      const slot = $('#sourceLinkSlot');
      const link = document.createElement('a');
      link.href = sourceUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '원문 공고';
      slot.textContent = ''; slot.append(link);
    }
  };
  const refreshCurrent = async () => { const result = await api(`/tenders/${encodeURIComponent(state.current.id)}`); state.current = result.tender; renderDetail(state.current); await loadTenders(); };
  const openDrawer = async (id, trigger) => {
    state.lastFocus = trigger || document.activeElement;
    state.lastFocusTenderId = String(id);
    $('#drawerContent').innerHTML = '<p aria-live="polite">상세 정보를 불러오는 중입니다.</p>'; $('#detailDrawer').classList.add('open'); $('#detailDrawer').setAttribute('aria-hidden', 'false'); $('#drawerBackdrop').hidden = false; $('#closeDrawer').focus();
    try { const result = await api(`/tenders/${encodeURIComponent(id)}`); state.current = result.tender; renderDetail(state.current); } catch (error) { $('#drawerContent').textContent = error.message; toast(error.message, true); }
  };
  const closeDrawer = () => {
    $('#detailDrawer').classList.remove('open'); $('#detailDrawer').setAttribute('aria-hidden', 'true'); $('#drawerBackdrop').hidden = true;
    const currentButton = [...$('#tenderRows').querySelectorAll('[data-detail-id]')].find((button) => button.dataset.detailId === state.lastFocusTenderId);
    if (currentButton) currentButton.focus();
    else if (state.lastFocus?.isConnected) state.lastFocus.focus();
    else $('#tenders-heading')?.focus?.() || $('#searchInput')?.focus?.();
  };
  $('#filterForm').addEventListener('submit', (event) => { event.preventDefault(); loadTenders(); });
  $('#resetFilters').addEventListener('click', () => window.setTimeout(loadTenders));
  $('#refreshButton').addEventListener('click', () => { loadDashboard(); loadTenders(); });
  $('#tenderRows').addEventListener('click', (event) => { const button = event.target.closest('[data-detail-id]'); if (button) openDrawer(button.dataset.detailId, button); });
  $('#noticeList').addEventListener('click', (event) => { const button = event.target.closest('[data-priority-id]'); if (button) openDrawer(button.dataset.priorityId, button); });
  $('#closeDrawer').addEventListener('click', closeDrawer); $('#drawerBackdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if ($('#detailDrawer').getAttribute('aria-hidden') === 'true') return;
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
    if (event.key !== 'Tab') return;
    const focusable = [...$('#detailDrawer').querySelectorAll('button, input, select, textarea, a[href]')].filter((element) => !element.disabled && element.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0]; const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  $('#drawerContent').addEventListener('click', async (event) => {
    if (!state.current) return; const id = encodeURIComponent(state.current.id);
    try {
      if (event.target.id === 'saveStatus') { const status = $('#statusSelect').value; const reason = $('#statusReason').value.trim(); if (!status) throw new Error('변경할 상태를 선택하세요.'); if (['HOLD', 'EXCLUDED'].includes(status) && !reason) throw new Error('보류 또는 제외는 사유가 필요합니다.'); await api(`/tenders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status, reason, expectedVersion: state.current.version }) }); await refreshCurrent(); toast('변경사항을 저장했습니다.'); }
      if (event.target.id === 'toggleFavorite') { await api(`/tenders/${id}/favorite`, { method: 'PUT', body: JSON.stringify({ favorite: !state.current.favorite, expectedVersion: state.current.version }) }); await refreshCurrent(); toast('변경사항을 저장했습니다.'); }
      if (event.target.id === 'loadAi') { const result = await api(`/tenders/${id}/ai-analysis`); $('#aiAnalysis').innerHTML = renderAnalysis(result.analysis); }
      const deleteButton = event.target.closest('[data-delete-memo]'); if (deleteButton) { await api(`/tenders/${id}/memos/${encodeURIComponent(deleteButton.dataset.deleteMemo)}`, { method: 'DELETE', body: JSON.stringify({ expectedVersion: state.current.version }) }); await refreshCurrent(); }
    } catch (error) { toast(error.message, true); }
  });
  $('#drawerContent').addEventListener('submit', async (event) => { if (event.target.id !== 'memoForm') return; event.preventDefault(); try { await api(`/tenders/${encodeURIComponent(state.current.id)}/memos`, { method: 'POST', body: JSON.stringify({ text: $('#memoText').value.trim(), expectedVersion: state.current.version }) }); await refreshCurrent(); toast('메모를 저장했습니다.'); } catch (error) { toast(error.message, true); } });
  const loadDashboard = async () => {
    try { renderDashboard(await api('/dashboard')); }
    catch (error) {
      $('#dailyBrief').textContent = error.message;
      $('#dataProvenance').textContent = '데이터 출처 확인 실패 · 기존 수치는 업데이트되지 않았습니다.';
      toast(error.message, true);
    }
  };
  loadDashboard(); loadTenders();
})();
