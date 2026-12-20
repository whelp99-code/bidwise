import assert from "node:assert/strict";
import test from "node:test";
import { buttonWithId, fail, ok, tick, workspaceHarness } from "./helpers/workspace-dom.mjs";

const observed = "2026-09-08T01:00:00Z";
test('workspace respects invitation logout veto then disposes before invoking logout',async()=>{
 let allow=false;const events=[];
 const h=workspaceHarness({invitationModule:{mountInvitations:()=>({canLogout(){events.push('check');return allow;},dispose(){events.push('dispose');}})}});
 const starting=h.start({onSessionLost:()=>{},onLogout:async()=>events.push('logout')});
 await tick();h.requests[0].resolve(ok({csrfToken:'synthetic'}));
 await tick();h.requests[1].resolve(ok({items:[],total:0,evaluationAt:'2026-09-08T00:00:00.000Z',nextCursor:null,asOf:'2026-09-08T00:00:00.000Z'}));
 const workspace=await starting;
 try{
  const button=h.created.find(n=>n.id==='workspaceLogout');
  await button.fire('click');assert.deepEqual(events,['check']);assert(button.isConnected);
  allow=true;await button.fire('click');assert.deepEqual(events,['check','check','dispose','logout']);assert(!button.isConnected);
  await button.fire('click');assert.deepEqual(events,['check','check','dispose','logout']);
 }finally{workspace.dispose();}
});
const latest = "2026-09-08T03:00:00Z";
const row = { lmtSno: "1", rgstDt: "2026-09-08 09:30:00", prtcptPsblRgnNm: "서울특별시", lmtGrpNo: "2", lcnsLmtNm: "정보통신공사업", permsnIndstrytyList: null, indstrytyMfrcFldList: "[정보통신]^주력분야" };
function entry(kind, status = "READY", overrides = {}) {
  return { status, snapshot: { kind, tenderId: "A", revisionId: "revision-A", quality: "RESTRICTIONS_PRESENT", items: [{ ...row }] }, observedAt: observed,
    lastAttempt: { status: ["READY", "EMPTY_UNVERIFIED"].includes(status) ? "SUCCEEDED" : status, startedAt: latest, completedAt: status === "RUNNING" ? null : latest }, ...overrides };
}
function detail(supplements, id = "A") {
  // Keep the actual detail validator: omitted required fields are not nulls.
  return { tender: { id, official: { title: `공고 ${id}`,agency:null,sourceUrl:null,deadline:null,amount:null }, internal: { status: "NEW", favorite: false, version: 1 }, source: { revisionId: `revision-${id}`,firstSeenAt:null }, derived: { eligibility: "UNKNOWN", score: null }, allowedActions: [], supplements }, asOf: new Date(latest).toISOString() };
}
async function start(options) {
  const h = workspaceHarness(options);
  const lost = [];
  const starting = h.start({ onSessionLost: (status) => lost.push(status), onLogout: async () => {} });
  await tick(); h.requests[0].resolve(ok({ csrfToken: "test-csrf" }));
  await tick(); h.requests[1].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: latest }));
  const workspace = await starting;
  return { h, lost, workspace };
}
async function requestDetail(h, id = "A") {
  await h.ids.tenderRows.fire("click", { target: buttonWithId(id) });
  await tick();
  return h.requests.at(-1);
}
async function show(h, data) {
  const request = await requestDetail(h, data.tender.id);
  request.resolve(ok(data)); await tick();
}
const sections = (h) => h.ids.drawerContent.children[0].children.filter((node) => node.dataset.supplementKind);
const rendered = (h) => h.liveText();

test('detail missing-deadline caution is separate from restrictions and disappears for a known deadline',async()=>{
 const {h,workspace}=await start();
 try{
  const missing=detail(undefined);missing.tender.official.sourceUrl='https://www.g2b.go.kr/';await show(h,missing);
  const official=h.ids.drawerContent.children[0],notice=official.children.find(n=>n.className==='safety-note deadline-review-notice');
  assert.ok(notice.textContent.includes('참여·제출 일정을 확정하지 마세요'));assert.equal(official.children.find(n=>n.textContent==='원문 공고 열기').rel,'noopener noreferrer');
  const known=detail(undefined,'B');known.tender.official.deadline='2026-09-13T00:00:00.000Z';await show(h,known);
  assert.equal(h.ids.drawerContent.children[0].children.some(n=>n.className==='safety-note deadline-review-notice'),false);
  assert.equal(h.requests.length,4);assert.equal(h.sinks.innerHTML,0);
 }finally{workspace.dispose();}
});

test('in-place workflow refresh reconciles both deadline transitions and official revision without reopening',async()=>{
 let refresh;const {h,workspace}=await start({workflowModule:{mountWorkflowDetail:({onChanged})=>{refresh=onChanged;return{canLeave:()=>true,dispose(){}};}}});
 try{
  await show(h,detail(undefined));const official=h.ids.drawerContent.children[0];
  for(const [i,deadline]of ['2026-09-13T00:00:00.000Z',null].entries()){
   const value=detail(undefined).tender;value.official.deadline=deadline;value.official.title=`갱신 ${i}`;value.source.revisionId=`new-revision-${i}`;refresh(value);await tick();
   assert.equal(h.ids.drawerContent.children[0],official);assert.equal(official.children.some(n=>n.className==='safety-note deadline-review-notice'),deadline===null);
   assert.ok(rendered(h).includes(`new-revision-${i}`));assert.ok(!official.children.some(n=>String(n.textContent).includes('revision-A')));assert.equal(h.ids.drawerTitle.textContent,`갱신 ${i}`);
   h.requests.at(-1).resolve(ok({items:[],total:0,evaluationAt:latest,asOf:latest,nextCursor:null}));await tick();
  }
 }finally{workspace.dispose();}
});

test("detail renders both actual contract kinds, groups, optional null and source times without extra HTTP", async () => {
  const { h, workspace } = await start();
  const licenses = entry("licenses"); licenses.snapshot.items.push({ ...row, lmtGrpNo: "3", lmtSno: "2" });
  await show(h, detail({ regions: entry("regions"), licenses }));
  assert.equal(h.requests.length, 3);
  assert.deepEqual(sections(h).map((node) => node.dataset.supplementKind), ["regions", "licenses"]);
  for (const value of ["참가 가능 지역", "면허·업종 제한", "서울특별시", "정보통신공사업", "허용업종", "주력분야", "미기재", "[정보통신]^주력분야", "원천 등록 시각(KST)", row.rgstDt, "마지막 성공 확인", "최근 시도", "참여 가능 여부는 미확인"]) assert.ok(rendered(h).includes(value), value);
  assert.equal(sections(h)[1].children.filter((node) => node.type === "article").length, 2);
  assert.ok(rendered(h).includes("그룹:  3"));
  assert.equal(h.ids.drawerContent.children[1].children.at(-1).textContent, "관심 등록");
  workspace.dispose();
});

test("all six collection states remain distinct and never imply unrestricted eligibility", async () => {
  const expected = { READY: "제한 정보 수집 완료", NOT_COLLECTED: "아직 수집하지 않음", EMPTY_UNVERIFIED: "조회 결과 0행 · 제한 여부 미확인", RUNNING: "수집 중", FAILED: "최근 수집 실패", INTERRUPTED: "수집 중단" };
  for (const [status, label] of Object.entries(expected)) {
    const { h, workspace } = await start();
    const region = entry("regions", status);
    if (status === "NOT_COLLECTED") Object.assign(region, { snapshot: null, observedAt: null, lastAttempt: null });
    if (status === "EMPTY_UNVERIFIED") Object.assign(region.snapshot, { items: [], quality: "EMPTY_UNVERIFIED" });
    if (["RUNNING", "FAILED", "INTERRUPTED"].includes(status)) region.snapshot = null;
    await show(h, detail({ regions: region }));
    assert.ok(rendered(h).includes(label), status);
    assert.ok(!rendered(h).includes("제한 없음"));
    assert.ok(!rendered(h).includes("참여 가능 판정"));
    if (status !== "READY") assert.ok(!rendered(h).includes("서울특별시"));
    workspace.dispose();
  }
});

test("failed, interrupted and running attempts retain explicitly older successful data and separate times", async () => {
  for (const status of ["FAILED", "INTERRUPTED", "RUNNING"]) {
    const { h, workspace } = await start();
    await show(h, detail({ regions: entry("regions", status) }));
    assert.ok(rendered(h).includes("이전 성공 수집 정보 · 최신 시도와 별도"));
    assert.ok(rendered(h).includes("서울특별시"));
    const dateLines = sections(h)[0].children.filter((node) => node.children[0]?.textContent === "마지막 성공 확인: " || node.children[0]?.textContent === "최근 시도: ");
    assert.equal(dateLines.length, 2);
    assert.notEqual(dateLines[0].children[1].textContent, dateLines[1].children[1].textContent);
    assert.ok(dateLines[0].children[1].textContent.includes("10:00"));
    assert.ok(dateLines[1].children[1].textContent.includes("12:00"));
    workspace.dispose();
  }
});

test("missing supplement contract is compatible with legacy details", async () => {
  const { h, workspace } = await start();
  await show(h, detail(undefined));
  assert.equal(sections(h).length, 2);
  assert.ok(rendered(h).includes("아직 수집하지 않음"));
  assert.ok(rendered(h).includes("내부 판단"));
  workspace.dispose();
});

test("unknown and inconsistent snapshots fail closed without rendering their row values", async () => {
  const variants = [
    (e) => { e.status = "invented-status"; },
    (e) => { e.snapshot.tenderId = "B"; },
    (e) => { e.snapshot.revisionId = "old-revision"; },
    (e) => { e.snapshot.kind = "licenses"; },
    (e) => { e.snapshot.items = {}; },
    (e) => { e.snapshot.items = [null]; },
    (e) => { e.snapshot.items[0].prtcptPsblRgnNm = { unsafe: true }; },
    (e) => { e.snapshot.items = []; },
    (e) => { e.snapshot.quality = "EMPTY_UNVERIFIED"; },
    (e) => { e.status = "NOT_COLLECTED"; },
    (e) => { e.snapshot = null; },
    (e) => { e.observedAt = "not-a-date"; },
    (e) => { e.lastAttempt.status = "FAILED"; },
  ];
  for (const mutate of variants) {
    const { h, workspace } = await start(); const region = entry("regions"); mutate(region);
    await show(h, detail({ regions: region }));
    assert.ok(rendered(h).includes("제한 정보를 확인할 수 없습니다."));
    assert.ok(!rendered(h).includes("서울특별시"));
    assert.equal(sections(h)[0].children.filter((node) => node.type === "article").length, 0);
    workspace.dispose();
  }
});

test("upstream markup and 4000-character optional fields are literal wrapped text, with zero sinks or storage", async () => {
  const { h, workspace } = await start(); const licenses = entry("licenses");
  licenses.snapshot.items[0].lcnsLmtNm = '<img src=x onerror="globalThis.injected=true">';
  licenses.snapshot.items[0].permsnIndstrytyList = "가".repeat(4000);
  await show(h, detail({ licenses }));
  assert.ok(rendered(h).includes(licenses.snapshot.items[0].lcnsLmtNm));
  assert.ok(rendered(h).includes("가".repeat(4000)));
  assert.deepEqual(h.sinks, { innerHTML: 0, outerHTML: 0, insertAdjacentHTML: 0 });
  assert.ok(Object.values(h.storageAttempts).every((count) => count === 0));
  for (const section of sections(h)) for (const item of section.children.filter((node) => node.type === "article")) for (const line of item.children) assert.equal(line.style.overflowWrap, "anywhere");
  assert.equal(h.created.filter((node) => node.type === "img").length, 0);
  workspace.dispose();
});

test("late A response cannot replace B restrictions", async () => {
  const { h, workspace } = await start();
  const a = await requestDetail(h, "A"); const b = await requestDetail(h, "B");
  const region = entry("regions"); region.snapshot.tenderId = "B"; region.snapshot.revisionId = "revision-B"; region.snapshot.items[0].prtcptPsblRgnNm = "B 지역";
  b.resolve(ok(detail({ regions: region }, "B"))); await tick();
  a.resolve(ok(detail({ regions: entry("regions") }))); await tick();
  assert.ok(rendered(h).includes("B 지역")); assert.ok(!rendered(h).includes("서울특별시"));
  workspace.dispose();
});

test("dispose and actual logout control erase restriction DOM and ignore late detail", async () => {
  for (const logout of [false, true]) {
    const { h, workspace } = await start({ lateAfterAbort: true });
    await show(h, detail({ regions: entry("regions") }));
    assert.ok(rendered(h).includes("서울특별시"));
    const late = await requestDetail(h);
    if (logout) await h.created.find((node) => node.id === "workspaceLogout").fire("click"); else workspace.dispose();
    late.resolve(ok(detail({ regions: entry("regions") }))); await tick();
    assert.equal(h.ids.drawerContent.children.length, 0);
    assert.ok(!rendered(h).includes("서울특별시"));
    assert.equal(h.requests.length, 4);
  }
});

test("401 and 403 clear restrictions and report session loss without retries", async () => {
  for (const status of [401, 403]) {
    const { h, lost } = await start();
    await show(h, detail({ regions: entry("regions") }));
    const next = await requestDetail(h); next.resolve(fail(status)); await tick();
    assert.deepEqual(lost, [status]); assert.equal(h.requests.length, 4);
    assert.equal(h.ids.drawerContent.children.length, 0);
    assert.ok(!rendered(h).includes("서울특별시"));
  }
});
