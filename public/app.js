const draft = {
  query: "",
  name: "",
  note: "",
  handoverNote: "",
  photo: "",
  cainiaoPhoto: "",
  pddPhoto: "",
  stockPhoto: "",
  correctsId: "",
  stock: [{ name: "", qty: "", unit: "件" }],
  stockNote: "",
  roster: {},
  profile: { name: "", start: "", end: "", note: "" },
  clockDate: "",
  clockTime: "",
  exemptNote: "",
  voidReason: {},
  viewer: "",
  loginUser: "",
  loginPass: "",
  hoursOpen: false,
};

let state = null;
let session = null;
let authReady = false;
let view = "home";
let shopId = null;
let errorMsg = "";
let toast = "";
let punchResult = "";
let busy = false;
let clockOpen = false;
let openCards = new Set();

const CHIP = {
  已打卡: "ok",
  遲到已見: "late",
  未到期: "wait",
  系統未見: "miss",
  已預警: "alert",
  已豁免: "exempt",
  老闆已確認: "confirm",
  休息: "rest",
  時間未知: "unknown",
  未落班: "miss",
  正式落班: "ok",
  提早交接: "hand",
};

const TYPE = { in: "上班", out: "正式落班", handover: "提早交接", stock: "盤庫", delivery: "上架完成", stocktake: "菜鳥盤庫相" };
const PHOTO_PICKERS = {
  "pick-cainiao-shelf": "cainiao-shelf-lib",
  "pick-pdd-shelf": "pdd-shelf-lib",
  "pick-stock-photo": "stock-lib",
  "pick-library": "cainiao-shelf-lib",
};
let pickerOpen = false;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function chips(list) {
  return `<span class="chips">${(list || [])
    .map((chip) => `<span class="chip ${CHIP[chip] || ""}">${esc(chip)}</span>`)
    .join("")}</span>`;
}

function findLine(id) {
  if (!state || !id) return null;
  return (
    state.lines.find((line) => line.id === id) ||
    state.paused.find((line) => line.id === id) ||
    state.unknown.find((line) => line.id === id) ||
    null
  );
}

function ownerSecret() {
  const match = location.pathname.match(/^\/manage\/([^/]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function isOwnerPortal() {
  return Boolean(ownerSecret());
}

function isShopSession() {
  return session && session.role === "shop";
}

function isOwnerSession() {
  return session && session.role === "owner";
}

let lastSig = "";
const READ_TIMEOUT_MS = 5000;
const READ_IMMEDIATE_RETRIES = 3;
const READ_SLOW_RETRY_MS = 8000;
let loadSeq = 0;
let slowLoadTimer = 0;

async function readJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetch(path, { signal: controller.signal, cache: "no-store" });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new Error("讀資料失敗");
    }
    return { response, data };
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error("讀資料逾時");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withImmediateRetries(fn) {
  let lastError = null;
  for (let attempt = 0; attempt <= READ_IMMEDIATE_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function scheduleSlowLoadRetry() {
  if (slowLoadTimer) return;
  slowLoadTimer = setTimeout(() => {
    slowLoadTimer = 0;
    load().catch(() => {});
  }, READ_SLOW_RETRY_MS);
}

function clearSlowLoadRetry() {
  if (!slowLoadTimer) return;
  clearTimeout(slowLoadTimer);
  slowLoadTimer = 0;
}

async function loadSession() {
  const { response, data } = await readJson("/api/session");
  if (!response.ok || !data) throw new Error((data && data.error) || "讀唔到登入狀態");
  session = data.session && data.session.role ? data.session : null;
  authReady = true;
}

async function loadOnce(seq) {
  await withImmediateRetries(() => loadSession());
  if (seq !== loadSeq) return;
  if (!session || (isOwnerPortal() && session.role !== "owner")) {
    state = null;
    document.body.dataset.ready = "1";
    render();
    return;
  }
  const loaded = await withImmediateRetries(async () => {
    const { response, data } = await readJson("/api/state");
    if (response.status === 401) return { unauthorized: true };
    if (!response.ok || !data || data.error) throw new Error((data && data.error) || "讀唔到試用資料");
    return { data };
  });
  if (seq !== loadSeq) return;
  if (loaded.unauthorized) {
    session = null;
    state = null;
    render();
    return;
  }
  const data = loaded.data;
  state = data;
  if (data.session) session = data.session;
  if (isShopSession()) {
    view = "shop";
    const ids = session.lineIds || [];
    if (ids.length === 1) shopId = ids[0];
    else if (shopId && !ids.includes(shopId)) shopId = null;
  }
  if (punchResult && !successStillPresent()) {
    punchResult = "";
  }
  const sig = `${state.revision}|${state.clock.label}|${state.clock.mode}|${state.photoChecksPending ? "pending" : "ready"}`;
  if (sig === lastSig && document.body.dataset.ready === "1") {
    schedulePhotoCheckFollowup();
    return;
  }
  lastSig = sig;
  document.body.dataset.ready = "1";
  render();
  schedulePhotoCheckFollowup();
}

async function load() {
  const seq = ++loadSeq;
  try {
    await loadOnce(seq);
    if (seq === loadSeq) {
      clearSlowLoadRetry();
      if (errorMsg === "讀資料較慢，稍後再試") errorMsg = "";
    }
  } catch (error) {
    if (seq !== loadSeq) return;
    errorMsg = "讀資料較慢，稍後再試";
    authReady = true;
    render();
    scheduleSlowLoadRetry();
    throw error;
  }
}

let photoCheckFollowups = 0;
let photoCheckTimer = 0;
function schedulePhotoCheckFollowup() {
  if (!state || !state.photoChecksPending) {
    photoCheckFollowups = 0;
    return;
  }
  if (photoCheckFollowups >= 6 || photoCheckTimer) return;
  photoCheckTimer = setTimeout(() => {
    photoCheckTimer = 0;
    if (document.hidden || typing() || busy || draft.viewer || pickerOpen) {
      schedulePhotoCheckFollowup();
      return;
    }
    photoCheckFollowups += 1;
    load().catch(() => {});
  }, 2000);
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || "動作失敗");
  if (data.state) state = data.state;
  return data;
}

function lineHistory(lineId) {
  const line = findLine(lineId);
  return (line && line.history) || [];
}

function successStillPresent() {
  if (!punchResult || !shopId) return true;
  const name = draft.name.trim();
  const rows = lineHistory(shopId).filter((row) => !row.voided && (!name || row.staffName === name));
  if (punchResult.startsWith("已上班打卡")) return rows.some((row) => row.type === "in");
  if (punchResult.includes("落班") || punchResult.includes("交接")) {
    return rows.some((row) => row.type === "out" || row.type === "handover");
  }
  return true;
}

function requireHistory(lineId, predicate, message) {
  if (!lineHistory(lineId).some(predicate)) throw new Error(message);
}

function render() {
  const root = document.getElementById("app");
  const y = window.scrollY;
  const loggedIn = session && !(isOwnerPortal() && session.role !== "owner");
  root.innerHTML = `${header()}${errorMsg ? `<div class="banner">${esc(errorMsg)}</div>` : ""}${
    toast ? `<div class="toast">${esc(toast)}</div>` : ""
  }${loggedIn ? body() : loginScreen()}${loggedIn ? nav() : ""}${viewer()}`;
  window.scrollTo(0, y);
}

function loginScreen() {
  if (!authReady) return `<div class="pad"><p>載入緊…</p></div>`;
  const owner = isOwnerPortal();
  return `<section class="home-card"><p class="kicker">${owner ? "老闆管理" : "舖頭登入"}</p><h2>${owner ? "老闆管理登入" : "舖頭打卡登入"}</h2><p class="hint">${
    owner
      ? "呢條係老闆專用管理連結。要用老闆帳號同密碼，舖頭密碼入唔到。"
      : "每間舖用自己嘅帳號登入，只可以為自己舖頭打卡。"
  }</p><label class="field">帳號<input data-bind="login-user" value="${esc(draft.loginUser)}" autocomplete="username"></label><label class="field">密碼<input data-bind="login-pass" type="password" value="${esc(draft.loginPass)}" autocomplete="current-password"></label><button class="primary" data-action="login">登入</button><p class="hint">而家已經係實際用得。</p></section>`;
}

function header() {
  const alerts = state && isOwnerSession() ? state.notifications.active.length : 0;
  const who = session && session.label ? esc(session.label) : "";
  const sub = isShopSession() ? `<p>只可以為自己舖頭打卡</p>` : "";
  const badgeBits = [];
  if (who) badgeBits.push(who);
  if (alerts) badgeBits.push(`${alerts} 個警示`);
  const badge = badgeBits.length ? `<span class="badge">${badgeBits.join(" · ")}</span>` : "";
  const logout = session ? `<button class="tiny" data-action="logout">登出</button>` : "";
  return `<header class="top"><div class="brand"><button data-action="go" data-view="${isShopSession() ? "shop" : "home"}"><h1>自提點打卡</h1>${sub}</button>${badge}${logout}</div></header>`;
}

function body() {
  if (!state) return `<div class="pad"><p>${errorMsg ? esc(errorMsg) : "載入緊…"}</p></div>`;
  if (isShopSession()) return shopId ? shopDetail() : shopList();
  if (view === "board") return `${clockBar()}${board()}`;
  if (view === "shop") return `${clockBar(true)}${shopId ? shopDetail() : shopList()}`;
  return home();
}

function home() {
  return `<section class="home-card"><p class="kicker">SUN 自己試</p><h2>打卡</h2><p class="hint">一部電話可以轉舖頭畫面同老闆看板。示範資料會標明，重置就返去原點。紀錄存在試用伺服器，重新載入唔會冇。</p><div class="split" style="margin-top:12px"><button class="primary" data-action="go" data-view="shop">舖頭電話</button><button class="ghost" data-action="go" data-view="board">老闆看板</button></div></section>
  <section class="panel pad"><h3>第一階段</h3><p class="hint">上班唔使影相、正式落班同提早交接分開、盤庫、開舖未見打卡就預警。上架完成一定要影相。遲到照記，只有老闆先可以標已豁免。</p></section>`;
}

function clockBar(compact) {
  const clock = state.clock;
  const mode = clock.mode === "real" ? "真實香港時間" : "示範時鐘，打卡會用呢個時間";
  return `<section class="clockbar"><strong>${esc(clock.label)}</strong><div class="sub">${esc(mode)} · 真實而家 ${esc(clock.real)}</div>
    <div class="clock-actions"><button class="tiny" data-action="add-min" data-min="5">+5 分鐘</button><button class="tiny" data-action="add-min" data-min="15">+15 分鐘</button><button class="tiny" data-action="toggle-clock">${clockOpen ? "收起" : "跳時間"}</button></div>
    ${clockOpen ? clockMore(compact) : ""}</section>`;
}

function clockMore() {
  return `<div class="more"><p>跳時間只影響個鐘，方便睇開舖、+5、+15。見到返工就停新警示，遲到分鐘照記。收工遲過關門唔當遲到。時間未知同休息日唔出警示。</p>
    <div class="row"><button class="tiny" data-action="jump-time" data-time="14:00">今日 14:00</button><button class="tiny" data-action="jump-time" data-time="14:05">今日 14:05</button><button class="tiny" data-action="jump-time" data-time="14:15">今日 14:15</button><button class="tiny" data-action="jump-time" data-time="15:05">今日 15:05</button></div>
    <div class="row" style="margin-top:8px"><button class="tiny" data-action="preset" data-preset="sunday" data-time="14:55">星期日 14:55</button><button class="tiny" data-action="preset" data-preset="sunday" data-time="15:00">星期日 15:00</button><button class="tiny" data-action="preset" data-preset="sunday" data-time="15:05">星期日 15:05</button><button class="tiny" data-action="preset" data-preset="sunday" data-time="15:15">星期日 15:15</button></div>
    <div class="row" style="margin-top:8px"><button class="tiny" data-action="preset" data-preset="holiday" data-time="13:50">假期 7月1日</button><button class="tiny" data-action="preset" data-preset="real">真實時間</button><button class="tiny" data-action="preset" data-preset="demo">返示範鐘</button><button class="tiny warn" data-action="reset">重置示範</button></div>
    <div class="field"><span>自訂日期同時間</span><input data-bind="clock-date" type="date" value="${esc(draft.clockDate || state.clock.date)}"><input data-bind="clock-time" type="time" value="${esc(draft.clockTime || state.clock.time)}"></div>
    <button class="ghost" data-action="jump-custom">跳去自訂時間</button>
    <p>星期日例子：昌寧 15:00 先開，R73 休息。平日 14:05 可以睇 Q44 第一警示；Q57 示範·moan 個人上班 15:00，14:05 仍然未到期。D41 示範·志偉喺示範鐘 13:50 已經係第二警示。</p></div>`;
}

function shopList() {
  const q = draft.query.trim();
  const active = [...state.lines].sort((a, b) => a.order - b.order).filter((line) => matchLine(line, q));
  if (isShopSession()) {
    const note = active.length > 1 ? "呢個登入可以打自己舖頭嘅線。W32 士多同 W32 自提係兩條線，要分開打。" : "";
    return `<section class="pad"><p class="kicker">舖頭電話</p><h2>${esc(session.label || "自己舖頭")}</h2>${note ? `<p class="hint">${note}</p>` : ""}<div id="shop-list">${active.map(lineButton).join("") || "<p class='hint'>冇可以打卡嘅線</p>"}</div></section>`;
  }
  const paused = state.paused.filter((line) => matchLine(line, q));
  const unknown = state.unknown.filter((line) => matchLine(line, q));
  return `<section class="pad"><p class="kicker">舖頭電話</p><h2>揀舖／線</h2><div class="field"><span>搜尋</span><input id="shop-query" data-bind="query" value="${esc(draft.query)}" placeholder="例如 W32、昌寧、R73"></div><div id="shop-list">${group("監察中", active.map(lineButton).join("") || "<p class='hint'>冇</p>")}${group("暫停跟，唔入每日看板", paused.map((line) => lineButton(line, true)).join("") || "")}${group("時間未知，監察關閉", unknown.map((line) => lineButton(line, true)).join("") || "")}</div></section>`;
}

function matchLine(line, q) {
  if (!q) return true;
  return `${line.title} ${line.place || ""} ${line.alias || ""}`.includes(q);
}

function group(title, html) {
  if (!html) return "";
  return `<p class="kicker">${esc(title)}</p>${html}`;
}

function lineButton(line, off) {
  const hint = line.group === "paused" ? "暫停跟" : line.schedule.kind === "unknown" || line.group === "unknown" ? "時間未知" : line.schedule.kind === "closed" ? "今日休息" : `今日 ${line.schedule.open}–${line.schedule.close}`;
  return `<button class="line-btn ${off ? "off" : ""}" data-action="pick" data-id="${esc(line.id)}"><strong>${esc(line.title)}</strong>${line.alias ? `<small>又叫${esc(line.alias)}</small>` : ""}<small>${esc(line.place || "")} · ${esc(hint)}</small></button>`;
}

const HOURS_GROUPS = [
  { title: "拼多多", slots: [["pdd-wechat", "WeChat 通知相"], ["pdd-platform", "平台更改相"]] },
  { title: "菜鳥", slots: [["cainiao-dingtalk", "釘釘通知相"], ["cainiao-platform", "平台更改相"]] },
  { title: "門口", slots: [["door-hours", "門口營業時間相"]] },
];

function hoursTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function hoursSection(line) {
  const saved = line.hoursPhotos || {};
  const groups = HOURS_GROUPS.map((group) => {
    const slots = group.slots.map(([slot, label]) => {
      const row = saved[slot];
      const photo = row && row.photo
        ? `<img class="hours-thumb" alt="${esc(group.title + label)}" src="${esc(row.photo)}" data-action="view-photo" data-src="${esc(row.photo)}"><p class="meta">已上載 · ${esc(hoursTime(row.at))}</p>`
        : `<p class="meta">未上載</p>`;
      const button = `<button class="ghost hours-upload" data-action="pick-hours-photo" data-slot="${esc(slot)}" type="button">${row ? "重新上載" : "上載相片"}</button>`;
      return `<div class="hours-slot"><p class="hours-label">${esc(label)}</p>${photo}${button}<input class="sr hours-file" data-slot="${esc(slot)}" type="file" accept="image/*"></div>`;
    }).join("");
    return `<p class="kicker hours-group">${esc(group.title)}</p><div class="hours-slots">${slots}</div>`;
  }).join("");
  const toggle = `<button class="ghost hours-change" data-action="toggle-hours" type="button">${draft.hoursOpen ? "收起" : "更改"}</button>`;
  const body = draft.hoursOpen
    ? `<p class="hint">更改營業時間時，同事喺呢度上載相。拼多多要 WeChat 通知相同平台更改相；菜鳥要釘釘通知相同平台更改相；再加一張門口營業時間相。冇做嗰樣就唔使交嗰兩張。上載唔會自動改營業時間。</p>${groups}`
    : "";
  return `<section class="hours-box" id="hours-upload"><div class="hours-head"><h3>營業時間</h3>${toggle}</div>${body}</section>`;
}

function shopDetail() {
  const line = findLine(shopId);
  if (!line) return `<section class="pad"><button class="ghost" data-action="back-shop">返去揀舖</button><p>搵唔到呢條線。</p></section>`;
  const blocked = line.group !== "active" && !line.trialOpen;
  const person = (line.people || []).find((row) => row.name === draft.name.trim());
  const canSwitch = !isShopSession() || (session.lineIds || []).length > 1;
  return `<section class="pad">${canSwitch ? `<button class="tiny" data-action="back-shop">揀另一條線</button>` : ""}<h2>${esc(line.title)}</h2><p class="hint">${esc(line.place || "")}${line.alias ? ` · 又叫${esc(line.alias)}` : ""}<br>${esc(line.schedule.detail || line.pauseNote || line.unknownNote || "")}</p>${line.payrollNote ? `<details class="block"><summary>出糧另記，唔當開門</summary><p class="hint">${esc(line.payrollNote)}</p></details>` : ""}${hoursSection(line)}${blocked ? `<div class="banner">${esc(line.pauseNote || line.unknownNote || "呢條唔收打卡")}</div>` : shopForm(line, person)}${historyBlock(line)}${shelfReview([line])}${closingReview([line])}</section>`;
}

function shopForm(line, person) {
  const named = draft.name.trim();
  return `<label class="field">今日當值姓名<input data-bind="name" value="${esc(draft.name)}" placeholder="今日邊個返，唔好沿用舊名單" autocomplete="off"></label>
    ${person ? personSummary(person) : ""}
    ${punchResult ? `<div class="banner">${esc(punchResult)}</div>` : ""}
    <p class="kicker">上班打卡 · 唔使影相</p>
    <label class="field">備註（可留空）<input data-bind="note" value="${esc(draft.note)}" placeholder="例如頂更、打錯要更正"></label>
    <button class="primary" data-action="submit-in" ${named ? "" : "disabled"}>確認上班</button>
    <p class="kicker">落班</p>
    <label class="field">提早交接備註<input data-bind="handover" value="${esc(draft.handoverNote)}" placeholder="交俾邊個，可留空"></label>
    <div class="split"><button class="ghost" data-action="submit-out" data-kind="out">正式落班</button><button class="warn" data-action="submit-out" data-kind="handover">提早交接</button></div>
    <p class="hint">提早交接唔算正式收工。收工遲過 ${esc(line.schedule.close || "關門")} 唔當遲到。</p>
    ${deliveryForm()}
    ${stockPhotoForm()}`;
}

function personSummary(person) {
  const bits = [person.chip];
  if (person.activeAlert) bits.push("已預警");
  if (person.confirmed) bits.push("老闆已確認");
  if (person.demo) bits.push("示範資料");
  let time = "未見上班";
  if (person.clockIn) {
    time = person.lateMin ? `${person.clockIn.time} 遲到 ${person.lateMin} 分鐘` : person.earlyMin ? `${person.clockIn.time} 早 ${person.earlyMin} 分鐘` : `${person.clockIn.time} 準時`;
  }
  const due = person.start ? `<p class="meta">今日應到 ${esc(person.start)}</p>` : "";
  return `<div class="photo-row">${person.clockIn && person.clockIn.photo ? `<img class="photo" alt="上班相" src="${esc(person.clockIn.photo)}" data-action="view-photo" data-src="${esc(person.clockIn.photo)}">` : ""}<div><div class="chips">${chips(bits)}</div>${due}<p class="meta">上班 ${esc(time)}</p><p class="meta">${esc(person.clockOut.label || "")}</p></div></div>`;
}


function photoSlot(options) {
  const preview = draft[options.draftKey]
    ? `<img class="preview" alt="${esc(options.previewAlt)}" src="${esc(draft[options.draftKey])}"><p class="hint">相已經揀好。撳下面確定掣先會上載。</p><div class="confirm-stack"><button class="primary" data-action="${esc(options.submitAction)}">${esc(options.confirmLabel)}</button><button class="ghost" data-action="${esc(options.clearAction)}">再揀一張</button></div>`
    : `<button class="ghost upload-btn" data-action="${esc(options.pickAction)}">${esc(options.pickLabel)}</button>`;
  return `<div class="upload-card">${preview}</div>`;
}

function deliveryForm() {
  return `<p class="kicker shelf-done">上架完成相片</p><p class="hint">撳上載之後揀相，再撳完成或者 OK，就會見到確定掣。今日當值姓名可以留空。</p><div class="upload-stack">${photoSlot({
    draftKey: "cainiaoPhoto",
    pickAction: "pick-cainiao-shelf",
    pickLabel: "上載菜鳥上架完成相片",
    previewAlt: "菜鳥上架完成相預覽",
    submitAction: "submit-cainiao-shelf",
    confirmLabel: "確定上載菜鳥上架完成相片",
    clearAction: "clear-cainiao-shelf",
  })}${photoSlot({
    draftKey: "pddPhoto",
    pickAction: "pick-pdd-shelf",
    pickLabel: "上載拼多多上架完成相片",
    previewAlt: "拼多多上架完成相預覽",
    submitAction: "submit-pdd-shelf",
    confirmLabel: "確定上載拼多多上架完成相片",
    clearAction: "clear-pdd-shelf",
  })}</div>`;
}

function stockPhotoForm() {
  return `<p class="kicker">收工前菜鳥入庫盤庫相</p><p class="hint">關門前 25 分鐘要交一張菜鳥入庫盤庫相，相入面要見到盤庫率，95% 或以上先達標。呢張唔使拼多多相。揀完相撳完成或者 OK，就會見到確定掣。今日當值姓名可以留空。</p>${photoSlot({
    draftKey: "stockPhoto",
    pickAction: "pick-stock-photo",
    pickLabel: "上載菜鳥盤庫相",
    previewAlt: "菜鳥盤庫相預覽",
    submitAction: "submit-stock-photo",
    confirmLabel: "確定上載菜鳥盤庫相",
    clearAction: "clear-stock-photo",
  })}`;
}


function minutesOfClock(value) {
  const parts = String(value || "").split(":");
  if (parts.length < 2) return null;
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

function arrivalFor(line, row) {
  if (!line || !row || row.type !== "in" || row.voided) return null;
  if (!line.schedule || line.schedule.kind !== "open") return { due: null, closed: true };
  const person = (line.people || []).find((item) => item.name === row.staffName);
  const due = (person && person.start) || line.schedule.open || null;
  const at = minutesOfClock(row.time);
  const dueMin = minutesOfClock(due);
  if (!due || at == null || dueMin == null) return { due: null };
  const delta = at - dueMin;
  return { due, lateMin: delta > 0 ? delta : 0, earlyMin: delta < 0 ? -delta : 0 };
}

function arrivalText(info) {
  if (!info || info.closed) return "今日唔使計應到時間";
  if (!info.due) return "今日應到時間未知";
  if (info.lateMin) return `今日應到 ${info.due}，遲到 ${info.lateMin} 分鐘`;
  if (info.earlyMin) return `今日應到 ${info.due}，早 ${info.earlyMin} 分鐘`;
  return `今日應到 ${info.due}，準時`;
}


function shelfPhotos(line) {
  return (line.history || []).filter((row) => row.type === "delivery" && !row.voided && !row.demo && row.photo);
}

function shelfVerdict(line) {
  const photos = shelfPhotos(line);
  const material = photos.find((row) => row.shelfCheck && row.shelfCheck.kind === "material" && row.shelfCheck.ok);
  const pdd = photos.find((row) => row.shelfCheck && row.shelfCheck.kind === "pdd" && row.shelfCheck.ok);
  const pending = photos.some((row) => row.shelfCheck && row.shelfCheck.pending);
  const gaps = [];
  if (pending && (!material || !pdd)) gaps.push("核對緊");
  if (!material) gaps.push("菜鳥中間未見今日入庫數字");
  if (!pdd) gaps.push("拼多多相右手邊未見入庫量數字");
  return { photos, material, pdd, pending, complete: !!material && !!pdd, gaps };
}

function shelfReview(lines) {
  const clock = (state && state.clock) || {};
  const time = clock.time || "";
  const before = !time || time < "15:00";
  const scoped = (lines || []).filter((line) => line.group !== "paused" && line.group !== "unknown");
  const due = scoped.filter((line) => !line.schedule || line.schedule.kind !== "closed");
  const missing = due.filter((line) => !shelfVerdict(line).complete);
  const when = before
    ? `而家試用時間 ${esc(time || "未知")}，未到三點。三點先核對，未到三點唔通知 Alice。`
    : `而家試用時間 ${esc(time)}，已到三點，開始核對菜鳥同拼多多。`;
  const blocks = scoped.map((line) => {
    const verdict = shelfVerdict(line);
    const closed = line.schedule && line.schedule.kind === "closed";
    let status = "";
    if (closed) status = "今日休息，唔使交上架相";
    else if (verdict.complete) status = "已交齊，菜鳥中間有今日入庫數字，拼多多右手邊有入庫量數字";
    else if (verdict.pending) status = `核對緊，${verdict.gaps.join("；")}`;
    else status = `未交齊，${verdict.gaps.join("；")}`;
    const imgs = verdict.photos.map((row) => {
      const check = row.shelfCheck || {};
      const label = check.reason || "未核對";
      const value = check.value ? `（${check.value}）` : "";
      return `<div><img class="photo" alt="${esc(line.title)} 上架相" src="${esc(row.photo)}" data-action="view-photo" data-src="${esc(row.photo)}"><p class="meta">${esc(label)}${esc(value)}</p></div>`;
    }).join("");
    return `<div class="block"><p><strong>${esc(line.title)}</strong> · ${esc(status)}</p>${imgs}</div>`;
  }).join("");
  const item = (line) => `<li>${esc(line.title)} · ${esc(shelfVerdict(line).gaps.join("；"))}</li>`;
  let notice = "";
  if (before) {
    notice = `<p class="hint">核對規則：菜鳥要睇中間有冇今日入庫數字，拼多多要睇右手邊有冇入庫量數字。數量幾多唔緊要。兩樣都有先當交齊。未到三點，未交齊嘅舖頭而家只列出嚟睇，唔會通知 Alice，亦唔會發 WhatsApp。</p>`;
    if (missing.length) {
      notice += `<p><strong>暫時未交齊</strong></p><ul>${missing.map(item).join("")}</ul>`;
    } else {
      notice += `<p class="hint">而家要交相嘅舖頭都已經核對齊。</p>`;
    }
  } else if (missing.length) {
    notice = `<p><strong>三點核對：未交齊</strong></p><ul>${missing.map(item).join("")}</ul><p class="hint">要通知 Alice 喺 WhatsApp 叫以上舖頭補相。未發出，亦未聯絡 Alice 同舖頭。</p>`;
  } else {
    notice = `<p class="hint">三點核對：要交相嘅舖頭都已交齊，唔使通知 Alice。</p>`;
  }
  if (!scoped.length) return `<section class="panel pad"><p class="kicker">三點前檢查上架相</p><p class="hint">今日冇要核上架相嘅監察舖頭。</p></section>`;
  return `<section class="panel pad"><p class="kicker">三點前檢查上架相</p><p class="hint">${when}</p>${notice}${blocks}</section>`;
}

function closingReview(lines) {
  const clock = (state && state.clock) || {};
  const time = clock.time || "";
  const scoped = (lines || []).filter((line) => line.group !== "paused" && line.group !== "unknown");
  const applicable = scoped.filter((line) => line.closingCheck && line.closingCheck.applies);
  const skipped = scoped.filter((line) => !line.closingCheck || !line.closingCheck.applies);
  const dueLines = applicable.filter((line) => line.closingCheck.due);
  const notDueLines = applicable.filter((line) => !line.closingCheck.due);
  const failedDue = dueLines.filter((line) => !line.closingCheck.pass && !line.closingCheck.pending);
  const previewMissing = notDueLines.filter((line) => !line.closingCheck.pass && !line.closingCheck.pending);
  const single = scoped.length === 1;

  const item = (line) => {
    const c = line.closingCheck;
    const why = c.pass ? `達標，盤庫率 ${c.rate}%` : c.gap;
    return `<li>${esc(line.title)} · 關門 ${esc(c.close)}，${esc(c.checkAt)} 開始核 · ${esc(why)}</li>`;
  };

  let notice = `<p class="hint">規則：每間今日開門嘅舖頭，喺自己關門前 25 分鐘開始核一張菜鳥入庫盤庫相。盤庫率 95% 或以上先達標。低過 95%、未見相、或者讀唔到盤庫率，都唔算達標。呢個核對唔使拼多多相。警示目標係關門前 5 分鐘準備好，但核對本身係關門前 25 分鐘開始。</p>`;
  notice += `<p class="hint">而家試用時間 ${esc(time || "未知")}。</p>`;

  if (dueLines.length) {
    if (failedDue.length) {
      notice += `<p><strong>收工前盤庫：未達標</strong></p><ul>${failedDue.map(item).join("")}</ul>`;
      const beforeClose = failedDue.filter((line) => !line.closingCheck.afterClose);
      const afterClose = failedDue.filter((line) => line.closingCheck.afterClose);
      if (beforeClose.length) {
        notice += `<p class="hint">未過關門，準備通知（WhatsApp）：${esc((beforeClose[0].closingCheck.preparedRecipients || []).join("、"))}。涉及：${beforeClose.map((line) => esc(line.title)).join("、")}。</p>`;
      }
      if (afterClose.length) {
        notice += `<p class="hint">已經過咗關門，準備只報 Sun 私人對話，唔出舖群。涉及：${afterClose.map((line) => esc(line.title)).join("、")}。</p>`;
      }
      notice += `<p class="hint">冇發出任何 WhatsApp，亦冇通知舖頭、Alice 或者同事。</p>`;
    } else {
      notice += `<p class="hint">已到關門前 25 分鐘嘅舖頭，菜鳥盤庫相都達標。</p>`;
    }
  }
  if (notDueLines.length) {
    notice += `<p class="hint">${single ? "呢間" : "以下舖頭"}未到自己關門前 25 分鐘，未開始判斷。</p>`;
    if (previewMissing.length) {
      notice += `<p><strong>預覽：而家未見達標嘅菜鳥盤庫相</strong></p><ul>${previewMissing.map(item).join("")}</ul><p class="hint">未到時間，呢份只係預覽，唔列入未達標名單，亦唔準備通知。</p>`;
    } else {
      notice += `<p class="hint">未到時間，但而家已經見到盤庫率 95% 或以上嘅相。</p>`;
    }
  }
  if (!applicable.length) notice += `<p class="hint">今日冇要核菜鳥盤庫相嘅開門舖頭。</p>`;

  const blocks = scoped.map((line) => {
    const c = line.closingCheck || {};
    let status = "";
    if (!c.applies) status = c.reason || "今日唔使交菜鳥盤庫相";
    else if (c.pass && !c.due) status = `未到 ${c.checkAt}，未開始判斷。預覽：已見盤庫率 ${c.rate}%，到時會當達標`;
    else if (c.pass) status = `達標，盤庫率 ${c.rate}%`;
    else if (c.pending) status = "核對緊";
    else if (!c.due) status = `未到 ${c.checkAt}，未開始判斷。預覽：${c.gap}`;
    else status = `未達標，${c.gap}`;
    const when = c.applies ? `關門 ${c.close}，${c.checkAt} 開始核` : "";
    const imgs = (c.photos || []).map((row) => {
      const rate = typeof row.rate === "number" ? `，盤庫率 ${row.rate}%` : "";
      return `<div><img class="photo" alt="${esc(line.title)} 菜鳥盤庫相" src="${esc(row.photo)}" data-action="view-photo" data-src="${esc(row.photo)}"><p class="meta">${esc(row.source)} ${esc(row.time || "")} · ${esc(row.reason || "")}${esc(rate)}</p></div>`;
    }).join("");
    return `<div class="block"><p><strong>${esc(line.title)}</strong>${when ? ` · ${esc(when)}` : ""} · ${esc(status)}</p>${imgs}</div>`;
  }).join("");
  const skipNote = skipped.length && !single ? `<p class="hint">今日休息或者冇關門時間，唔當欠相：${skipped.map((line) => esc(line.title)).join("、")}</p>` : "";
  if (!scoped.length) {
    return `<section class="panel pad"><p class="kicker">收工前檢查菜鳥盤庫相</p><p class="hint">今日冇要核菜鳥盤庫相嘅監察舖頭。</p></section>`;
  }
  return `<section class="panel pad"><p class="kicker">收工前檢查菜鳥盤庫相</p>${notice}${skipNote}${blocks}</section>`;
}

function historyBlock(line) {
  const rows = (line.history || []).filter((row) => !row.demo);
  if (!rows.length) return `<p class="hint">今日未有紀錄。</p>`;
  return `<p class="kicker">今日紀錄</p><ul class="history">${rows.map((row) => historyItem(row, line)).join("")}</ul>`;
}

function historyItem(row) {
  const items = row.items ? row.items.map((item) => `${esc(item.name)} ${esc(item.qty)}${esc(item.unit || "")}`).join("、") : "";
  const arrivalInfo = arguments.length > 1 && row.countsForLate !== false ? arrivalFor(arguments[1], row) : null;
  const arrival = arrivalInfo && arrivalInfo.due ? `<div class="meta">${esc(arrivalText(arrivalInfo))}</div>` : "";
  const superseded = row.type === "in" && row.countsForLate === false ? `<div class="meta">重複打卡，唔計遲到</div>` : "";
  const typeLabel = row.type === "delivery" && row.photoKind === "cainiao"
    ? "菜鳥上架完成"
    : row.type === "delivery" && row.photoKind === "pdd"
      ? "拼多多上架完成"
      : (TYPE[row.type] || row.type);
  return `<li class="${row.voided ? "void" : ""}"><strong>${esc(typeLabel)} ${esc(row.time)}</strong> ${esc(row.staffName)} ${row.demo ? '<span class="chip demo">示範資料</span>' : ""} ${row.voided ? `<span class="chip miss">已作廢</span> ${esc(row.voidReason || "")}` : ""}${arrival}${superseded}${row.note ? `<div class="meta">${esc(row.note)}</div>` : ""}${items ? `<div class="meta">${items}</div>` : ""}${row.photo ? `<img class="photo" alt="紀錄相" src="${esc(row.photo)}" data-action="view-photo" data-src="${esc(row.photo)}">` : ""}${row.voided || isShopSession() ? "" : `<div class="field"><input data-bind="void" data-id="${esc(row.id)}" value="${esc(draft.voidReason[row.id] || "")}" placeholder="作廢原因，會留低唔覆蓋"><button class="tiny" data-action="void" data-id="${esc(row.id)}">作廢呢筆</button></div>`}</li>`;
}

function boardLines() {
  const pausedOpen = (state.paused || []).filter((line) => line.trialOpen);
  return [...(state.lines || []), ...pausedOpen];
}

function taskLight(done, overdue) {
  if (done) return "green";
  if (overdue) return "red";
  return "yellow";
}

function hoursPhotoMonth(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-CA", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit" }).slice(0, 7);
}

function hoursPhotosDone(line) {
  const saved = line.hoursPhotos || {};
  const month = String((state.clock && state.clock.date) || "").slice(0, 7);
  const uploaded = (slot) => {
    const row = saved[slot];
    return !!(row && row.photo && hoursPhotoMonth(row.at) === month);
  };
  const title = `${line.title || ""} ${line.name || ""}`;
  const pddOnly = title.includes("拼多多") && !title.includes("菜鳥");
  const cainiaoOnly = title.includes("菜鳥") && !title.includes("拼多多");
  const pddStarted = uploaded("pdd-wechat") || uploaded("pdd-platform");
  const cainiaoStarted = uploaded("cainiao-dingtalk") || uploaded("cainiao-platform");
  const needPdd = pddOnly || (!cainiaoOnly && (pddStarted || !cainiaoStarted));
  const needCainiao = cainiaoOnly || (!pddOnly && (cainiaoStarted || !pddStarted));
  if (!uploaded("door-hours")) return false;
  if (needPdd && (!uploaded("pdd-wechat") || !uploaded("pdd-platform"))) return false;
  if (needCainiao && (!uploaded("cainiao-dingtalk") || !uploaded("cainiao-platform"))) return false;
  return true;
}

function uploadedPhoto(row) {
  return !!(row && row.photo && !row.voided && !row.demo);
}

function pddListingUploaded(line) {
  return (line.history || []).some((row) => uploadedPhoto(row) && row.type === "delivery" && row.photoKind === "pdd");
}

function cainiaoListingUploaded(line) {
  return (line.history || []).some((row) => uploadedPhoto(row) && row.type === "delivery" && row.photoKind !== "pdd");
}

function cainiaoStockUploaded(line) {
  return (line.history || []).some((row) => uploadedPhoto(row) && row.type === "stocktake");
}

function clockInExempted(line) {
  return (line.people || []).some((person) => person.exempted);
}

function closeCheckAt(close) {
  const parts = String(close || "").split(":");
  if (parts.length < 2) return "";
  const total = Number(parts[0]) * 60 + Number(parts[1]) - 25;
  const norm = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(norm / 60)).padStart(2, "0")}:${String(norm % 60).padStart(2, "0")}`;
}

const CAINIAO_ONLY_LINES = new Set(["r82", "t80", "t87", "w32-store", "w32-pickup"]);
const PDD_ONLY_LINES = new Set(["cheongning", "federal"]);
const NO_STOCK_LINES = new Set(["w32-store"]);
const NO_CAINIAO_INBOUND_LINES = new Set(["w32-store"]);

function shopDoesCainiao(line) {
  return !PDD_ONLY_LINES.has(line.id);
}

function shopDoesPdd(line) {
  return !CAINIAO_ONLY_LINES.has(line.id);
}

function shopNeedsCainiaoInbound(line) {
  return shopDoesCainiao(line) && !NO_CAINIAO_INBOUND_LINES.has(line.id);
}

function shopNeedsStock(line) {
  return shopDoesCainiao(line) && !NO_STOCK_LINES.has(line.id);
}

function shopTasks(line) {
  const now = (state.clock && state.clock.time) || "";
  const schedule = line.schedule || {};
  const open = schedule.kind === "open";
  const history = line.history || [];
  const clockedIn = history.some((row) => row.type === "in" && !row.voided) || (line.people || []).some((person) => person.clockIn) || clockInExempted(line);
  const start = ((line.people || []).find((person) => person.start) || {}).start || schedule.open;
  const clockInOverdue = open && start && now >= start && !clockedIn;

  const shelfDone = cainiaoListingUploaded(line);
  const shelfApplies = open && shopNeedsCainiaoInbound(line);
  const shelfOverdue = shelfApplies && now >= "15:00" && !shelfDone;

  const closeApplies = open && !!schedule.close;
  const closeDue = closeApplies && now >= closeCheckAt(schedule.close);
  const pddDone = pddListingUploaded(line);
  const stockDone = cainiaoStockUploaded(line);
  const pddOverdue = closeDue && shopDoesPdd(line) && !pddDone;
  const stockOverdue = closeDue && shopNeedsStock(line) && !stockDone;

  const officialOut = history.some((row) => row.type === "out" && !row.voided) || (line.people || []).some((person) => person.clockOut && person.clockOut.kind === "official");
  const closeOutOverdue = open && schedule.close && now >= schedule.close && !officialOut;

  const hoursDone = hoursPhotosDone(line);
  const day = Number(String((state.clock && state.clock.date) || "").slice(8, 10));
  const hoursOverdue = day >= 20 && !hoursDone;

  return [
    { name: "營業時間", color: taskLight(hoursDone, hoursOverdue) },
    { name: "返工打卡", color: taskLight(clockedIn, clockInOverdue) },
    { name: "菜鳥入庫", color: shopNeedsCainiaoInbound(line) ? taskLight(shelfDone, shelfOverdue) : "grey" },
    { name: "收工前拼多多入庫", color: shopDoesPdd(line) ? taskLight(pddDone, pddOverdue) : "grey" },
    { name: "收工前菜鳥盤庫", color: shopNeedsStock(line) ? taskLight(stockDone, stockOverdue) : "grey" },
    { name: "收工打卡", color: taskLight(officialOut, closeOutOverdue) },
  ];
}

function noticeSent(line, names) {
  return names.some((name) => line.taskNotices && line.taskNotices[name] && line.taskNotices[name].sent);
}

function taskNotified(line, taskName) {
  if (noticeSent(line, [taskName])) return true;
  if (taskName === "營業時間" && noticeSent(line, ["營業時間更改"])) return true;
  if (taskName === "返工打卡" && noticeSent(line, ["打卡"])) return true;
  if (taskName === "菜鳥入庫" && noticeSent(line, ["三點前菜鳥上架相", "三點前上相"])) return true;
  if (taskName === "收工前拼多多入庫" && noticeSent(line, ["收工前拼多多"])) return true;
  if (taskName === "收工前菜鳥盤庫" && noticeSent(line, ["收工前盤庫", "收工前上相"])) return true;
  return false;
}

function shopCell(line) {
  const open = openCards.has(line.id);
  const tasks = shopTasks(line)
    .map((task) => {
      const bang = task.color === "red" && !taskNotified(line, task.name) ? `<span class="bang" aria-label="未通知">!</span>` : "";
      return `<div class="task-row"><span>${esc(task.name)}</span><span class="task-status"><span class="light ${task.color}" title="${esc(task.color)}"></span>${bang}</span></div>`;
    })
    .join("");
  return `<article class="shop-cell"><button class="shop-cell-head" data-action="toggle" data-id="${esc(line.id)}"><h3>${esc(line.title)}</h3>${tasks}</button>${open ? `<div class="shop-cell-more">${cardBody(line)}</div>` : ""}</article>`;
}

function unfinishedRedTasks(line) {
  return shopTasks(line).filter((task) => task.color === "red" && task.name !== "營業時間");
}

function unfinishedSummary() {
  const rows = boardLines()
    .map((line) => ({ line, tasks: unfinishedRedTasks(line) }))
    .filter((row) => row.tasks.length);
  const when = (state.clock && state.clock.label) || "今日";
  if (!rows.length) {
    return `<section class="unfinished-summary"><p class="kicker">今日未完成</p><h2>監察舖頭紅燈</h2><p class="hint">${esc(when)}。今日監察舖頭冇未完成嘅紅燈。營業時間唔列入。</p></section>`;
  }
  const items = rows
    .map((row) => {
      const names = row.tasks.map((task) => esc(task.name)).join("、");
      return `<li><button class="unfinished-shop" data-action="toggle" data-id="${esc(row.line.id)}"><strong>${esc(row.line.title)}</strong><span>${names}</span></button></li>`;
    })
    .join("");
  return `<section class="unfinished-summary"><p class="kicker">今日未完成</p><h2>監察舖頭紅燈</h2><p class="hint">${esc(when)}。只列已經到期、未影相亦未打卡嘅紅燈。黃燈同營業時間唔列入。</p><ul>${items}</ul></section>`;
}

function board() {
  return `${unfinishedSummary()}<section class="shop-grid">${boardLines().map(shopCell).join("")}</section>`;
}

function noteCard(note) {
  const level = note.level === "second" ? "第二警示" : note.level === "first" ? "第一警示" : "開舖預警";
  const fired = note.fired.map((step) => `${esc(step.time)} ${esc(step.label)}`).join(" · ");
  const pending = note.pending.map((step) => `${esc(step.time)} ${esc(step.label)}未到`).join(" · ");
  return `<article><h3>${esc(note.headline)}</h3><p class="trail">${esc(note.who)} · 計時由 ${esc(note.start)} 起 · ${esc(level)}</p><p class="trail">已出：${fired || "未"}</p>${pending ? `<p class="trail">${pending}</p>` : ""}<p class="trail">${esc(note.lineTitle)} · 狀態 ${esc(note.chip)} · 唔當缺卡</p></article>`;
}

function lineCard(line) {
  const open = openCards.has(line.id);
  const last = line.lastConfirmed ? `最後確認 ${line.lastConfirmed.time}` : "今日未有確認";
  return `<article class="card"><button class="card-head" data-action="toggle" data-id="${esc(line.id)}"><div class="chips">${chips(line.rollup.chips)}</div><h3>${esc(line.title)}</h3><span class="meta">${esc(line.schedule.detail || "")}</span><span class="meta">${esc(line.rollup.summary || "")}</span><span class="meta">${esc(last)}${line.stock && line.stock.length ? ` · 盤庫 ${line.stock.length}` : ""}</span></button>${open ? cardBody(line) : ""}</article>`;
}

function cardBody(line) {
  const people = (line.people || []).map((person) => ownerPerson(person, line.id)).join("");
  const payroll = line.payrollNote ? `<details class="block"><summary>出糧另記，唔當開門時間</summary><p class="hint">${esc(line.payrollNote)}</p></details>` : "";
  return `${people}${payroll}${historyBlock(line)}${line.group === "active" && line.schedule.kind === "open" ? rosterEditor(line) + profileEditor(line) : ""}`;
}

function ownerPerson(person, lineId) {
  const bits = [person.chip];
  if (person.activeAlert) bits.push("已預警");
  if (person.confirmed) bits.push("老闆已確認");
  if (person.demo) bits.push("示範資料");
  if (person.extra) bits.push("唔喺當值名單");
  const delta = person.clockIn ? (person.lateMin ? `遲到 ${person.lateMin} 分鐘` : person.earlyMin ? `早 ${person.earlyMin} 分鐘` : "準時") : "未見";
  const startNote = person.personalStart ? `個人上班 ${person.start}${person.end ? `–${person.end}` : ""}，警示跟呢個時間` : `跟該線開門 ${person.start}`;
  const fired = (person.warnings || []).filter((step) => step.fired).map((step) => step.label).join("、");
  return `<div class="person"><div class="chips">${chips(bits)}</div><strong>${esc(person.displayName)}</strong><p class="meta">${esc(startNote)}</p><p class="meta">上班 ${person.clockIn ? esc(person.clockIn.time) : "系統未見"} · ${esc(delta)}</p><p class="meta">${esc(person.clockOut.label || "")}</p>${person.profileNote ? `<p class="hint">${esc(person.profileNote)}</p>` : ""}${fired ? `<p class="hint">已出過：${esc(fired)}${person.activeAlert ? "" : "。已停，唔再追加。"}</p>` : ""}${person.clockIn && person.clockIn.photo ? `<img class="photo" alt="${esc(person.displayName)} 上班相" src="${esc(person.clockIn.photo)}" data-action="view-photo" data-src="${esc(person.clockIn.photo)}">` : ""}<div class="row" style="margin-top:8px">${person.exempted ? `<button class="tiny" data-action="exempt" data-remove="1" data-line="${esc(lineId)}" data-name="${esc(person.name || "")}">取消豁免</button>` : `<button class="tiny" data-action="exempt" data-line="${esc(lineId)}" data-name="${esc(person.name || "")}">老闆豁免</button>`}${person.confirmed ? `<button class="tiny" data-action="confirm-rec" data-remove="1" data-line="${esc(lineId)}" data-name="${esc(person.name || "")}">取消確認</button>` : `<button class="tiny" data-action="confirm-rec" data-line="${esc(lineId)}" data-name="${esc(person.name || "")}">老闆已確認</button>`}</div></div>`;
}

function rosterEditor(line) {
  const rows = rosterRows(line.id)
    .map(
      (row, index) => `<div class="grid-2"><input data-bind="roster" data-line="${esc(line.id)}" data-index="${index}" data-key="name" value="${esc(row.name)}" placeholder="當值姓名"><input data-bind="roster" data-line="${esc(line.id)}" data-index="${index}" data-key="start" value="${esc(row.start)}" placeholder="上班，空=開門"><input data-bind="roster" data-line="${esc(line.id)}" data-index="${index}" data-key="end" value="${esc(row.end)}" placeholder="預期收工"><button class="tiny" data-action="remove-roster" data-line="${esc(line.id)}" data-index="${index}">刪</button></div>`
    )
    .join("");
  return `<details class="block"><summary>今日當值（只計今日）</summary><p class="hint">留空上班時間：有個人檔案就用個人時間，冇就跟該線開門。唔好填出糧鐘數。</p>${rows}<button class="tiny" data-action="add-roster" data-line="${esc(line.id)}">加當值</button> <button class="ghost" data-action="save-roster" data-line="${esc(line.id)}">儲存今日當值</button></details>`;
}

function profileEditor(line) {
  const mine = (state.staffProfiles || []).filter((row) => row.lineId === line.id);
  const list = mine
    .map(
      (row) => `<p><strong>${esc(row.name)}</strong> ${row.start ? esc(row.start) : "跟開門"}${row.end ? `–${esc(row.end)}` : ""} ${row.demo ? '<span class="chip demo">預設</span>' : ""}<br><span class="hint">${esc(row.note || "")}</span><br><button class="tiny" data-action="edit-profile" data-line="${esc(line.id)}" data-name="${esc(row.name)}">改</button> <button class="tiny" data-action="delete-profile" data-line="${esc(line.id)}" data-name="${esc(row.name)}">刪走個人時間</button></p>`
    )
    .join("");
  const form = draft.profile.lineId === line.id ? draft.profile : { name: "", start: "", end: "", note: "" };
  return `<details class="block"><summary>個人上班時間</summary><p class="hint">預設跟該線當日開門。Alice 只有 W32 Amy 有例外：每日 12:00–16:30。呢度先決定警示用邊個鐘，唔等於出糧。</p>${list}<div class="field"><span>姓名</span><input data-bind="profile-name" data-line="${esc(line.id)}" value="${esc(form.name)}"></div><div class="split"><label class="field">上班<input data-bind="profile-start" data-line="${esc(line.id)}" value="${esc(form.start)}" placeholder="12:00"></label><label class="field">預期收工<input data-bind="profile-end" data-line="${esc(line.id)}" value="${esc(form.end)}" placeholder="16:30"></label></div><label class="field">備註<textarea data-bind="profile-note" data-line="${esc(line.id)}">${esc(form.note)}</textarea></label><button class="ghost" data-action="save-profile" data-line="${esc(line.id)}">儲存個人時間</button></details>`;
}

function rosterRows(lineId) {
  if (!draft.roster[lineId]) {
    const rows = (state.roster || [])
      .filter((row) => row.lineId === lineId)
      .map((row) => ({ name: row.name, start: row.start || "", end: row.end || "" }));
    draft.roster[lineId] = rows.length ? rows : [{ name: "", start: "", end: "" }];
  }
  return draft.roster[lineId];
}

function openQuestions() {
  return `<details class="panel pad"><summary>假設，等 Sun 確認</summary><ul class="hint"><li>公眾假期「照常」而家跟星期一至六，唔跟星期日。</li><li>星期六跟星期一至六。星期日用星期日時間，唔當公眾假期。</li><li>有今日當值先按每個人嘅上班時間警示；冇名單就按開門，見到任何人打卡就停。</li><li>老闆豁免之後唔再發新警示。遲到分鐘仍然留低。</li><li>落班唔使影相。盤庫係自由填貨品同數量。</li><li>葵芳美芳用 R82 葵芳美芳自提點。</li><li>KO44 屯門只係出糧提過，冇當打卡線。</li><li>方案寫福來邸，Alice 寫福來邨，用福來邨。</li></ul></details>`;
}

function nav() {
  if (isShopSession()) return "";
  const alerts = state ? state.notifications.active.length : 0;
  return `<nav class="nav"><button class="${view === "shop" ? "on" : ""}" data-action="go" data-view="shop">舖頭電話</button><button class="${view === "board" ? "on" : ""}" data-action="go" data-view="board">老闆看板${alerts ? ` <span class="count">${alerts}</span>` : ""}</button></nav>`;
}

function viewer() {
  if (!draft.viewer) return "";
  return `<div class="viewer"><img alt="打卡相" src="${esc(draft.viewer)}"><button class="primary" data-action="close-photo">關閉</button></div>`;
}

function typing() {
  const el = document.activeElement;
  return el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-action]");
  if (!el || el.disabled) return;
  const action = el.dataset.action;
  if (action === "view-photo") {
    draft.viewer = el.dataset.src || el.getAttribute("src");
    render();
    return;
  }
  if (action === "toggle-hours") {
    draft.hoursOpen = !draft.hoursOpen;
    render();
    return;
  }
  if (action === "pick-hours-photo") {
    const input = el.parentElement && el.parentElement.querySelector(".hours-file");
    if (input) input.click();
    return;
  }
  if (PHOTO_PICKERS[action]) {
    openPhotoPicker(PHOTO_PICKERS[action]);
    return;
  }
  run(() => actions[action](el));
});

function openPhotoPicker(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  pickerOpen = true;
  input.click();
}

document.addEventListener("input", (event) => {
  const el = event.target;
  const bind = el.dataset.bind;
  if (!bind) return;
  if (bind === "login-user") {
    draft.loginUser = el.value;
    return;
  }
  if (bind === "login-pass") {
    draft.loginPass = el.value;
    return;
  }
  if (bind === "query") {
    draft.query = el.value;
    paintQuery();
    return;
  }
  if (bind === "name") {
    draft.name = el.value;
    const ready = !!draft.name.trim();
    document.querySelectorAll('[data-action="submit-in"]').forEach((btn) => {
      btn.disabled = !ready;
    });
  }
  if (bind === "note") draft.note = el.value;
  if (bind === "handover") draft.handoverNote = el.value;
  if (bind === "stock-note") draft.stockNote = el.value;
  if (bind === "clock-date") draft.clockDate = el.value;
  if (bind === "clock-time") draft.clockTime = el.value;
  if (bind === "void") draft.voidReason[el.dataset.id] = el.value;
  if (bind === "stock") draft.stock[Number(el.dataset.index)][el.dataset.key] = el.value;
  if (bind === "roster") rosterRows(el.dataset.line)[Number(el.dataset.index)][el.dataset.key] = el.value;
  if (bind === "profile-name") draft.profile = { ...draft.profile, lineId: el.dataset.line, name: el.value };
  if (bind === "profile-start") draft.profile = { ...draft.profile, lineId: el.dataset.line, start: el.value };
  if (bind === "profile-end") draft.profile = { ...draft.profile, lineId: el.dataset.line, end: el.value };
  if (bind === "profile-note") draft.profile = { ...draft.profile, lineId: el.dataset.line, note: el.value };
});

function paintQuery() {
  const active = [...state.lines].sort((a, b) => a.order - b.order).filter((line) => matchLine(line, draft.query.trim()));
  const paused = state.paused.filter((line) => matchLine(line, draft.query.trim()));
  const unknown = state.unknown.filter((line) => matchLine(line, draft.query.trim()));
  const node = document.getElementById("shop-list");
  if (!node) return;
  node.innerHTML = `${group("監察中", active.map(lineButton).join("") || "<p class='hint'>冇</p>")}${group("暫停跟，唔入每日看板", paused.map((line) => lineButton(line, true)).join(""))}${group("時間未知，監察關閉", unknown.map((line) => lineButton(line, true)).join(""))}`;
}

async function run(fn) {
  if (busy) return;
  busy = true;
  errorMsg = "";
  try {
    await fn();
  } catch (error) {
    errorMsg = error.message || "出錯";
  } finally {
    busy = false;
    const shown = toast;
    render();
    if (shown) {
      setTimeout(() => {
        if (toast === shown && !typing()) {
          toast = "";
          render();
        }
      }, 3200);
    }
  }
}

const actions = {
  async login() {
    const owner = isOwnerPortal();
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        portal: owner ? "owner" : "shop",
        username: draft.loginUser,
        password: draft.loginPass,
        pathSecret: owner ? ownerSecret() : undefined,
      }),
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error || "登入失敗");
    draft.loginPass = "";
    session = data.session;
    lastSig = "";
    authReady = true;
    if (isShopSession()) {
      view = "shop";
      const ids = session.lineIds || [];
      if (ids.length === 1) shopId = ids[0];
      else if (shopId && !ids.includes(shopId)) shopId = null;
    }
    render();
    try {
      await load();
    } catch (error) {
      errorMsg = "讀資料較慢，稍後再試";
    }
    toast = "已登入";
  },
  async logout() {
    await fetch("/api/logout", { method: "POST" });
    session = null;
    state = null;
    shopId = null;
    lastSig = "";
    toast = "已登出";
  },
  go(el) {
    if (isShopSession() && el.dataset.view === "board") return;
    view = el.dataset.view;
    location.hash = `#/${view}`;
    window.scrollTo(0, 0);
  },
  pick(el) {
    shopId = el.dataset.id;
    draft.photo = "";
    draft.cainiaoPhoto = "";
    draft.pddPhoto = "";
    draft.stockPhoto = "";
    window.scrollTo(0, 0);
  },
  "back-shop"() {
    shopId = null;
  },
  "toggle-clock"() {
    clockOpen = !clockOpen;
  },
  toggle(el) {
    if (openCards.has(el.dataset.id)) openCards.delete(el.dataset.id);
    else openCards.add(el.dataset.id);
  },
  "pick-camera"() {
    openPhotoPicker("cainiao-shelf-lib");
  },
  "pick-library"() {
    openPhotoPicker("cainiao-shelf-lib");
  },
  "pick-cainiao-shelf"() {
    openPhotoPicker("cainiao-shelf-lib");
  },
  "pick-pdd-shelf"() {
    openPhotoPicker("pdd-shelf-lib");
  },
  "pick-stock-photo"() {
    openPhotoPicker("stock-lib");
  },
  "pick-hours-photo"(el) {
    const input = el.parentElement && el.parentElement.querySelector(".hours-file");
    if (input) input.click();
  },
  "clear-stock-photo"() {
    draft.stockPhoto = "";
  },
  "clear-cainiao-shelf"() {
    draft.cainiaoPhoto = "";
  },
  "clear-pdd-shelf"() {
    draft.pddPhoto = "";
  },
  "clear-photo"() {
    draft.photo = "";
    draft.cainiaoPhoto = "";
  },
  "close-photo"() {
    draft.viewer = "";
  },
  async "add-min"(el) {
    await post("/api/clock", { addMinutes: Number(el.dataset.min) });
    toast = `試用時鐘行前 ${el.dataset.min} 分鐘`;
  },
  async "jump-time"(el) {
    await post("/api/clock", { date: state.clock.date, time: el.dataset.time });
    toast = `已跳去 ${el.dataset.time}`;
  },
  async preset(el) {
    await post("/api/clock", { preset: el.dataset.preset, time: el.dataset.time });
    toast = "已改試用時鐘";
  },
  async "jump-custom"() {
    if (!draft.clockDate || !draft.clockTime) throw new Error("請揀日期同時間");
    await post("/api/clock", { date: draft.clockDate, time: draft.clockTime });
    toast = "已跳去自訂時間";
  },
  async reset() {
    if (!window.confirm("重置會清走試用期間所有打卡，返去示範資料。確定？")) return;
    await post("/api/reset");
    draft.roster = {};
    toast = "已重置做示範資料";
  },
  async "submit-in"() {
    await post("/api/clock-in", {
      lineId: shopId,
      staffName: draft.name,
      note: draft.note,
      correctsId: draft.correctsId || null,
    });
    draft.photo = "";
    draft.note = "";
    draft.correctsId = "";
    const line = findLine(shopId);
    const name = draft.name.trim();
    const rows = ((line && line.history) || []).filter((row) => row.type === "in" && !row.voided && row.staffName === name);
    const latest = rows[rows.length - 1];
    if (!latest) throw new Error("伺服器未確認呢筆上班紀錄，未當作成功");
    punchResult = `已上班打卡。${arrivalText(arrivalFor(line, latest))}`;
    toast = punchResult;
  },
  async "submit-out"(el) {
    const kind = el.dataset.kind;
    const label = kind === "handover" ? "確定提早交接？呢個唔算正式落班。" : "確定正式落班？";
    if (!window.confirm(label)) return;
    await post("/api/clock-out", {
      lineId: shopId,
      staffName: draft.name,
      kind,
      note: kind === "handover" ? draft.handoverNote : draft.note,
    });
    requireHistory(
      shopId,
      (row) => !row.voided && row.staffName === draft.name.trim() && row.type === (kind === "handover" ? "handover" : "out"),
      "伺服器未確認呢筆落班紀錄，未當作成功"
    );
    toast = kind === "handover" ? "已記提早交接" : "已正式落班";
    punchResult = toast;
  },
  async "submit-cainiao-shelf"() {
    if (!draft.cainiaoPhoto) throw new Error("菜鳥上架完成一定要有相");
    await post("/api/delivery", {
      lineId: shopId,
      staffName: draft.name,
      photo: draft.cainiaoPhoto,
      photoKind: "cainiao",
    });
    draft.cainiaoPhoto = "";
    requireHistory(
      shopId,
      (row) => !row.voided && row.type === "delivery" && row.photoKind === "cainiao" && (row.staffName || "") === draft.name.trim(),
      "伺服器未確認呢張菜鳥上架相，未當作成功"
    );
    toast = "已上載菜鳥上架完成相片";
  },
  async "submit-pdd-shelf"() {
    if (!draft.pddPhoto) throw new Error("拼多多上架完成一定要有相");
    await post("/api/delivery", {
      lineId: shopId,
      staffName: draft.name,
      photo: draft.pddPhoto,
      photoKind: "pdd",
    });
    draft.pddPhoto = "";
    requireHistory(
      shopId,
      (row) => !row.voided && row.type === "delivery" && row.photoKind === "pdd" && (row.staffName || "") === draft.name.trim(),
      "伺服器未確認呢張拼多多上架相，未當作成功"
    );
    toast = "已上載拼多多上架完成相片";
  },
  async "submit-stock-photo"() {
    if (!draft.stockPhoto) throw new Error("菜鳥盤庫相一定要有相");
    await post("/api/stock-photo", {
      lineId: shopId,
      staffName: draft.name,
      photo: draft.stockPhoto,
    });
    draft.stockPhoto = "";
    requireHistory(
      shopId,
      (row) => !row.voided && row.type === "stocktake" && (row.staffName || "") === draft.name.trim(),
      "伺服器未確認呢張盤庫相，未當作成功"
    );
    toast = "已上載菜鳥盤庫相";
  },
  async void(el) {
    const reason = (draft.voidReason[el.dataset.id] || "").trim();
    if (!reason) throw new Error("作廢要寫原因");
    if (!window.confirm("作廢後呢筆會留低，唔會靜靜消失。確定？")) return;
    await post("/api/void", { recordId: el.dataset.id, reason });
    draft.correctsId = el.dataset.id;
    toast = "已作廢。如果要更正，而家再打一次上班。";
  },
  async exempt(el) {
    const lineId = el.dataset.line;
    if (!lineId) throw new Error("搵唔到邊條線");
    await post("/api/exempt", {
      lineId,
      staffName: el.dataset.name || null,
      remove: el.dataset.remove === "1",
      note: draft.exemptNote || "老闆口頭豁免",
    });
    toast = el.dataset.remove === "1" ? "已取消豁免" : "已標已豁免，遲到仍然留低";
  },
  async "confirm-rec"(el) {
    const lineId = el.dataset.line;
    if (!lineId) throw new Error("搵唔到邊條線");
    await post("/api/confirm", {
      lineId,
      staffName: el.dataset.name || null,
      remove: el.dataset.remove === "1",
    });
    toast = el.dataset.remove === "1" ? "已取消確認" : "已標老闆已確認";
  },
  "add-roster"(el) {
    rosterRows(el.dataset.line).push({ name: "", start: "", end: "" });
  },
  "remove-roster"(el) {
    rosterRows(el.dataset.line).splice(Number(el.dataset.index), 1);
  },
  async "save-roster"(el) {
    const lineId = el.dataset.line;
    const people = rosterRows(lineId).filter((row) => row.name.trim());
    await post("/api/roster", { lineId, people });
    delete draft.roster[lineId];
    toast = "已更新今日當值";
  },
  "edit-profile"(el) {
    const found = state.staffProfiles.find((row) => row.lineId === el.dataset.line && row.name === el.dataset.name);
    draft.profile = {
      lineId: el.dataset.line,
      name: found.name,
      start: found.start || "",
      end: found.end || "",
      note: found.note || "",
    };
  },
  async "delete-profile"(el) {
    await post("/api/profile", { lineId: el.dataset.line, name: el.dataset.name, remove: true });
    toast = "已刪走個人上班時間，之後跟該線開門";
  },
  async "save-profile"(el) {
    const lineId = el.dataset.line;
    if (draft.profile.lineId !== lineId) draft.profile.lineId = lineId;
    await post("/api/profile", { ...draft.profile, lineId });
    draft.profile = { name: "", start: "", end: "", note: "" };
    toast = "已儲存個人上班時間";
  },
};

async function takePickedPhoto(input, draftKey) {
  const file = input.files && input.files[0];
  pickerOpen = false;
  input.value = "";
  if (!file) return;
  try {
    draft[draftKey] = await compress(file);
    errorMsg = "";
  } catch (error) {
    errorMsg = error.message;
  }
  render();
}

document.addEventListener("change", async (event) => {
  const input = event.target;
  if (input.classList && input.classList.contains("hours-file")) {
    const hoursFile = input.files && input.files[0];
    const slot = input.dataset.slot;
    if (!hoursFile) return;
    await run(async () => {
      const photo = await compress(hoursFile);
      await post("/api/hours-photo", { lineId: shopId, slot, photo });
      toast = "已上載營業時間相";
    });
    input.value = "";
    return;
  }
  if (input.id === "cainiao-shelf-lib") {
    await takePickedPhoto(input, "cainiaoPhoto");
    return;
  }
  if (input.id === "pdd-shelf-lib") {
    await takePickedPhoto(input, "pddPhoto");
    return;
  }
  if (input.id === "stock-lib") {
    await takePickedPhoto(input, "stockPhoto");
  }
});

window.addEventListener("focus", () => {
  if (!pickerOpen) return;
  setTimeout(() => {
    if (!pickerOpen) return;
    const pending = ["cainiao-shelf-lib", "pdd-shelf-lib", "stock-lib"]
      .map((id) => document.getElementById(id))
      .find((input) => input && input.files && input.files[0]);
    if (pending) pending.dispatchEvent(new Event("change", { bubbles: true }));
    else pickerOpen = false;
  }, 400);
});

function looksLikeImage(file) {
  if (/^image\//.test(file.type || "")) return true;
  if (/\.(jpe?g|png|gif|webp|bmp|heic|heif)$/i.test(file.name || "")) return true;
  return !file.type;
}

function compress(file) {
  if (!looksLikeImage(file)) {
    return Promise.reject(new Error("請上載圖片"));
  }
  if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)) {
    return Promise.reject(new Error("iPhone HEIC 未必讀到。請用相機影相，或者轉做 JPEG。"));
  }
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.72));
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("呢張相讀唔到，請用相機再影一張"));
    };
    image.src = url;
  });
}

function bootHash() {
  if (isShopSession()) {
    view = "shop";
    return;
  }
  if (location.hash.includes("board")) view = "board";
  else if (location.hash.includes("shop")) view = "shop";
  else view = "home";
}

bootHash();
window.addEventListener("hashchange", () => {
  bootHash();
  render();
});
load().catch(() => {
  errorMsg = "讀資料較慢，稍後再試";
  render();
});
setInterval(() => {
  if (document.hidden || typing() || busy || draft.viewer || pickerOpen) return;
  load().catch(() => {});
}, 60000);

