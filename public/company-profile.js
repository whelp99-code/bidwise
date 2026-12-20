const ROOT = '/api/v1/company-profile';
import { COMPANY_FACT_TYPES, parseCompanyFactValue, formatCompanyFactValue, companyFactHint } from './company-fact-types.js';
import { mountCompanyIdentity } from './company-identity.js';
import { validateCompanyEvidence, validateCompanyProfileWrite } from './company-profile-response.js';
const kinds = Object.fromEntries(Object.entries(COMPANY_FACT_TYPES).map(([kind, spec]) => [kind, spec.label]));
const statuses = { PENDING: '검토 대기', APPROVED: '전사 내용 검토 승인', REVOKED: '검토 철회', EXPIRED: '유효기간 만료' };
const node = (tag, text, className) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (className) n.className = className; return n; };
const button = (text, click) => { const b = node('button', text, 'button secondary'); b.type = 'button'; if (click) b.addEventListener('click', click); return b; };
const empty = () => ({ preferences: { keywords: [], regions: [], amountMin: null, amountMax: null, minimumLeadDays: null }, facts: [] });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const errorText = e => e.status === 409 ? '다른 변경 또는 유효기간 충돌입니다. 초안은 유지됩니다. 최신 정보 다시 불러오기로 확인하세요.' : e.status === 403 ? '현재 권한으로 처리할 수 없습니다. 권한을 확인한 뒤 최신 정보를 불러오세요.' : e.status === 400 ? '입력 형식·길이·금액 범위를 확인하세요.' : e.message || '처리할 수 없습니다.';

export function parsePreferences(values) {
  const lines = text => { const v = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean); if (v.length > 20 || v.some(x => x.length > 80 || /[\u0000-\u001f\u007f]/.test(x)) || new Set(v).size !== v.length) throw new Error('키워드와 지역은 중복 없이 각각 20개 이하, 항목당 80자 이하로 입력하세요.'); return v; };
  const integer = (text, max) => { if (text === '') return null; if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) > max) throw new Error('금액은 0 이상의 정수, 준비기간은 0~365일로 입력하세요.'); return Number(text); };
  const p = { keywords: lines(values.keywords), regions: lines(values.regions), amountMin: integer(values.amountMin, Number.MAX_SAFE_INTEGER), amountMax: integer(values.amountMax, Number.MAX_SAFE_INTEGER), minimumLeadDays: integer(values.minimumLeadDays, 365) };
  if (p.amountMin !== null && p.amountMax !== null && p.amountMin > p.amountMax) throw new Error('최소 금액이 최대 금액보다 큽니다.');
  return p;
}

// An ambiguous write freezes the exact request. No silent retry or new ID.
export function createProfileWriter(request, csrf, validateResult = () => {}) {
  let pending = null;
  async function attempt() {
    const command = pending;
    try { const result = await request(command.path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() }, body: command.body }); await validateResult(command.path, result, JSON.parse(command.body), command.context); pending = null; return { result, context: command.context }; }
    catch (e) { if (e.status >= 400 && e.status < 500 && ![408,429].includes(e.status)) pending = null; throw e; }
  }
  return {
    async send(path, payload, context) { if (pending) throw new Error('이전 저장 결과 확인이 필요합니다. 동일 요청 재시도를 먼저 실행하세요.'); pending = { path, body: JSON.stringify({ ...payload, requestId: crypto.randomUUID() }), context }; return attempt(); },
    retry() { if (!pending) throw new Error('재시도할 요청이 없습니다.'); return attempt(); },
    hasPending: () => pending !== null,
    clear() { pending = null; },
  };
}

export function mountCompanyProfile({ host, request, csrf }) {
  let alive = true, busy = false, ready = false, dirty = false, evidenceDirty = false, loaded = null, facts = [], generation = 0;
  const reviewDrafts = new Set();
  const hasDraft = () => dirty || evidenceDirty || reviewDrafts.size > 0;
  const writer = createProfileWriter(request, csrf, validateCompanyProfileWrite), controller = new AbortController();
  const section = node('details', undefined, 'company-profile'); section.id = 'company-profile';
  const summary = node('summary', '회사 정보 · 증빙 검토');
  const panel = node('div', undefined, 'company-panel'), status = node('p', '', 'company-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const title = node('h2', '추천의 근거가 되는 회사 정보');
  const safety = node('p', '선호 조건은 입찰 자격이 아닙니다. 증빙은 직접 입력한 전사 텍스트이며, 검토 승인은 원본 진위나 법적 참여 자격을 보증하지 않습니다.', 'safety-note');
  const reload = button('최신 정보 다시 불러오기', () => { if (!hasDraft() || window.confirm('저장하지 않은 입력·검토 사유를 버리고 최신 정보를 불러올까요?')) load(); });
  const retry = button('동일 요청 재시도', () => run(() => writer.retry())); retry.hidden = true;
  const tools = node('div', undefined, 'control-row'); tools.append(reload, retry);
  const body = node('div'); panel.append(title, safety, status, tools, body); section.append(summary, panel); host.append(section);
  const identityHost=node('div');panel.insertBefore(identityHost,body);
  const identity=mountCompanyIdentity({host:identityHost,request,csrf,createWriter:createProfileWriter});
  const tell = (text, error = false) => { if (!alive) return; status.textContent = text; status.classList.toggle('company-error', error); };
  function controls() {
    const locked = busy || !ready || writer.hasPending();
    reload.disabled = busy || writer.hasPending(); retry.disabled = busy; retry.hidden = !writer.hasPending();
    for (const el of body.querySelectorAll('fieldset')) el.disabled = locked || el.dataset.denied === 'true';
    for (const el of body.querySelectorAll('button[data-operation]')) el.disabled = locked || el.dataset.denied === 'true';
    section.setAttribute('aria-busy', String(busy));
  }
  function field(parent, name, label, value = '', options = {}) {
    const wrap = node('label', label), input = node(options.area ? 'textarea' : 'input'); input.name = name; input.value = value ?? '';
    if (!options.area) input.type = options.type ?? 'text';
    if (options.required) input.required = true; if (options.max) input.maxLength = options.max;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.type === 'number') { input.min = '0'; input.step = '1'; if (options.limit !== undefined) input.max = options.limit; }
    wrap.append(input); parent.append(wrap); return input;
  }
  function operation(text, click, denied = false) { const b = button(text, click); b.dataset.operation = 'true'; b.dataset.denied = String(denied); return b; }
  function fieldset(form, legend, denied = false) { const f = node('fieldset'); f.append(node('legend', legend)); f.dataset.denied = String(denied); form.append(f); return f; }
  async function load() {
    if (!alive || busy || writer.hasPending()) return;
    busy = true; ready = false; controls(); const mine = ++generation; tell('회사 정보와 현재 검토 상태를 불러오는 중입니다.');
    try {
      const profile = await request(ROOT), reviews = await request(`${ROOT}/reviews`);
      if (!alive || mine !== generation) return;
      if ((profile.profile?.version ?? null) !== reviews.profileVersion) throw new Error('조회 중 회사 정보가 바뀌었습니다. 최신 정보를 다시 불러오세요.');
      if (!profile.capabilities || !Array.isArray(reviews.items)) throw new Error('회사 정보 화면 계약을 확인할 수 없습니다.');
      loaded = profile; dirty = false; evidenceDirty = false; reviewDrafts.clear(); draw(profile, reviews); ready = true; tell(`현재 회사 정보 버전 ${profile.profile?.version ?? 0} · ${profile.capabilities.edit ? '편집 가능' : '읽기 전용'}`);
    } catch (e) { tell(errorText(e), true); }
    finally { busy = false; if (alive) controls(); }
  }
  async function run(work) {
    if (busy || !alive) return; busy = true; controls(); tell('서버에 저장하는 중입니다.');
    try {
      const { result, context } = await work(); if (!alive) return;
      if (context.type === 'evidence') {
        const target = facts.find(f => f.id === context.factId);
        if (target) { target.ref.value = result.id; dirty = true; }
        body.querySelector('[name="contentText"]').value = ''; body.querySelector('[name="rightsConfirmed"]').checked = false;
        evidenceDirty = false;
        tell(`증빙 등록 완료 · ${result.id} · ${target ? '사실에 연결했습니다. 회사 정보 저장을 눌러 연결을 확정하세요.' : '회사 사실의 증빙 ID에 연결하고 저장하세요.'}`);
      } else {
        // A confirmed save/review is followed by current GET, not its historical replay payload.
        dirty = false; busy = false; await load();
      }
    } catch (e) { if ([403,409].includes(e.status)) ready = false; tell(`${e.message === 'PROFILE_RESPONSE_INVALID' ? '서버 응답을 확인할 수 없습니다.' : errorText(e)}${writer.hasPending() ? ' 저장 여부가 불명확합니다. 입력은 보존되며 동일 요청 재시도로 결과를 확인해야 합니다.' : ''}`, true); }
    finally { busy = false; if (alive) controls(); }
  }
  function draw(data, reviews) {
    body.replaceChildren(); facts = [];
    const saved = data.profile, profile = saved ?? empty(), cap = data.capabilities;
    const form = node('form'); form.autocomplete = 'off';
    const prefs = fieldset(form, '1. 선호 조건 — 자격 판정과 별도', !cap.edit), grid = node('div', undefined, 'company-grid'); prefs.append(grid);
    const p = profile.preferences;
    const inputs = {
      keywords: field(grid, 'keywords', '관심 키워드 (한 줄에 하나)', p.keywords.join('\n'), { area: true, max: 1620 }),
      regions: field(grid, 'regions', '선호 지역 (한 줄에 하나)', p.regions.join('\n'), { area: true, max: 1620 }),
      amountMin: field(grid, 'amountMin', '선호 최소 금액 (원)', p.amountMin, { type: 'number' }),
      amountMax: field(grid, 'amountMax', '선호 최대 금액 (원)', p.amountMax, { type: 'number' }),
      minimumLeadDays: field(grid, 'minimumLeadDays', '최소 준비기간 (일)', p.minimumLeadDays, { type: 'number', limit: 365 }),
    };
    prefs.append(node('p', '빈 금액·기간은 미설정입니다. 0과 구분해서 저장합니다.', 'subtle'));
    const factSet = fieldset(form, '2. 회사 사실 — 입력한 진술', !cap.edit), factList = node('div', undefined, 'company-facts'); factSet.append(factList);
    function addFact(f = { id: crypto.randomUUID(), kind: 'LICENSE', value: '', evidenceRef: null, validUntil: null }) {
      if (facts.length >= 32) { tell('회사 사실은 32개까지 등록할 수 있습니다.', true); return; }
      const article = node('article', undefined, 'company-fact'), group = node('div', undefined, 'company-grid'); article.dataset.factId = f.id;
      const label = node('label', '사실 종류'), kind = node('select'); for (const [value, text] of Object.entries(kinds)) { const o = node('option', text); o.value = value; kind.append(o); } kind.value = f.kind; label.append(kind); group.append(label);
      const value = field(group, 'factValue', '사실 내용', f.value === '' ? '' : formatCompanyFactValue(f.kind, f.value), { area: true, required: true, max: 8192 });
      const hint = node('p', companyFactHint(f.kind), 'subtle'); hint.id = `fact-hint-${f.id}`; value.setAttribute('aria-describedby', hint.id); group.append(hint);
      kind.addEventListener('change', () => { hint.textContent = companyFactHint(kind.value); dirty = true; });
      const ref = field(group, 'evidenceRef', '증빙 ID (선택)', f.evidenceRef, { max: 36, placeholder: '등록한 증빙 UUID' });
      const until = field(group, 'validUntil', '유효기간 끝 (UTC, 선택)', f.validUntil, { placeholder: '2027-12-31T14:59:59.000Z', max: 24 });
      article.append(group, button('이 사실 삭제', () => { facts = facts.filter(x => x.id !== f.id); article.remove(); dirty = true; updateTargets(); })); factList.append(article); facts.push({ id: f.id, kind, value, ref, until });
    }
    for (const f of profile.facts) addFact(f);
    factSet.append(button('회사 사실 추가', () => { addFact(); dirty = true; updateTargets(); }));
    const saveSet = fieldset(form, '회사 정보 저장', !cap.edit);
    saveSet.append(node('p', '저장할 때마다 새 버전이 생성되며, 이전 버전의 검토 승인은 새 버전에 적용되지 않습니다.', 'safety-note'));
    const save = node('button', '회사 정보 저장', 'button'); save.type = 'submit'; saveSet.append(save);
    form.addEventListener('input', () => { dirty = true; });
    form.addEventListener('submit', e => {
      e.preventDefault(); if (!cap.edit || busy || !ready || writer.hasPending()) return;
      if (evidenceDirty || reviewDrafts.size) { tell('증빙 입력 또는 검토 사유 초안이 남아 있습니다. 해당 작업을 마치거나 최신 정보로 되돌린 뒤 회사 정보를 저장하세요.', true); return; }
      let payload;
      try {
        payload = { preferences: parsePreferences(Object.fromEntries(Object.entries(inputs).map(([k,v]) => [k,v.value]))), facts: facts.map(f => {
          const ref = f.ref.value.trim() || null, until = f.until.value.trim() || null, value = parseCompanyFactValue(f.kind.value, f.value.value);
          if ((ref && !uuid.test(ref)) || (until && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(until) || !Number.isFinite(Date.parse(until)) || new Date(until).toISOString() !== until))) throw new Error('사실 내용, 증빙 UUID와 UTC 시각 형식을 확인하세요.');
          return { id: f.id, kind: f.kind.value, value, evidenceRef: ref, validUntil: until };
        }) };
        const typed = payload.facts.filter(f => COMPANY_FACT_TYPES[f.kind].type !== 'text').map(f => f.kind);
        if (new Set(typed).size !== typed.length) throw new Error('같은 구조화 사실 종류는 한 번만 등록하세요.');
        if (new TextEncoder().encode(JSON.stringify(payload)).length > 8192) throw new Error('회사 정보 전체는 UTF-8 8KiB 이하여야 합니다.');
      } catch (e) { tell(e.message, true); return; }
      run(() => writer.send(ROOT, { expectedVersion: saved?.version ?? 0, profile: payload }, { type: 'profile', organizationId: data.organizationId }));
    });
    body.append(form);
    const evidence = node('form'); evidence.autocomplete = 'off'; const ev = fieldset(evidence, '3. 증빙 텍스트 등록', !cap.edit);
    ev.append(node('p', '별도로 즉시 저장됩니다. 원본 파일 업로드가 아닌 직접 전사입니다. 비밀번호·인증키·불필요한 개인정보를 입력하지 마세요.', 'safety-note'));
    ev.append(node('p', '등록한 증빙은 사실 연결을 취소하거나 사실을 삭제해도 자동 삭제되지 않습니다. 현재 증빙 삭제·폐기 화면은 없습니다. 보관·폐기 정책 검증 전에는 민감 자료를 등록하지 마세요.', 'company-error'));
    const targetLabel = node('label', '연결할 회사 사실'), targets = node('select'); targetLabel.append(targets); ev.append(targetLabel);
    function updateTargets() { const previous = targets.value; targets.replaceChildren(); const blank = node('option', '연결 없이 등록'); blank.value = ''; targets.append(blank); for (const f of facts) { const o = node('option', f.value.value || kinds[f.kind.value]); o.value = f.id; targets.append(o); } if (facts.some(f => f.id === previous)) targets.value = previous; }
    updateTargets(); form.addEventListener('change', updateTargets);
    const source = field(ev, 'sourceLabel', '증빙 출처·문서명', '', { required: true, max: 160 });
    const text = field(ev, 'contentText', '직접 전사한 증빙 내용 (UTF-8 12,000바이트 이하)', '', { area: true, required: true, max: 12000 });
    const rights = field(ev, 'rightsConfirmed', '이 내용을 등록할 권한과 필요한 개인정보 처리를 확인했습니다.', '', { type: 'checkbox', required: true });
    const register = node('button', '증빙 텍스트 등록', 'button'); register.type = 'submit'; ev.append(register);
    evidence.addEventListener('input', () => { evidenceDirty = true; });
    evidence.addEventListener('submit', e => { e.preventDefault(); if (!cap.edit || busy || !ready || writer.hasPending()) return; const contentText = text.value.trim(), sourceLabel = source.value.trim(); if (!rights.checked || !sourceLabel || !contentText || new TextEncoder().encode(contentText).length > 12000) { tell('출처·내용·등록 권한과 12,000바이트 제한을 확인하세요.', true); return; } run(() => writer.send(`${ROOT}/evidence`, { sourceLabel, contentText, rightsConfirmed: true }, { type: 'evidence', factId: targets.value })); });
    body.append(evidence);
    const reviewSection = node('section', undefined, 'company-reviews'); reviewSection.append(node('h3', `4. 저장된 사실 검토 · 버전 ${saved?.version ?? 0}`));
    reviewSection.append(node('p', '검토는 저장된 버전에만 적용됩니다. 수정 중인 입력은 먼저 저장하세요. 표시 상태는 조회 시점 기준입니다.', 'subtle'));
    if (!profile.facts.length) reviewSection.append(node('p', '아직 저장된 회사 사실이 없습니다.'));
    for (const fact of profile.facts) {
      const r = reviews.items.find(x => x.factId === fact.id), card = node('article', undefined, 'company-fact');
      card.append(node('h4', formatCompanyFactValue(fact.kind, fact.value)), node('p', `${kinds[fact.kind]} · ${statuses[r?.status] ?? '검토 상태 미확인'}`), node('p', `유효기간(UTC): ${fact.validUntil ?? '미입력'} · 증빙: ${fact.evidenceRef ?? '미연결'}`, 'subtle'));
      if (r?.reason) card.append(node('p', `최근 검토 사유: ${r.reason}`));
      const document = node('pre', undefined, 'company-evidence'); document.hidden = true;
      let inspectedHash = null;
      const rf = node('form'); rf.autocomplete = 'off'; const rs = fieldset(rf, '검토 기록', !cap.review);
      const inspected = field(rs, 'inspected', '증빙 텍스트와 저장된 사실을 대조했습니다.', '', { type: 'checkbox', required: true }); inspected.disabled = true;
      const reason = field(rs, 'reviewReason', '검토·철회 사유', '', { required: true, max: 1000 });
      rf.addEventListener('input', () => { if (reason.value || inspected.checked) reviewDrafts.add(fact.id); else reviewDrafts.delete(fact.id); });
      const view = operation('증빙 내용 확인', async () => {
        if (busy || !ready || writer.hasPending() || !cap.readEvidence || !fact.evidenceRef) return; busy = true; controls();
        const mine = generation; inspectedHash = null; inspected.checked = false; inspected.disabled = true; document.textContent = ''; document.hidden = true;
        if (!reason.value) reviewDrafts.delete(fact.id);
        try { const doc = await validateCompanyEvidence(await request(`${ROOT}/evidence/${encodeURIComponent(fact.evidenceRef)}`), fact.evidenceRef); if (!alive || mine !== generation) return; document.textContent = `${doc.sourceLabel}\n${doc.contentText}\n\nSHA-256: ${doc.contentHash}\n직접 전사 · 원본 진위 미확인`; document.hidden = false; inspectedHash = doc.contentHash; inspected.disabled = false; }
        catch { tell('선택한 증빙의 내용·출처·무결성을 확인할 수 없습니다. 검토 확인은 잠겨 있습니다.', true); } finally { busy = false; if (alive) controls(); }
      }, !cap.readEvidence || !fact.evidenceRef);
      const action = r?.status === 'APPROVED' || r?.status === 'EXPIRED' ? 'REVOKE' : 'APPROVE';
      const act = node('button', action === 'REVOKE' ? '검토 철회' : '전사 내용 검토 승인', 'button'); act.type = 'submit'; act.disabled = !r || !fact.evidenceRef; rs.append(act);
      rf.addEventListener('submit', e => { e.preventDefault(); if (!cap.review || busy || !ready || writer.hasPending() || !r) return; if (dirty || evidenceDirty || [...reviewDrafts].some(id => id !== fact.id)) { tell('다른 작업의 저장하지 않은 입력이 있습니다. 해당 작업을 마치거나 최신 정보로 되돌린 뒤 검토하세요.', true); return; } if (!inspected.checked || !inspectedHash) { tell('증빙 내용을 먼저 열고 대조 확인을 표시하세요.', true); return; } run(() => writer.send(`${ROOT}/reviews`, { profileVersion: saved.version, factId: fact.id, expectedVersion: r.version, action, reason: reason.value.trim() }, { type: 'review', evidenceId: fact.evidenceRef, contentHash: inspectedHash })); });
      card.append(view, document, rf); reviewSection.append(card);
    }
    body.append(reviewSection);
  }
  section.addEventListener('toggle', () => { if(section.open)identity.start(); if (section.open && !loaded && !busy) load(); });
  window.addEventListener('beforeunload', e => { if (hasDraft() || busy || writer.hasPending()) { e.preventDefault(); e.returnValue = ''; } }, { signal: controller.signal });
  return {
    canLeave() { return identity.canLeave()&&(!(hasDraft() || busy || writer.hasPending()) || window.confirm(writer.hasPending() || busy ? '저장 결과 확인 전 종료합니다. 서버에는 저장됐을 수 있으며, 로그아웃 후 동일 요청 재시도 정보는 삭제됩니다. 그래도 로그아웃할까요?' : '저장하지 않은 입력·검토 사유를 버리고 로그아웃할까요?')); },
    dispose() { if (!alive) return; alive = false; generation++; controller.abort(); writer.clear(); reviewDrafts.clear();identity.dispose(); loaded = null; facts = []; body.replaceChildren(); section.remove(); },
  };
}
