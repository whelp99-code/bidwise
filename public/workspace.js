import { mountWorkflowDetail, validateWorkspaceDetail } from './workflow-detail.js';
import { mountGroundedAnalysis } from './grounded-analysis.js';
import { mountGenerativeReview } from './generative-review.js';
import { mountDocumentReview } from './document-review.js';
import { mountContractReferences } from './contract-references.js';
import { mountContractLink } from './contract-link.js';
import { mountRecommendationDetail } from './recommendation-detail.js';
import { recommendationScoreLabel } from './score-contract.js';
import { mountTenderConditions } from './tender-conditions.js';
import { mountCompanyProfile } from './company-profile.js';
import { mountWorkspaceDashboard, validateWorkspaceList } from './workspace-dashboard.js';
import { mountWorkspaceFilters, STATUS_LABELS } from './workspace-filters.js';
import {createReviewCues} from './workspace-review-cues.js';
import {createSearchNavigation} from './workspace-search-url.js';
import {filterQuery} from './workspace-filters.js';
import {mountSavedFilters} from './saved-filters.js';
import {mountUserManagement} from './user-management.js';
import {mountInvitations} from './invitations.js';
const $ = (selector) => document.querySelector(selector);
const money = (value) => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? "금액 미기재" : `${new Intl.NumberFormat("ko-KR").format(value)}원`;
const date = (value) => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "미정";
function sourceUrl(value) { try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; } }
export function isPanelForbidden(path,method='GET') {
  if(typeof path!=='string'||!['GET','POST'].includes(method))return false;
  const pathname=path.split('?')[0];
  if(pathname==='/api/v1/saved-filters'||pathname==='/api/v1/users'||pathname==='/api/v1/invitations')return true;
  if(/^\/api\/v1\/company-profile(?:\/(?:evidence|reviews|identity))?$/.test(pathname))return true;
  if(method==='GET'&&/^\/api\/v1\/company-profile\/evidence\/[^/?#]+$/.test(pathname))return true;
  if(/^\/api\/v1\/tenders\/[^/?#]+\/outcome-refresh$/.test(pathname))return true;
  if(/^\/api\/v1\/tenders\/[^/?#]+\/contract-link$/.test(pathname))return true;
  if(/^\/api\/v1\/tenders\/[^/?#]+\/document-decisions$/.test(pathname))return true;
  if(/^\/api\/v1\/tenders\/[^/?#]+\/document-redactions$/.test(pathname))return true;
  if(method==='GET'&&/^\/api\/v1\/tenders\/[^/?#]+\/document-redaction-originals$/.test(pathname))return true;
  if(method==='GET'&&/^\/api\/v1\/tenders\/[^/?#]+\/document-review$/.test(pathname))return true;
  if(method==='GET'&&/^\/api\/v1\/tenders\/[^/?#]+\/analysis-plan$/.test(pathname))return true;
  if(method==='GET'&&/^\/api\/v1\/tenders\/[^/?#]+\/generated-jobs(?:\/[^/?#]+)?$/.test(pathname))return true;
  return method==='GET'?/^\/api\/v1\/tenders\/[^/?#]+\/outcome-status$/.test(pathname):/^\/api\/v1\/tenders\/[^/?#]+\/(conditions|commands|submission-scope)$/.test(pathname);
}

export async function startWorkspace({ onSessionLost, onLogout }) {
  const abort = new AbortController(); const { signal } = abort; const state = $("#tableState"); const rows = $("#tenderRows"); const drawer = $("#detailDrawer"); const backdrop = $("#drawerBackdrop"); const content = $("#drawerContent");
  $("#tenders-heading").tabIndex = -1;
  let invitations = null, users = null, savedFilters = null, company = null, dashboard = null, conditions = null, workflow = null, contracts = null, contractLink = null, analysis = null, documentReview = null, generativeReview = null;
  const filterControls = mountWorkspaceFilters($('#filterForm'));
  let appliedQuery = filterControls.read(), listPending = false;
  let disposed = false; let csrf = null; let current = null; let listGeneration = 0; let detailGeneration = 0; let favoritePending = false; let nextCursor = null; let activeCursor = null; let lastFocus = null; const previous = [];
  let initialCursor=null,initialUrlError=null,navigationReady=false;
  const navigation=createSearchNavigation({onRestore:selection=>{
    if(disposed||!navigationReady||!close())return false;
    appliedQuery=selection.query;filterControls.choose(Object.fromEntries(appliedQuery));filterControls.markApplied(appliedQuery);previous.length=0;
    void loadList(selection.cursor,'restore');return true;
  },onError:error=>{if(disposed||!navigationReady)return;listGeneration++;listPending=false;rows.replaceChildren();nextCursor=null;activeCursor=null;previous.length=0;$('#resultCount').textContent='';recoverUrlError(error);pagination();}});
  function recoverUrlError(error){
    if(typeof error.recoveryQuery==='string'){appliedQuery=new URLSearchParams(error.recoveryQuery);filterControls.choose(Object.fromEntries(appliedQuery));filterControls.markApplied(appliedQuery);}
    showSearchError(error.message,typeof error.recoveryQuery==='string');
  }
  const originalTargetStyles = new Map();
  function targetSize(node, preserve = false) {
    if (preserve && !originalTargetStyles.has(node)) originalTargetStyles.set(node, { minHeight: node.style.minHeight, minWidth: node.style.minWidth });
    node.style.minHeight = "44px"; node.style.minWidth = "44px";
    return node;
  }
  const clear = () => { rows.replaceChildren(); content.replaceChildren(); state.textContent = ""; $("#drawerTitle").textContent = "공고를 선택하세요"; $("#resultCount").textContent = ""; $("#toast").textContent = ""; for (const id of ["#todayText", "#sourceTiming", "#sourceHealth", "#mobileHealth", "#dataProvenance"]) $(id).textContent = ""; $("#dataProvenance").hidden = true; };
  function renderSourceStatus(asOf = null) {
    if (disposed) return;
    $("#todayText").textContent = "전체 업무 집계와 목록 검색을 구분해 확인하세요.";
    const retrievedAt = date(asOf);
    $("#sourceTiming").textContent = retrievedAt === "미정" ? "목록 조회 시각 확인 불가 · 원천 게시 시각 미확인" : `목록 조회 시각: ${retrievedAt} · 원천 게시 시각과 별도`;
    if (!dashboard?.ownsHealth) { $("#sourceHealth").textContent = "미검증 (UNKNOWN)"; $("#mobileHealth").textContent = "소스 미검증 (UNKNOWN)"; }
    $("#dataProvenance").textContent = "저장된 공식 공고 원천과 내부 판단을 구분해 제공합니다. 원천 최신성 및 전국 수집 품질은 검증되지 않았습니다.";
    $("#dataProvenance").hidden = false;
  }
  const notice = (message, error = false) => { if (!disposed) { const toast = $("#toast"); toast.textContent = message; toast.className = `toast show${error ? " error" : ""}`; } };
  const close = (force = false) => { if (force !== true && (!(conditions?.canLeave() ?? true) || !(workflow?.canLeave() ?? true) || !(documentReview?.canLeave() ?? true) || !(contractLink?.canLeave() ?? true))) return false; contractLink?.dispose(); contractLink = null; documentReview?.dispose(); documentReview = null; generativeReview?.dispose(); generativeReview = null; analysis?.dispose(); analysis = null; contracts?.dispose(); contracts = null; workflow?.dispose(); workflow = null; conditions?.dispose(); conditions = null; detailGeneration += 1; drawer.classList.remove("open"); drawer.hidden = true; drawer.setAttribute("aria-hidden", "true"); backdrop.hidden = true; document.body.style.overflow = ""; (lastFocus?.isConnected ? lastFocus : $("#tenders-heading"))?.focus?.(); return true; };
  const api = async (path, options = {}) => {
    let response; try { response = await fetch(path, { credentials: "same-origin", cache: "no-store", signal, ...options }); } catch (cause) { if (signal.aborted) throw cause; throw Object.assign(new Error("네트워크 상태를 확인한 뒤 다시 시도해 주세요."), { status: 0 }); }
    let body; try { body = await response.json(); } catch { body = null; }
    if (response.ok) return body;
    const message = ({400:'입력한 조건을 확인해 주세요.',401:'로그인이 필요합니다.',403:'이 작업에 필요한 권한을 확인해 주세요.',404:'요청한 공고를 찾을 수 없습니다.',409:'내용이 변경되었습니다. 다시 조회해 주세요.',503:'업무 저장소를 확인할 수 없습니다. 다시 시도해 주세요.'})[response.status] ?? '업무 정보를 확인할 수 없습니다.';
    const error = Object.assign(new Error(message), { status: response.status, code: body?.error?.code });
    if (error.status === 401 || (error.status === 403 && !isPanelForbidden(path,options.method??'GET'))) { dispose(); onSessionLost(error.status); } throw error;
  };
  function renderRows(items,evaluationAt) {
    rows.replaceChildren();
    for (const item of items) { const official = item.official ?? item; const tr = document.createElement("tr"); const first = document.createElement("td"); const name = document.createElement("div"); const agency = document.createElement("div"); name.className = "tender-title"; name.textContent = official.title ?? "제목 미기재"; agency.className = "tender-org"; agency.textContent = official.agency ?? "미기재"; first.append(name, agency); tr.append(first);
      for (const value of [date(official.deadline), money(official.amount), recommendationScoreLabel(item.derived), STATUS_LABELS[item.internal?.status] ?? item.internal?.status ?? "NEW"]) { const cell = document.createElement("td"); cell.textContent = value; tr.append(cell); }
      first.append(createReviewCues(item,evaluationAt,document));
      const button = targetSize(document.createElement("button")); button.type = "button"; button.className = "row-action"; button.textContent = "상세"; button.dataset.detailId = item.id; const action = document.createElement("td"); action.append(button); tr.append(action); rows.append(tr); }
  }
  function pagination() { let target = $("#workspacePagination"); if (!target) { target = document.createElement("div"); target.id = "workspacePagination"; target.className = "control-row"; state.after(target); } target.replaceChildren(); for (const [label, disabled, click] of [[previous.length?'이전':'첫 페이지', listPending || (!previous.length&&!activeCursor), () => loadList(previous.pop() ?? null)], ["다음", listPending || !nextCursor, () => { previous.push(activeCursor); loadList(nextCursor); }]]) { const button = targetSize(document.createElement("button")); button.type = "button"; button.className = "button secondary"; button.textContent = label; button.disabled = disabled; button.addEventListener("click", click); target.append(button); } }
  function showSearchError(message,canRetry=true){state.textContent=message;if(!canRetry)return;const retry=targetSize(document.createElement('button'));retry.type='button';retry.className='button secondary';retry.textContent='검색 첫 페이지 다시 조회';retry.addEventListener('click',()=>loadList(null,'replace'));state.append(retry);}
  async function loadList(cursor = null,urlMode='push') {
    if (disposed) return; const mine = ++listGeneration; listPending = true; state.textContent = "공고 목록을 불러오는 중입니다."; rows.replaceChildren(); $('#resultCount').textContent = ''; pagination();
    try { navigation.write(appliedQuery,cursor,urlMode);const query = new URLSearchParams(appliedQuery); if (cursor) query.set('cursor', cursor); const result = await api(`/api/v1/tenders?${query}`); if (disposed || mine !== listGeneration) return;
      validateWorkspaceList(result,Number(query.get('limit')));
      activeCursor = cursor; nextCursor = result.nextCursor; renderRows(result.items,result.evaluationAt); renderSourceStatus(result.asOf); $('#resultCount').textContent = `${Number.isSafeInteger(result.total) ? `검색 전체 ${result.total}건 · ` : ''}현재 ${result.items.length}건`; state.textContent = result.items.length ? '표시된 목록은 마지막으로 적용한 검색 조건 기준입니다.' : '조건에 맞는 공고가 없습니다.'; if(favoritePending)dashboard?.refresh();
    } catch (error) { if (!disposed && mine === listGeneration) { rows.replaceChildren(); previous.length = 0; activeCursor = null; nextCursor = null; renderSourceStatus(); state.textContent = error.status === 409 ? '조회 중 데이터가 변경되거나 조회 기한이 지났습니다. 같은 검색 조건으로 첫 페이지를 다시 확인하세요.' : error.status === 503 ? '업무 저장소를 확인할 수 없습니다. 다시 시도해 주세요.' : error.message;
      showSearchError(cursor&&error.status===400?'이 페이지 주소를 현재 회사·검색 조건에서 사용할 수 없습니다. 같은 조건으로 첫 페이지를 다시 조회하세요.':state.textContent); }
    } finally { if (!disposed && mine === listGeneration) { listPending = false; pagination(); } }
  }
  function applySavedFilters(values){
    if(disposed)return 'VETO';let query;try{query=filterQuery(values);}catch{return 'INVALID';}
    if(!close())return 'VETO';filterControls.choose(Object.fromEntries(query));appliedQuery=query;filterControls.markApplied(query);previous.length=0;void loadList(null);return 'APPLIED';
  }
  function applyFilters(choice = null) { if (disposed) return; try { if(choice) filterControls.choose(choice); const query = filterControls.read(); if (!close()) return; appliedQuery = query; filterControls.markApplied(query); previous.length = 0; return loadList(); } catch(e) { notice(e.message,true); } }
  const add = (section, label, value) => { const line = document.createElement("p"); line.style.overflowWrap = "anywhere"; const strong = document.createElement("strong"); strong.textContent = `${label}: `; line.append(strong, document.createTextNode(value ?? "미기재")); section.append(line); };
  function supplementSections(tender) {
    const labels = { READY: "제한 정보 수집 완료", NOT_COLLECTED: "아직 수집하지 않음", EMPTY_UNVERIFIED: "조회 결과 0행 · 제한 여부 미확인", RUNNING: "수집 중", FAILED: "최근 수집 실패", INTERRUPTED: "수집 중단" };
    const text = (value, max = 200) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
    const optional = (value) => value === null || text(value, 4000);
    const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    return [["regions", "참가 가능 지역"], ["licenses", "면허·업종 제한"]].map(([kind, title]) => {
      const section = document.createElement("section");
      section.className = "drawer-section";
      section.dataset.supplementKind = kind;
      const heading = document.createElement("h4");
      heading.textContent = title;
      section.append(heading);
      const entry = tender.supplements?.[kind] ?? { status: "NOT_COLLECTED", snapshot: null, lastAttempt: null };
      const snapshot = entry.snapshot;
      const attempt = entry.lastAttempt;
      let valid = object(entry) && Object.hasOwn(labels, entry.status);
      if (snapshot != null) {
        valid = valid && object(snapshot) && snapshot.kind === kind && snapshot.tenderId === tender.id &&
          snapshot.revisionId === tender.source?.revisionId && typeof snapshot.revisionId === "string" &&
          Array.isArray(snapshot.items) && snapshot.items.length <= 2000 &&
          (snapshot.quality === "RESTRICTIONS_PRESENT" ? snapshot.items.length > 0 : snapshot.quality === "EMPTY_UNVERIFIED" && snapshot.items.length === 0) &&
          snapshot.items.every((row) => object(row) && text(row.lmtSno, 10) && text(row.rgstDt) &&
            (kind === "regions" ? text(row.prtcptPsblRgnNm) : text(row.lmtGrpNo, 10) && text(row.lcnsLmtNm) && optional(row.permsnIndstrytyList) && optional(row.indstrytyMfrcFldList))) &&
          date(entry.observedAt) !== "미정";
      }
      if (entry.status === "READY") valid = valid && snapshot?.quality === "RESTRICTIONS_PRESENT";
      if (entry.status === "EMPTY_UNVERIFIED") valid = valid && snapshot?.quality === "EMPTY_UNVERIFIED";
      if (entry.status === "NOT_COLLECTED") valid = valid && snapshot == null && attempt == null;
      if (attempt != null) {
        const expected = ["READY", "EMPTY_UNVERIFIED"].includes(entry.status) ? "SUCCEEDED" : entry.status;
        valid = valid && object(attempt) && attempt.status === expected && date(attempt.completedAt ?? attempt.startedAt) !== "미정";
      }
      if (!valid) add(section, "수집 상태", "제한 정보를 확인할 수 없습니다.");
      else {
        add(section, "수집 상태", labels[entry.status]);
        if (snapshot) {
          if (!["READY", "EMPTY_UNVERIFIED"].includes(entry.status)) add(section, "표시 기준", "이전 성공 수집 정보 · 최신 시도와 별도");
          for (const row of snapshot.items) {
            const item = document.createElement("article");
            if (kind === "regions") {
              add(item, "지역", row.prtcptPsblRgnNm);
              add(item, "순번", row.lmtSno);
            } else {
              add(item, "면허", row.lcnsLmtNm);
              add(item, "그룹", row.lmtGrpNo);
              add(item, "순번", row.lmtSno);
              add(item, "허용업종", row.permsnIndstrytyList);
              add(item, "주력분야", row.indstrytyMfrcFldList);
            }
            add(item, "원천 등록 시각(KST)", row.rgstDt);
            section.append(item);
          }
          add(section, "마지막 성공 확인", date(entry.observedAt));
        }
        if (attempt) add(section, "최근 시도", date(attempt.completedAt ?? attempt.startedAt));
      }
      const warning = document.createElement("p");
      warning.className = "safety-note";
      warning.textContent = "참여 가능 여부는 미확인입니다. 원문 공고와 회사 자격을 확인하세요.";
      section.append(warning);
      return section;
    });
  }
  function renderOfficial(official,tender,asOf=null) {
    official.replaceChildren();const h=document.createElement('h3');h.textContent='공식 공고 정보';official.append(h);
    for(const [label,value]of [['발주기관',tender.official.agency],['마감',date(tender.official.deadline)],['예산',money(tender.official.amount)],['원천 revision',tender.source.revisionId],['최초 확인',date(tender.source.firstSeenAt)],['조회 시각',asOf===null?'미확인 · 갱신 응답에 시각 없음':date(asOf)]])add(official,label,value);
    const href=sourceUrl(tender.official.sourceUrl);if(href){const link=document.createElement('a');link.href=href;link.target='_blank';link.rel='noopener noreferrer';link.textContent='원문 공고 열기';official.append(link);}
    if(tender.official.deadline===null){const warning=document.createElement('p');warning.className='safety-note deadline-review-notice';warning.textContent='마감 미확인 · 원문 확인 필요. 저장된 공고에 마감일이 없습니다. 원문에서 마감일을 확인하기 전까지 참여·제출 일정을 확정하지 마세요.';official.append(warning);}
    official.append(...supplementSections(tender));
  }
  async function open(id, trigger) { if (!close()) return; const mine = ++detailGeneration; lastFocus = trigger ?? document.activeElement; drawer.hidden = false; drawer.classList.add("open"); drawer.setAttribute("aria-hidden", "false"); backdrop.hidden = false; document.body.style.overflow = "hidden"; $("#closeDrawer").focus(); content.textContent = "상세 정보를 불러오는 중입니다."; try { const result = await api(`/api/v1/tenders/${encodeURIComponent(id)}`); if (disposed || mine !== detailGeneration) return; validateWorkspaceDetail(result, id); current = result.tender; $("#drawerTitle").textContent = current.official.title ?? "공고 상세"; content.replaceChildren(); const official = document.createElement("section"); official.className = "drawer-section"; renderOfficial(official,current,result.asOf);
      const internal = document.createElement("section"); internal.className = "drawer-section"; const heading = document.createElement("h3"); heading.textContent = "내부 판단"; internal.append(heading); for (const [label, value] of [["상태", current.internal.status], ["판단", current.derived?.eligibility ?? "UNKNOWN"], ["AI", current.ai?.status ?? "NOT_AVAILABLE"]]) add(internal, label, value); const favorite = targetSize(document.createElement("button")); const allowed = current.allowedActions?.includes("SET_FAVORITE"); favorite.type = "button"; favorite.className = "button secondary"; favorite.disabled = !allowed; favorite.textContent = current.internal.favorite ? "관심 해제" : "관심 등록"; favorite.addEventListener("click", async () => { if (favoritePending || disposed || !current || !(workflow?.canLeave() ?? true) || !(contractLink?.canLeave() ?? true)) return; const tenderId = current.id; const version = current.internal.version; const targetFavorite = !current.internal.favorite; const capturedGeneration = detailGeneration; favoritePending = true; favorite.disabled = true; try { const workflow = await api(`/api/v1/tenders/${encodeURIComponent(tenderId)}/commands`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ type: "SET_FAVORITE", payload: { favorite: targetFavorite }, expectedVersion: version, requestId: crypto.randomUUID() }) }); if (disposed) return; if (capturedGeneration === detailGeneration && !drawer.hidden && current?.id === tenderId) current.internal = workflow.workflow.state; notice("관심 상태를 저장했습니다."); previous.length = 0; await loadList(); if (!disposed && capturedGeneration === detailGeneration && !drawer.hidden) await open(tenderId, lastFocus); } catch (error) { if (error.status === 409) { notice("변경된 내용을 다시 조회했습니다. 다시 선택해 주세요.", true); if (!disposed && capturedGeneration === detailGeneration && !drawer.hidden) await open(tenderId, lastFocus); } else notice(error.message, true); } finally { favoritePending = false; if (!disposed && capturedGeneration === detailGeneration && !drawer.hidden) favorite.disabled = !allowed; } }); internal.append(favorite); content.append(official, internal); generativeReview = mountGenerativeReview({host:content,tender:current,request:api}); void generativeReview.refresh(); analysis = mountGroundedAnalysis({ host: content, tender: current, request: api }); documentReview = mountDocumentReview({host:content,tender:current,request:api,csrf:()=>csrf}); contracts = mountContractReferences({ host: content, tender: current, request: api, onSelect: id => contractLink?.selectContract(id) }); contractLink = mountContractLink({host:content,tender:current,request:api,csrf:()=>csrf,beforeSave:()=> (workflow?.canLeave()??true)&&(conditions?.canLeave()??true)&&(documentReview?.canLeave()??true)}); workflow = mountWorkflowDetail({ host: content, tender: current, request: api, csrf: () => csrf, onChanged: value => { if (disposed || !value || current?.id !== value.id) return; current = value; renderOfficial(official,current); $('#drawerTitle').textContent=current.official.title??'공고 상세'; contractLink?.updateTender(value); contracts?.updateTender(value); analysis?.updateTender(value); generativeReview?.updateTender(value); documentReview?.updateTender(value); for (const line of internal.querySelectorAll('p')) line.remove(); for (const [label, text] of [['상태', STATUS_LABELS[current.internal.status] ?? current.internal.status], ['판단', current.derived?.eligibility ?? 'UNKNOWN'], ['AI', current.ai?.status ?? 'NOT_AVAILABLE']]) add(internal, label, text); previous.length = 0; loadList(); dashboard?.refresh(); } }); mountRecommendationDetail(content,current.derived); conditions = mountTenderConditions({ host: content, tenderId: current.id, sourceRevision: current.source.revisionId, request: api, csrf: () => csrf }); } catch (error) { if (!disposed && mine === detailGeneration) content.textContent = Number.isInteger(error.status)?error.message:'상세 정보를 확인할 수 없습니다. 다시 조회하세요.'; } }
  function disableUnsupported() { for (const selector of [".kpi-grid", ".content-grid"]) $(selector).hidden = true; document.querySelectorAll('[href="#memos"]').forEach(link=>link.addEventListener('click',event=>{event.preventDefault();if (!drawer.hidden) $('#workflow-detail')?.scrollIntoView?.(); else notice('공고 상세의 공고 업무에서 메모를 작성하고 확인하세요.');},{signal})); document.querySelectorAll('[href="#dashboard"]').forEach(link=>link.addEventListener('click',event=>{event.preventDefault();$('#workspace-dashboard')?.scrollIntoView?.();},{signal})); }
  const logoutButton = targetSize(document.createElement("button")); logoutButton.id = "workspaceLogout"; logoutButton.type = "button"; logoutButton.className = "button secondary"; logoutButton.setAttribute("aria-label", "로그아웃"); logoutButton.textContent = "로그아웃"; $("#refreshButton").after(logoutButton); logoutButton.addEventListener("click", async () => { if (!disposed && (users?.canLogout() ?? true) && (invitations?.canLogout() ?? true) && (savedFilters?.canLeave() ?? true) && (company?.canLeave() ?? true) && (conditions?.canLeave() ?? true) && (workflow?.canLeave() ?? true) && (documentReview?.canLeave() ?? true) && (contractLink?.canLeave() ?? true)) { dispose(); await onLogout(); } });
  $("#refreshButton").addEventListener("click", () => { previous.length=0; loadList(); dashboard?.refresh(); }, { signal }); rows.addEventListener("click", (event) => { const button = event.target.closest("[data-detail-id]"); if (button) open(button.dataset.detailId, button); }, { signal }); $("#closeDrawer").addEventListener("click", close, { signal }); backdrop.addEventListener("click", close, { signal }); document.addEventListener("keydown", (event) => { if (drawer.hidden) return; if (event.key === "Escape") { event.preventDefault(); close(); return; } if (event.key === "Tab") { const focusable = [...drawer.querySelectorAll("button,a[href],input,select,textarea")].filter((node) => !node.disabled && !node.matches?.(':disabled') && (!node.getClientRects || node.getClientRects().length > 0)); if (focusable.length) { const first = focusable[0]; const last = focusable.at(-1); if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } } } }, { signal }); $("#filterForm").addEventListener("submit", (event) => { event.preventDefault(); applyFilters(); }, { signal }); $('#filterForm').addEventListener('reset',()=>setTimeout(()=>applyFilters(),0),{signal}); document.querySelector('[href="#saved"]').addEventListener("click", (event) => { event.preventDefault(); applyFilters({favorite:'true'}); }, { signal });
  disableUnsupported();
  const filters = $("#filterForm").elements;
  for (const node of new Set([$("#refreshButton"), $("#closeDrawer"), $("#resetFilters"), ...filters])) {
    if (!node.disabled && (node === $("#refreshButton") || node === $("#closeDrawer") || node === $("#resetFilters") || node === filters.favorite || ["BUTTON", "SELECT"].includes(node.tagName))) targetSize(node, true);
  }
  renderSourceStatus(); try { csrf = (await api("/api/v1/session")).csrfToken;
    // Read the current location only after session readiness; earlier popstate may have changed it.
    try{const selection=navigation.read();appliedQuery=selection.query;initialCursor=selection.cursor;filterControls.choose(Object.fromEntries(appliedQuery));filterControls.markApplied(appliedQuery);}catch(e){initialUrlError=e;}
    navigationReady=true;
    savedFilters=mountSavedFilters({host:$('#tenders'),request:api,csrf:()=>csrf,getApplied:()=>Object.fromEntries(appliedQuery),onApply:applySavedFilters});$('#filterForm').before($('#saved-filters'));
    users=mountUserManagement({host:$('#main-content'),request:api,csrf:()=>csrf,onSelfChanged:()=>{dispose();onSessionLost(401);}});
    invitations=mountInvitations({host:$('#main-content'),request:api,csrf:()=>csrf});
    company = mountCompanyProfile({ host: $('#main-content'), request: api, csrf: () => csrf }); $('#tenders').before($('#company-profile')); dashboard=mountWorkspaceDashboard({host:$('#main-content'),request:api,onQueue:queue=>{applyFilters({queue});$('#tenders-heading').focus();},onDetail:open,onHealth:text=>{if(!disposed){$('#sourceHealth').textContent=text;$('#mobileHealth').textContent=text;}}}); $('#company-profile').before($('#workspace-dashboard')); if(initialUrlError)recoverUrlError(initialUrlError);else await loadList(initialCursor,'replace'); dashboard?.refresh(); } catch (error) { dispose(); throw error; }
  function dispose() { if (disposed) return; disposed = true; navigation.dispose();listGeneration += 1; detailGeneration += 1; abort.abort(); invitations?.dispose(); invitations=null; users?.dispose(); users=null; savedFilters?.dispose(); savedFilters=null; company?.dispose(); company = null; dashboard?.dispose(); dashboard=null; filterControls.dispose(); csrf = null; current = null; favoritePending = false; close(true); clear(); $("#workspacePagination")?.remove(); logoutButton.remove(); for (const [node, style] of originalTargetStyles) Object.assign(node.style, style); originalTargetStyles.clear(); }
  return { dispose };
}
