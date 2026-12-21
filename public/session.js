const gate = () => document.getElementById("sessionGate");
const shell = () => document.querySelector(".app-shell");
const drawer = () => document.getElementById("detailDrawer");
const backdrop = () => document.getElementById("drawerBackdrop");
const provenance = () => document.getElementById("dataProvenance");
let activeAction = false;
let sessionLookup = false;
let workspace = null;
let workspaceGeneration = 0;
let sessionWorkspaceReady = false;
const message = (code) => ({ 401: "입력 내용을 확인한 뒤 다시 시도해 주세요.", 403: "현재 계정에는 입찰 업무 접근 권한이 없습니다.", 429: "요청이 많습니다. 잠시 후 다시 시도해 주세요.", 503: "인증 서버에 문제가 있습니다. 다시 시도해 주세요." }[code] ?? "인증 상태를 확인할 수 없습니다. 다시 시도해 주세요.");

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", headers: { "content-type": "application/json", ...(options.headers ?? {}) }, ...options });
  let body; try { body = await response.json(); } catch { body = null; }
  if (!response.ok) { const error = new Error(message(response.status)); error.status = response.status; throw error; }
  return body;
}
function render(title, detail, content, error = "") {
  workspaceGeneration += 1;
  workspace?.dispose(); workspace = null;
  gate().hidden = false; shell().hidden = true; drawer().hidden = true; backdrop().hidden = true; provenance().hidden = true;
  const root = gate();
  root.replaceChildren();
  const card = document.createElement("div"); card.className = "session-card";
  const eyebrow = document.createElement("p"); eyebrow.className = "session-eyebrow"; eyebrow.textContent = "입찰 업무 공간 / 본인 확인";
  const heading = document.createElement("h1"); heading.tabIndex = -1; heading.textContent = title;
  const copy = document.createElement("p"); copy.className = "session-copy"; copy.textContent = detail;
  card.append(eyebrow, heading, copy);
  if (error) { const note = document.createElement("p"); note.className = "session-error"; note.role = "alert"; note.textContent = error; card.append(note); }
  if (content) card.append(content);
  const safety = document.createElement("p"); safety.className = "session-safety"; safety.textContent = "회사 회원 계정으로만 로그인할 수 있습니다."; card.append(safety);
  root.append(card); heading.focus();
}
function form(fields, submit, onSubmit) {
  const node = document.createElement("form"); node.className = "session-form";
  for (const field of fields) {
    const label = document.createElement("label"); label.htmlFor = field.id; label.textContent = field.label;
    const input = document.createElement("input"); Object.assign(input, field); delete input.label;
    label.append(input); node.append(label);
  }
  const button = document.createElement("button"); button.type = "submit"; button.className = "button"; button.textContent = submit; node.append(button);
  node.addEventListener("submit", async (event) => { event.preventDefault(); if (activeAction || button.disabled) return; activeAction = true; button.disabled = true; button.textContent = "처리 중…"; try { await onSubmit(node); } catch (error) { if (error.status === 403) forbidden(error.message); else render("다시 확인해 주세요", "입력 또는 서버 상태를 확인한 뒤 재시도할 수 있습니다.", form(fields, submit, onSubmit), error.message); } finally { for (const input of node.querySelectorAll('input[type="password"], input[name="code"]')) input.value = ""; activeAction = false; button.disabled = false; button.textContent = submit; } });
  return node;
}
function signIn(reason = "") {
  render("로그인", "오늘의 입찰 업무로 들어가기 전에 본인을 확인합니다.", form([
    { id: "sessionEmail", name: "email", label: "회사 이메일", type: "email", autocomplete: "username", required: true, maxLength: 254 },
    { id: "sessionPassword", name: "password", label: "비밀번호", type: "password", autocomplete: "current-password", required: true, minLength: 1, maxLength: 128 },
    { id: "sessionRemember", name: "rememberMe", label: "이 기기에서 로그인 유지", type: "checkbox" },
  ], "로그인", async (node) => { const next = await api("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email: node.email.value, password: node.password.value, rememberMe: node.rememberMe.checked }) }); if (next.next === "VERIFY_MFA") verify(); else if (next.next === "CHECK_SESSION") await checkSession(); else enroll(); }), reason);
}
function enroll(error = "") {
  render("인증 앱 등록", "인증 앱을 연결해 업무 접근을 보호합니다.", form([{ id: "enrollPassword", name: "password", label: "현재 비밀번호", type: "password", autocomplete: "current-password", required: true, minLength: 12, maxLength: 128 }], "등록 정보 보기", async (node) => {
    const setup = await api("/api/auth/two-factor/enable", { method: "POST", body: JSON.stringify({ password: node.password.value }) }); setupView(setup);
  }), error);
}
function setupView(setup) {
  const content = document.createElement("div"); content.className = "session-setup";
  const uri = new URL(setup.totpURI);
  const secretLabel = document.createElement("label"); secretLabel.htmlFor = "totpSecret"; secretLabel.textContent = "인증 앱 수동 등록 키";
  const secret = document.createElement("input"); secret.id = "totpSecret"; secret.readOnly = true; secret.value = uri.searchParams.get("secret") ?? ""; secretLabel.append(secret);
  const codes = document.createElement("pre"); codes.textContent = setup.backupCodes.join("\n");
  const check = document.createElement("input"); check.type = "checkbox"; check.id = "setupConfirmed";
  const checkLabel = document.createElement("label"); checkLabel.htmlFor = check.id; checkLabel.append(check, document.createTextNode(" 인증 앱에 등록 정보를 저장했습니다."));
  const next = document.createElement("button"); next.className = "button"; next.type = "button"; next.textContent = "인증 코드 입력"; next.disabled = true;
  check.addEventListener("change", () => { next.disabled = !check.checked; });
  next.addEventListener("click", () => { secret.value = ""; codes.textContent = ""; verify(); });
  content.append(secretLabel, codes, checkLabel, next); render("인증 앱 등록", "등록 정보와 복구 코드는 이번 화면에서만 확인할 수 있습니다.", content);
}
function verify(error = "") {
  const content = document.createElement("div");
  const totp = form([{ id: "totpCode", name: "code", label: "인증 앱 코드", type: "text", autocomplete: "one-time-code", inputMode: "numeric", pattern: "[0-9]{6}", required: true, maxLength: 6 }], "코드 확인", async (node) => { await api("/api/auth/two-factor/verify-totp", { method: "POST", body: JSON.stringify({ code: node.code.value }) }); sessionCheck(); });
  const backup = form([{ id: "backupCode", name: "code", label: "복구 코드", type: "text", autocomplete: "one-time-code", required: true, maxLength: 128 }], "복구 코드 확인", async (node) => { await api("/api/auth/two-factor/verify-backup-code", { method: "POST", body: JSON.stringify({ code: node.code.value }) }); sessionCheck(); });
  content.append(totp, backup); render("인증 코드 확인", "인증 앱 코드 또는 복구 코드 하나를 입력하세요.", content, error);
}
async function checkSession(initial = false) {
  const state = await api("/api/session", { method: "GET", headers: {} });
  if (state.state === "READY") sessionWorkspaceReady ? ready() : legacyReady(); else if (state.state === "ENROLL_MFA") enroll(); else signIn(initial ? "" : "인증 과정이 새로 시작되었습니다. 다시 로그인해 주세요.");
}
function sessionCheck(error = "") { const button = document.createElement("button"); button.className = "button"; button.type = "button"; button.textContent = "인증 상태 다시 확인"; button.addEventListener("click", () => checkSessionOnly(button)); render("인증 상태 확인", "코드는 처리되었습니다. 인증 상태만 다시 확인합니다.", button, error); if (!error) checkSessionOnly(button); }
async function checkSessionOnly(button) {
  if (sessionLookup) return;
  sessionLookup = true;
  if (button) button.disabled = true;
  try { await checkSession(); }
  catch (error) { if (error.status === 403) forbidden(error.message); else sessionCheck(error.message); }
  finally { sessionLookup = false; if (button?.isConnected) button.disabled = false; }
}
async function ready(error = "") {
  const generation = ++workspaceGeneration;
  workspace?.dispose(); workspace = null;
  gate().hidden = true; shell().hidden = false; drawer().hidden = true; backdrop().hidden = true; provenance().hidden = true;
  try {
    const module = await import("./workspace.js");
    if (generation !== workspaceGeneration) return;
    const candidate = await module.startWorkspace({
      onSessionLost(status) { if (generation !== workspaceGeneration) return; workspace = null; shell().hidden = true; status === 403 ? forbidden() : signIn(); },
      async onLogout() { if (generation !== workspaceGeneration || activeAction) return; activeAction = true; workspace?.dispose(); workspace = null; shell().hidden = true; gate().hidden = false; try { await api("/api/auth/sign-out", { method: "POST", body: "{}" }); signIn(); } catch (failure) { logoutRetry(failure.message); } finally { activeAction = false; } },
    });
    if (generation !== workspaceGeneration) { candidate.dispose(); return; }
    workspace = candidate;
  } catch { if (generation === workspaceGeneration) runtimeError(); }
}
function logoutRetry(error = "") { const button = document.createElement("button"); button.className = "button secondary"; button.type = "button"; button.textContent = "로그아웃 다시 시도"; button.addEventListener("click", async () => { if (activeAction) return; activeAction = true; button.disabled = true; try { await api("/api/auth/sign-out", { method: "POST", body: "{}" }); signIn(); } catch (failure) { logoutRetry(failure.message); } finally { activeAction = false; if (button.isConnected) button.disabled = false; } }); render("로그아웃 확인 필요", "업무 화면은 닫혔습니다. 로그아웃을 다시 시도해 주세요.", button, error); }
function legacyReady(error = "") {
  const content = document.createElement("div"); const line = document.createElement("p"); line.className = "session-ready"; line.textContent = "인증 완료 · 업무 데이터 연결 준비 중";
  const button = document.createElement("button"); button.className = "button secondary"; button.type = "button"; button.textContent = "로그아웃";
  button.addEventListener("click", async () => { button.disabled = true; try { await api("/api/auth/sign-out", { method: "POST", body: "{}" }); signIn(); } catch (failure) { legacyReady(failure.message); } });
  content.append(line, button); render("인증 완료", "업무 데이터는 다음 연결 단계에서 제공됩니다.", content, error);
}
export async function bootSession() {
  try {
    const runtime = await fetch("/api/runtime", { credentials: "same-origin", cache: "no-store" }).then((response) => response.ok ? response.json() : Promise.reject());
    const local = runtime && runtime.authMode === "LOCAL_DEVELOPMENT" && runtime.workspaceReady === true && ["LIVE", "SYNTHETIC"].includes(runtime.dataMode);
    const session = runtime && runtime.authMode === "SESSION" && typeof runtime.workspaceReady === "boolean" && runtime.dataMode === "LIVE";
    if (local) { gate().hidden = true; shell().hidden = false; drawer().hidden = false; backdrop().hidden = true; provenance().hidden = false; return true; }
    if (!session) throw new Error("RUNTIME_INVALID");
    sessionWorkspaceReady = runtime.workspaceReady; workspace?.dispose(); workspace = null; shell().hidden = true; drawer().hidden = true; backdrop().hidden = true; provenance().hidden = true;
    try { await checkSession(true); } catch (error) { error.status === 403 ? forbidden() : runtimeError(); }
    return false;
  } catch { runtimeError(); return false; }
}
function runtimeError() { const button = document.createElement("button"); button.className = "button"; button.type = "button"; button.textContent = "실행 환경 다시 확인"; button.addEventListener("click", () => location.reload()); render("실행 환경 확인 필요", "안전하게 업무 화면을 열 수 없습니다. 설정을 확인한 뒤 다시 시도해 주세요.", button); }
function forbidden(error = "") { const content = document.createElement("div"); const button = document.createElement("button"); button.className = "button secondary"; button.type = "button"; button.textContent = "로그아웃"; button.addEventListener("click", async () => { if (activeAction) return; activeAction = true; button.disabled = true; try { await api("/api/auth/sign-out", { method: "POST", body: "{}" }); signIn(); } catch (failure) { forbidden(failure.message); } finally { activeAction = false; button.disabled = false; } }); content.append(button); render("접근 권한 확인 필요", "현재 계정의 입찰 업무 권한을 확인할 수 없습니다.", content, error); }
