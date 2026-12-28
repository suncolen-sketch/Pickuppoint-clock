const http = require("http");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { randomUUID } = require("crypto");
const { spawn } = require("child_process");
const { LINES, getLine, lineTitle } = require("./lines");
const { evaluate } = require("./evaluate");
const { createStore } = require("./store");
const { zonedParts, addMinutes, minuteStart } = require("./time");
const { listHolidays } = require("./holidays");
const { resolveSchedule } = require("./schedule");
const { createAuth, parseCookies } = require("./auth");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const SEED_DIR = path.join(__dirname, "..", "data");
const PORT = Number(process.env.PORT || 3780);
const persist = require("./persist");

function defaultDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  if (persist.published()) return path.join("/tmp", "pickuppoint-clock-data");
  return SEED_DIR;
}

function prepareDataDir(dataDir) {
  fs.mkdirSync(path.join(dataDir, "photos"), { recursive: true });
  if (path.resolve(dataDir) === path.resolve(SEED_DIR)) return;
  const seedStore = path.join(SEED_DIR, "store.json");
  const destStore = path.join(dataDir, "store.json");
  if (!fs.existsSync(destStore) && fs.existsSync(seedStore)) {
    fs.copyFileSync(seedStore, destStore);
  }
  const seedPhotos = path.join(SEED_DIR, "photos");
  if (!fs.existsSync(seedPhotos)) return;
  for (const name of fs.readdirSync(seedPhotos)) {
    const from = path.join(seedPhotos, name);
    const to = path.join(dataDir, "photos", name);
    if (fs.statSync(from).isFile() && persist.mimeFor(name) && !fs.existsSync(to)) {
      fs.copyFileSync(from, to);
    }
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

async function createApp(options = {}) {
  const dataDir = options.dataDir || defaultDataDir();
  prepareDataDir(dataDir);
  const store = await createStore(dataDir);
  const auth = createAuth(dataDir, {
    credentialsFile: options.credentialsFile,
    authJson: options.authJson,
    authRequired: options.authRequired,
    paktinPassword: options.paktinPassword,
    baitianPassword: options.baitianPassword,
  });
  return { store, auth, dataDir };
}

async function handle(app, req, res) {
  const { store, auth } = app;
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/app.js" || url.pathname === "/styles.css")) {
      return sendStatic(res, url.pathname === "/" ? "/index.html" : url.pathname);
    }
    const session = await auth.readSession(parseCookies(req.headers.cookie).spc_session);

    if (req.method === "GET" && url.pathname === "/api/health") {
      const pakTin = getLine("paktin");
      const federal = getLine("federal");
      const r74 = getLine("r74");
      const r82 = getLine("r82");
      const live = await store.read();
      return json(res, 200, {
        ok: true,
        persistence: persist.enabled() ? "shared-database" : "server-json",
        revision: live.revision,
        recordCount: (live.records || []).length,
        pakTinShop: pakTin
          ? { id: pakTin.id, name: pakTin.name, username: "shop-paktin", group: pakTin.group }
          : null,
        federalShop: federal
          ? {
              id: federal.id,
              name: federal.name,
              code: federal.code,
              group: federal.group,
              weekday: federal.weekday,
              sunday: federal.sunday,
              holiday: federal.holiday,
            }
          : null,
        r74Shop: r74 ? { id: r74.id, name: r74.name, code: r74.code, group: r74.group } : null,
        r82Shop: r82 ? { id: r82.id, name: r82.name, code: r82.code, group: r82.group } : null,
        pausedIds: LINES.filter((line) => line.group === "paused").map((line) => line.id),
        unknownIds: LINES.filter((line) => line.group === "unknown").map((line) => line.id),
        removedIdsPresent: ["r75", "t52", "t52-store", "t55", "w58", "pdd-cheongning", "pdd-leemuk", "meifang-unknown"].filter((id) =>
          LINES.some((line) => line.id === id)
        ),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/session") {
      return json(res, 200, { session: auth.publicSession(session) });
    }
    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = await readBody(req);
      return login(auth, req, res, body);
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      await auth.logout(parseCookies(req.headers.cookie).spc_session);
      return json(res, 200, { ok: true }, [clearCookie()]);
    }
    if (req.method === "POST" && url.pathname === "/api/notice-sent") {
      const body = await readBody(req);
      if (!noticeToken()) return deny(res, 503, "未設定通知紀錄");
      if (!tokenOk(readNoticeToken(req, body))) return deny(res, 401, "通知紀錄權限唔啱");
      await store.update((data) => recordTaskNotice(data, body, "whatsapp"));
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      if (!session) return deny(res, 401, "請先登入");
      await ensureClockDay(store);
      return json(res, 200, await stateFor(store, session));
    }
    if (req.method === "GET" && url.pathname === "/demo-photo.svg") {
      if (!session) return deny(res, 401, "請先登入");
      if (!canSeeDemoPhoto(session, url.searchParams.get("line") || "")) {
        return deny(res, 403, "唔可以睇其他舖頭嘅相");
      }
      return svg(res, demoSvg(url.searchParams.get("line") || "示範", url.searchParams.get("name") || "示範"));
    }
    if (req.method === "GET" && url.pathname.startsWith("/photos/")) {
      if (!session) return deny(res, 401, "請先登入");
      return await sendPhoto(store, res, url.pathname, session);
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      if (!session) return deny(res, 401, "請先登入");
      const body = await readBody(req);
      const result = await handlePost(store, url.pathname, body, session);
      return json(res, 200, result);
    }
    if (req.method === "GET" && url.pathname.startsWith("/manage/")) {
      const secret = decodeURIComponent(url.pathname.slice("/manage/".length).split("/")[0] || "");
      if (!auth.ownerPathOk(secret)) return deny(res, 404, "搵唔到頁面");
      return sendStatic(res, "/index.html");
    }
    if (req.method === "GET") return sendStatic(res, url.pathname);
    json(res, 405, { error: "唔支援呢個動作" });
  } catch (error) {
    const status = error.status || 400;
    json(res, status, { error: error.message || "出錯" });
  }
}

let publishedApp = null;

async function getApp(options = {}) {
  if (options.dataDir || options.authJson || options.authRequired || options.credentialsFile) {
    return createApp(options);
  }
  if (!publishedApp) publishedApp = createApp(options);
  return publishedApp;
}

const expressApp = express();
expressApp.use((req, res) => handler(req, res));

async function start(options = {}) {
  const app = await createApp(options);
  publishedApp = Promise.resolve(app);
  const port = options.port == null ? PORT : options.port;
  const server = http.createServer((req, res) => handle(app, req, res));
  return new Promise((resolve) => {
    server.listen(port, "0.0.0.0", () => {
      const address = server.address();
      resolve({ server, port: address.port, store: app.store, auth: app.auth });
    });
  });
}

function serveLoginPage(res) {
  return sendStatic(res, "/index.html");
}

async function handler(req, res) {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return serveLoginPage(res);
    }
    const app = await getApp();
    return handle(app, req, res);
  } catch (error) {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/app.js" || url.pathname === "/styles.css")) {
        return sendStatic(res, url.pathname === "/" ? "/index.html" : url.pathname);
      }
    } catch {
      // fall through
    }
    json(res, 500, { error: "出錯" });
  }
}

async function handleWeb(request) {
  const url = new URL(request.url);
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.from(await request.arrayBuffer());
  const req = require("stream").Readable.from(body ? [body] : []);
  req.method = request.method;
  req.url = url.pathname + url.search;
  req.headers = Object.fromEntries(request.headers.entries());
  const chunks = [];
  let status = 200;
  let headers = {};
  const res = {
    writeHead(code, hdrs) {
      status = code;
      headers = hdrs || {};
    },
    write(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
  };
  await handler(req, res);
  return new Response(Buffer.concat(chunks), { status, headers });
}

const OWNER_ACTIONS = new Set([
  "/api/reset",
  "/api/clock",
  "/api/void",
  "/api/exempt",
  "/api/confirm",
  "/api/roster",
  "/api/profile",
  "/api/task-notice",
]);
const SHOP_ACTIONS = new Set(["/api/clock-in", "/api/clock-out", "/api/stock", "/api/delivery", "/api/stock-photo", "/api/hours-photo"]);

// 營業時間更改相：更改營業時間時同事要上載嘅相。只存相，唔會自動改營業時間。
const HOURS_PHOTO_SLOTS = {
  "pdd-wechat": "拼多多 WeChat 通知相",
  "pdd-platform": "拼多多平台更改相",
  "cainiao-dingtalk": "菜鳥釘釘通知相",
  "cainiao-platform": "菜鳥平台更改相",
  "door-hours": "門口營業時間相",
};

async function login(auth, req, res, body) {
  const portal = body.portal === "owner" ? "owner" : "shop";
  const token =
    portal === "owner"
      ? await auth.loginOwner(body.username, body.password, body.pathSecret)
      : await auth.loginShop(body.username, body.password);
  if (!token) return deny(res, 401, "帳號或密碼唔啱");
  const session = await auth.readSession(token);
  return json(res, 200, { ok: true, session: auth.publicSession(session) }, [sessionCookie(token, req)]);
}

async function stateFor(store, session) {
  const state = await buildState(store);
  await attachHoursPhotos(store, state);
  state.session = {
    role: session.role,
    username: session.username,
    label: session.label,
    lineIds: session.role === "shop" ? session.lineIds.slice() : null,
  };
  if (session.role !== "shop") return state;
  const allowed = new Set(session.lineIds);
  const trialPaused = (state.paused || []).filter((line) => allowed.has(line.id) && line.trialOpen);
  state.lines = state.lines.filter((line) => allowed.has(line.id)).concat(trialPaused);
  state.paused = [];
  state.unknown = [];
  state.staffProfiles = (state.staffProfiles || []).filter((row) => allowed.has(row.lineId));
  state.roster = (state.roster || []).filter((row) => allowed.has(row.lineId));
  const notes = state.notifications || { active: [], settled: [] };
  state.notifications = {
    active: (notes.active || []).filter((note) => allowed.has(note.lineId)),
    settled: (notes.settled || []).filter((note) => allowed.has(note.lineId)),
  };
  return state;
}

function canSeeDemoPhoto(session, lineLabel) {
  if (session.role === "owner") return true;
  const label = String(lineLabel || "");
  return session.lineIds.some((id) => {
    const line = getLine(id);
    if (!line) return false;
    return label === line.code || label === line.name || label === lineTitle(line) || label === id;
  });
}

function assertShopLine(session, lineId) {
  if (session.role === "owner") return;
  if (session.role !== "shop" || !session.lineIds.includes(lineId)) {
    const error = new Error("只可以為自己舖頭打卡");
    error.status = 403;
    throw error;
  }
}

function requireOwner(session) {
  if (!session || session.role !== "owner") {
    const error = new Error("呢個動作只限老闆");
    error.status = 403;
    throw error;
  }
}

async function handlePost(store, pathname, body, session) {
  if (OWNER_ACTIONS.has(pathname)) requireOwner(session);
  if (SHOP_ACTIONS.has(pathname)) assertShopLine(session, body.lineId);
  if (pathname === "/api/reset") {
    await store.reset();
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/clock") {
    await store.update((data) => applyClock(store, data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/clock-in") {
    await store.update((data) => addClockIn(store, data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/clock-out") {
    await store.update((data) => addClockOut(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/stock") {
    await store.update((data) => addStock(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/delivery") {
    await store.update((data) => addDelivery(store, data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/stock-photo") {
    await store.update((data) => addStockPhoto(store, data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/hours-photo") {
    await store.update((data) => addHoursPhoto(store, data, body, session));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/void") {
    await store.update((data) => voidRecord(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/exempt") {
    await store.update((data) => setExempt(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/confirm") {
    await store.update((data) => setConfirm(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/roster") {
    await store.update((data) => setRoster(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/profile") {
    await store.update((data) => setProfile(data, body));
    return { ok: true, state: await stateFor(store, session) };
  }
  if (pathname === "/api/task-notice") {
    await store.update((data) => recordTaskNotice(data, body, "owner"));
    return { ok: true, state: await stateFor(store, session) };
  }
  const error = new Error("搵唔到呢個動作");
  error.status = 404;
  throw error;
}

async function ensureClockDay(store) {
  await store.update((data) => {
    const changed = store.ensureStory(data, zonedParts(currentInstant(data)).date);
    if (!changed) data._noWrite = true;
  });
}


const shelfCheckCache = new Map();
const stockCheckCache = new Map();
const PENDING_SHELF = { pending: true, kind: null, ok: false, value: null, reason: "核對緊" };
const PENDING_STOCK = { pending: true, showsRate: false, rate: null, reason: "核對緊" };
const MISSING_SHELF = { kind: null, ok: false, value: null, reason: "相片檔案唔見" };
const MISSING_STOCK = { showsRate: false, rate: null, reason: "相片檔案唔見" };

let photoCheckRunning = null;
let photoCheckQueued = false;

function photoFile(store, photoPath) {
  const name = path.basename(String(photoPath || ""));
  const file = path.join(store.photoDir, name);
  if (!name || !file.startsWith(store.photoDir)) return { name, file, exists: false, key: "" };
  if (!fs.existsSync(file)) return { name, file, exists: false, key: "" };
  return { name, file, exists: true, key: `${file}:${fs.statSync(file).mtimeMs}` };
}

function eachHistoryPhoto(view, visit) {
  for (const group of [view.lines, view.paused, view.unknown]) {
    for (const line of group || []) {
      for (const row of line.history || []) visit(line, row);
    }
  }
}

function applyCachedShelfChecks(store, view) {
  let pending = false;
  eachHistoryPhoto(view, (_line, row) => {
    if (row.type !== "delivery" || !row.photo || row.voided) return;
    const info = photoFile(store, row.photo);
    if (!info.exists) {
      const missing = shelfCheckCache.get(`missing:${info.name}`);
      if (missing) {
        row.shelfCheck = missing;
        return;
      }
      row.shelfCheck = { ...PENDING_SHELF };
      pending = true;
      return;
    }
    if (shelfCheckCache.has(info.key)) {
      row.shelfCheck = shelfCheckCache.get(info.key);
      return;
    }
    row.shelfCheck = { ...PENDING_SHELF };
    pending = true;
  });
  return pending;
}

function applyCachedStockChecks(store, view) {
  let pending = false;
  eachHistoryPhoto(view, (_line, row) => {
    if ((row.type !== "delivery" && row.type !== "stocktake") || !row.photo || row.voided || row.demo) return;
    const info = photoFile(store, row.photo);
    if (!info.exists) {
      const missing = stockCheckCache.get(`missing:${info.name}`);
      if (missing) {
        row.stockCheck = missing;
        return;
      }
      row.stockCheck = { ...PENDING_STOCK };
      pending = true;
      return;
    }
    if (stockCheckCache.has(info.key)) {
      row.stockCheck = stockCheckCache.get(info.key);
      return;
    }
    row.stockCheck = { ...PENDING_STOCK };
    pending = true;
  });
  return pending;
}

function runPythonJson(script, files, timeoutMs) {
  return new Promise((resolve) => {
    if (!files.length) {
      resolve([]);
      return;
    }
    const child = spawn("python3", [script, ...files], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(stdout || "[]"));
      } catch {
        resolve([]);
      }
    });
  });
}

function schedulePhotoChecks(store) {
  if (photoCheckRunning) {
    photoCheckQueued = true;
    return photoCheckRunning;
  }
  photoCheckRunning = runPhotoChecks(store)
    .catch((error) => {
      console.error("photo check failed", error && error.message ? error.message : error);
    })
    .finally(() => {
      photoCheckRunning = null;
      if (photoCheckQueued) {
        photoCheckQueued = false;
        schedulePhotoChecks(store);
      }
    });
  return photoCheckRunning;
}

async function runPhotoChecks(store) {
  const data = await store.read();
  if (store.hydratePhotos) await store.hydratePhotos(data);
  const shelfJobs = [];
  const stockJobs = [];
  for (const row of data.records || []) {
    if (!row.photo || row.voided) continue;
    const info = photoFile(store, row.photo);
    if (row.type === "delivery") {
      if (!info.exists) shelfCheckCache.set(`missing:${info.name}`, MISSING_SHELF);
      else if (!shelfCheckCache.has(info.key) && !shelfJobs.includes(info.file)) shelfJobs.push(info.file);
    }
    if ((row.type === "delivery" || row.type === "stocktake") && !row.demo) {
      if (!info.exists) stockCheckCache.set(`missing:${info.name}`, MISSING_STOCK);
      else if (!stockCheckCache.has(info.key) && !stockJobs.includes(info.file)) stockJobs.push(info.file);
    }
  }
  if (shelfJobs.length) {
    const parsed = await runPythonJson(path.join(__dirname, "shelf_ocr.py"), shelfJobs, 30000);
    const byPath = new Map(parsed.map((item) => [item.path, item]));
    for (const file of shelfJobs) {
      if (!fs.existsSync(file)) continue;
      const found = byPath.get(file) || { kind: null, ok: false, value: null, reason: "未能核對相片" };
      const key = `${file}:${fs.statSync(file).mtimeMs}`;
      shelfCheckCache.set(key, { kind: found.kind, ok: !!found.ok, value: found.value || null, reason: found.reason || "" });
    }
  }
  if (stockJobs.length) {
    const parsed = await runPythonJson(path.join(__dirname, "stock_ocr.py"), stockJobs, 120000);
    const byPath = new Map(parsed.map((item) => [item.path, item]));
    for (const file of stockJobs) {
      if (!fs.existsSync(file)) continue;
      const found = byPath.get(file) || { showsRate: false, rate: null, reason: "未能核對相片" };
      const key = `${file}:${fs.statSync(file).mtimeMs}`;
      stockCheckCache.set(key, {
        showsRate: !!found.showsRate,
        rate: typeof found.rate === "number" ? found.rate : null,
        reason: found.reason || "",
      });
    }
  }
}

const STOCK_PASS_RATE = 95;
const STOCK_RECIPIENTS_BEFORE_CLOSE = ["該舖舖群", "Iris 大角咀", "自提點管理員 Iris", "Wayne", "Sun", "自提點內部群"];
const STOCK_RECIPIENTS_AFTER_CLOSE = ["Sun 私人對話"];

function shiftTime(hhmmText, delta) {
  const [h, m] = String(hhmmText).split(":").map(Number);
  const total = h * 60 + m + delta;
  const norm = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(norm / 60)).padStart(2, "0")}:${String(norm % 60).padStart(2, "0")}`;
}

function inTrialCheckScope(line) {
  return line.group !== "paused" && line.group !== "unknown";
}

function closingCheckFor(line, nowTime) {
  const schedule = line.schedule || {};
  if (line.group === "paused") return { applies: false, status: "skip", reason: "暫停跟，唔使交菜鳥盤庫相" };
  if (line.group === "unknown" || schedule.kind === "unknown") {
    return { applies: false, status: "skip", reason: "時間未知，冇關門時間，唔估關門時間，唔列入未達標" };
  }
  if (schedule.kind !== "open") return { applies: false, status: "skip", reason: "今日休息，唔使交菜鳥盤庫相" };
  if (!schedule.close) return { applies: false, status: "skip", reason: "今日冇關門時間，唔估關門時間，唔列入未達標" };

  const close = schedule.close;
  const checkAt = shiftTime(close, -25);
  const warnBy = shiftTime(close, -5);
  const due = nowTime >= checkAt;
  const afterClose = nowTime >= close;

  const photos = [];
  for (const row of line.history || []) {
    if (row.voided || row.demo || !row.photo) continue;
    const check = row.stockCheck || { showsRate: false, rate: null, reason: "未核對" };
    if (row.type === "stocktake") {
      photos.push({ id: row.id, photo: row.photo, time: row.time, source: "菜鳥盤庫相", showsRate: !!check.showsRate, rate: check.rate, reason: check.reason, pending: !!check.pending });
    } else if (row.type === "delivery" && check.showsRate) {
      photos.push({ id: row.id, photo: row.photo, time: row.time, source: "上架完成相，相入面有盤庫率", showsRate: true, rate: check.rate, reason: check.reason, pending: !!check.pending });
    } else if (row.type === "delivery" && check.pending) {
      photos.push({ id: row.id, photo: row.photo, time: row.time, source: "上架完成相", showsRate: false, rate: null, reason: check.reason, pending: true });
    }
  }
  const readable = photos.filter((p) => typeof p.rate === "number");
  const best = readable.length ? readable.reduce((a, b) => (b.rate > a.rate ? b : a)) : null;
  const pass = !!best && best.rate >= STOCK_PASS_RATE;
  const pending = !pass && photos.some((photo) => photo.pending);
  let gap = "";
  if (pending) gap = "核對緊";
  else if (!photos.length) gap = "未見菜鳥入庫盤庫相";
  else if (!best) gap = "有菜鳥盤庫相，但讀唔到盤庫率";
  else if (!pass) gap = `盤庫率 ${best.rate}% ，低過 95%`;

  return {
    applies: true,
    close,
    checkAt,
    warnBy,
    due,
    afterClose,
    status: pass ? "pass" : pending ? "pending" : due ? "fail" : "not-due",
    pass,
    pending,
    rate: best ? best.rate : null,
    gap,
    photos,
    needsPinduoduo: false,
    preparedRecipients: pass || pending ? [] : afterClose ? STOCK_RECIPIENTS_AFTER_CLOSE.slice() : STOCK_RECIPIENTS_BEFORE_CLOSE.slice(),
    sent: false,
  };
}

const BOARD_TASKS = ["營業時間", "營業時間更改", "返工打卡", "打卡", "菜鳥入庫", "三點前菜鳥上架相", "三點前上相", "收工前拼多多入庫", "收工前拼多多", "收工前菜鳥盤庫", "收工前盤庫", "收工前上相", "收工打卡"];
const BOARD_TASK_ALIASES = {
  營業時間更改: "營業時間",
  打卡: "返工打卡",
  三點前菜鳥上架相: "菜鳥入庫",
  三點前上相: "菜鳥入庫",
  收工前拼多多: "收工前拼多多入庫",
  收工前盤庫: "收工前菜鳥盤庫",
  收工前上相: "收工前菜鳥盤庫",
};

function noticeToken() {
  return (process.env.NOTICE_SENT_TOKEN || "").trim();
}

function tokenOk(given) {
  const expected = noticeToken();
  if (!expected) return false;
  const left = Buffer.from(String(given || ""));
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return require("crypto").timingSafeEqual(left, right);
}

function readNoticeToken(req, body) {
  const header = String((req && req.headers && (req.headers.authorization || req.headers["x-notice-token"])) || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  if (header) return header.trim();
  return String((body && (body.token || body.noticeToken)) || "").trim();
}

function noticesForLine(data, lineId, date) {
  const map = {};
  for (const row of data.taskNotices || []) {
    if (row.lineId !== lineId || row.date !== date || !row.sent) continue;
    map[row.task] = { sent: true, at: row.at || null };
  }
  return map;
}

async function attachTaskNotices(store, view) {
  const data = await store.read();
  const date = view.now.date;
  for (const line of [...(view.lines || []), ...(view.paused || []), ...(view.unknown || [])]) {
    line.taskNotices = noticesForLine(data, line.id, date);
    if (line.closingCheck) {
      line.closingCheck.sent = !!(
        (line.taskNotices["收工前菜鳥盤庫"] && line.taskNotices["收工前菜鳥盤庫"].sent) ||
        (line.taskNotices["收工前盤庫"] && line.taskNotices["收工前盤庫"].sent) ||
        (line.taskNotices["收工前上相"] && line.taskNotices["收工前上相"].sent)
      );
    }
  }
}

function recordTaskNotice(data, body, source) {
  const line = getLine(body.lineId);
  if (!line) throw new Error("搵唔到呢間舖");
  const rawTask = String(body.task || "").trim();
  const task = BOARD_TASK_ALIASES[rawTask] || rawTask;
  if (!BOARD_TASKS.includes(task)) throw new Error("唔知呢項係邊個燈");
  const now = currentInstant(data);
  const date = zonedParts(now).date;
  data.taskNotices = data.taskNotices || [];
  data.taskNotices = data.taskNotices.filter(
    (row) => !(row.lineId === line.id && row.date === date && row.task === task)
  );
  data.taskNotices.push({
    id: randomUUID(),
    date,
    lineId: line.id,
    task,
    sent: true,
    at: now.toISOString(),
    source: source || "recorded",
  });
}

function attachClosingChecks(view) {
  const nowTime = view.now.time;
  for (const line of view.lines || []) line.closingCheck = closingCheckFor(line, nowTime);
  for (const line of view.paused || []) line.closingCheck = { applies: false, status: "skip", reason: "暫停跟，唔使交菜鳥盤庫相" };
  for (const line of view.unknown || []) line.closingCheck = { applies: false, status: "skip", reason: "時間未知，冇關門時間，唔估關門時間，唔列入未達標" };
}

async function buildState(store) {
  const data = await store.read();
  const now = currentInstant(data);
  const view = evaluate(data, now);
  const shelfPending = applyCachedShelfChecks(store, view);
  const stockPending = applyCachedStockChecks(store, view);
  const photoChecksPending = shelfPending || stockPending;
  if (photoChecksPending) schedulePhotoChecks(store);
  attachClosingChecks(view);
  await attachTaskNotices(store, view);
  for (const line of [...(view.lines || []), ...(view.paused || []), ...(view.unknown || [])]) {
    line.trialCheckScope = inTrialCheckScope(line);
  }
  return {
    revision: data.revision,
    trial: true,
    photoChecksPending,
    persistence: persist.enabled() ? "shared-database" : "server-json",
    clock: {
      mode: data.clock.mode,
      iso: now.toISOString(),
      ...view.now,
      real: zonedParts(new Date()).time,
      demoDate: data.demoDate,
    },
    lines: view.lines,
    paused: view.paused,
    unknown: view.unknown,
    notifications: view.notifications,
    staffProfiles: data.staffProfiles,
    roster: data.roster.filter((row) => row.date === view.now.date),
    holidays: listHolidays(),
    trialCheckScope: (view.lines || []).map((line) => line.id),
    phase2: ["入貨", "拼多多", "通知舖頭"],
  };
}

function currentInstant(data) {
  if (!data.clock || data.clock.mode === "real") return new Date();
  return new Date(data.clock.iso);
}

function applyClock(storeApi, data, body) {
  if (body.preset === "real") {
    data.clock = { mode: "real", iso: new Date().toISOString() };
    return;
  }
  if (body.preset === "demo") {
    const date = data.demoDate || zonedParts(new Date()).date;
    const { defaultDemoInstant } = require("./seed");
    data.clock = { mode: "sim", iso: defaultDemoInstant(date).toISOString() };
    storeApi.ensureStory(data, date);
    return;
  }
  let next;
  if (body.preset === "sunday") {
    next = presetSunday(body.time || "14:55");
  } else if (body.preset === "holiday") {
    next = new Date(`2026-07-01T${body.time || "13:50"}:00+08:00`);
  } else if (body.addMinutes != null) {
    next = addMinutes(currentInstant(data), Number(body.addMinutes));
  } else if (body.date && body.time) {
    next = new Date(`${body.date}T${body.time}:00+08:00`);
  } else if (body.iso) {
    next = new Date(body.iso);
  } else {
    throw new Error("未講跳去邊個時間");
  }
  if (Number.isNaN(next.getTime())) throw new Error("時間無效");
  data.clock = { mode: "sim", iso: next.toISOString() };
  storeApi.ensureStory(data, zonedParts(next).date);
}

function presetSunday(time) {
  const today = zonedParts(new Date());
  const delta = (7 - today.weekday) % 7;
  const base = new Date(`${today.date}T${time}:00+08:00`);
  return new Date(base.getTime() + delta * 24 * 60 * 60 * 1000);
}

async function addClockIn(storeApi, data, body) {
  const line = mustActiveLine(body.lineId);
  const name = cleanName(body.staffName);
  const saved = body.photo ? await savePhoto(storeApi, body.photo) : null;
  const now = currentInstant(data);
  storeApi.ensureStory(data, zonedParts(now).date);
  const schedule = resolveSchedule(line, zonedParts(now).date);
  if (schedule.kind === "closed") {
    // Allowed, but the dashboard will not treat a closed day as late.
  }
  data.records.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    staffName: name,
    type: "in",
    at: now.toISOString(),
    photo: saved,
    note: cleanNote(body.note),
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: body.correctsId || null,
    items: null,
  });
}


async function addDelivery(storeApi, data, body) {
  const line = mustActiveLine(body.lineId);
  const name = optionalName(body.staffName);
  if (!body.photo) throw new Error("上架完成一定要有相");
  const saved = await savePhoto(storeApi, body.photo);
  const now = currentInstant(data);
  storeApi.ensureStory(data, zonedParts(now).date);
  data.records.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    staffName: name,
    type: "delivery",
    photoKind: body.photoKind === "pdd" ? "pdd" : body.photoKind === "cainiao" ? "cainiao" : null,
    at: now.toISOString(),
    photo: saved,
    note: cleanNote(body.note),
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: null,
    items: null,
  });
}

async function addStockPhoto(storeApi, data, body) {
  const line = mustActiveLine(body.lineId);
  const name = optionalName(body.staffName);
  if (!body.photo) throw new Error("菜鳥盤庫相一定要有相");
  const saved = await savePhoto(storeApi, body.photo);
  const now = currentInstant(data);
  storeApi.ensureStory(data, zonedParts(now).date);
  data.records.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    staffName: name,
    type: "stocktake",
    at: now.toISOString(),
    photo: saved,
    note: cleanNote(body.note),
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: null,
    items: null,
  });
}

async function attachHoursPhotos(store, state) {
  const rows = (await store.read()).hoursPhotos || [];
  for (const group of [state.lines, state.paused, state.unknown]) {
    for (const line of group || []) {
      const latest = {};
      for (const row of rows) {
        if (row.lineId !== line.id || !HOURS_PHOTO_SLOTS[row.slot]) continue;
        latest[row.slot] = { photo: row.photo, at: row.at, label: HOURS_PHOTO_SLOTS[row.slot] };
      }
      line.hoursPhotos = latest;
    }
  }
}

async function addHoursPhoto(storeApi, data, body, session) {
  const line = getLine(body.lineId);
  if (!line) throw new Error("搵唔到呢間舖");
  if (session && session.role === "shop" && !session.lineIds.includes(line.id)) {
    const error = new Error("只可以為自己舖頭上載");
    error.status = 403;
    throw error;
  }
  const slot = String(body.slot || "");
  if (!HOURS_PHOTO_SLOTS[slot]) throw new Error("唔知呢張係邊種營業時間相");
  if (!body.photo) throw new Error("要揀一張相");
  const saved = await savePhoto(storeApi, body.photo);
  data.hoursPhotos = data.hoursPhotos || [];
  data.hoursPhotos.push({
    id: randomUUID(),
    lineId: line.id,
    slot,
    photo: saved,
    at: new Date().toISOString(),
    uploadedBy: session ? session.username : null,
  });
}

function addClockOut(data, body) {
  const line = mustActiveLine(body.lineId);
  const name = cleanName(body.staffName);
  const kind = body.kind === "handover" ? "handover" : "out";
  const now = currentInstant(data);
  const date = zonedParts(now).date;
  const openIn = data.records.some(
    (row) =>
      row.lineId === line.id &&
      row.staffName === name &&
      row.type === "in" &&
      !row.voided &&
      zonedParts(row.at).date === date &&
      minuteStart(row.at).getTime() <= minuteStart(now).getTime()
  );
  if (!openIn) throw new Error("未見呢個名今日嘅上班紀錄，未可以落班");
  data.records.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    staffName: name,
    type: kind,
    at: now.toISOString(),
    photo: null,
    note: cleanNote(body.note),
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: null,
    items: null,
  });
}

function addStock(data, body) {
  const line = mustActiveLine(body.lineId);
  const name = cleanName(body.staffName);
  const items = Array.isArray(body.items) ? body.items : [];
  const clean = items
    .map((item) => ({
      name: String(item.name || "").trim(),
      qty: String(item.qty || "").trim(),
      unit: String(item.unit || "件").trim() || "件",
    }))
    .filter((item) => item.name && item.qty);
  if (!clean.length) throw new Error("盤庫至少要一行貨品同數量");
  data.records.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    staffName: name,
    type: "stock",
    at: currentInstant(data).toISOString(),
    photo: null,
    note: cleanNote(body.note),
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: null,
    items: clean,
  });
}

function voidRecord(data, body) {
  const row = data.records.find((item) => item.id === body.recordId);
  if (!row) throw new Error("搵唔到呢筆紀錄");
  if (row.voided) throw new Error("呢筆已經作廢");
  const reason = cleanNote(body.reason);
  if (!reason) throw new Error("作廢要寫原因，唔好靜靜覆蓋");
  row.voided = true;
  row.voidReason = reason;
  row.voidedAt = currentInstant(data).toISOString();
}

function setExempt(data, body) {
  const line = mustActiveLine(body.lineId);
  const name = body.staffName ? cleanName(body.staffName) : null;
  const date = zonedParts(currentInstant(data)).date;
  const now = currentInstant(data).toISOString();
  if (body.remove) {
    data.exemptions = data.exemptions.filter(
      (row) => !(row.lineId === line.id && row.date === date && (row.staffName || null) === name)
    );
    return;
  }
  data.exemptions = data.exemptions.filter(
    (row) => !(row.lineId === line.id && row.date === date && (row.staffName || null) === name)
  );
  data.exemptions.push({
    id: randomUUID(),
    demo: false,
    date,
    lineId: line.id,
    staffName: name,
    at: now,
    note: cleanNote(body.note) || "老闆口頭豁免",
  });
}

function setConfirm(data, body) {
  const line = mustActiveLine(body.lineId);
  const name = body.staffName ? cleanName(body.staffName) : null;
  const date = zonedParts(currentInstant(data)).date;
  if (body.remove) {
    data.confirmations = data.confirmations.filter(
      (row) => !(row.lineId === line.id && row.date === date && (row.staffName || null) === name)
    );
    return;
  }
  data.confirmations.push({
    id: randomUUID(),
    demo: false,
    date,
    lineId: line.id,
    staffName: name,
    at: currentInstant(data).toISOString(),
    note: cleanNote(body.note),
  });
}

function setRoster(data, body) {
  const line = mustActiveLine(body.lineId);
  const date = zonedParts(currentInstant(data)).date;
  const people = Array.isArray(body.people) ? body.people : [];
  const next = [];
  for (const person of people) {
    const name = String(person.name || "").trim();
    if (!name) continue;
    next.push({
      id: randomUUID(),
      demo: false,
      date,
      lineId: line.id,
      name: cleanName(name),
      start: cleanTime(person.start),
      end: cleanTime(person.end),
    });
  }
  data.roster = data.roster.filter((row) => !(row.lineId === line.id && row.date === date));
  data.roster.push(...next);
}

function setProfile(data, body) {
  const line = mustActiveLine(body.lineId);
  const name = cleanName(body.name);
  data.staffProfiles = data.staffProfiles.filter((row) => !(row.lineId === line.id && row.name === name));
  if (body.remove) return;
  const start = cleanTime(body.start);
  const end = cleanTime(body.end);
  if (!start && !end && !body.note) return;
  data.staffProfiles.push({
    id: randomUUID(),
    demo: false,
    lineId: line.id,
    name,
    start,
    end,
    note: cleanNote(body.note),
  });
}

function mustActiveLine(id) {
  const line = getLine(id);
  if (!line) throw new Error("搵唔到呢條線");
  if (line.group === "paused" && !line.trialOpen) throw new Error(`${lineTitle(line)} 暫停跟，唔收打卡`);
  if (line.group === "unknown") throw new Error(`${lineTitle(line)} 時間未知，監察關閉，唔當打卡線`);
  return line;
}

function cleanName(value) {
  const name = String(value || "").trim();
  if (!name) throw new Error("要填今日當值姓名");
  if (name.length > 30) throw new Error("姓名太長");
  return name;
}

function optionalName(value) {
  const name = String(value || "").trim();
  if (!name) return null;
  if (name.length > 30) throw new Error("姓名太長");
  return name;
}

function cleanNote(value) {
  return String(value || "").trim().slice(0, 200);
}

function cleanTime(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) throw new Error("時間要好似 15:00");
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) throw new Error("時間無效");
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

async function savePhoto(storeApi, dataUrl) {
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl));
  if (!match) throw new Error("相片格式要係 JPEG、PNG 或 WebP");
  const buf = Buffer.from(match[2], "base64");
  if (!buf.length) throw new Error("相片係空嘅");
  if (buf.length > 2_500_000) throw new Error("相片太大，請再影一張近啲嘅");
  const ext = match[1] === "png" ? "png" : match[1] === "webp" ? "webp" : "jpg";
  const name = `${randomUUID()}.${ext}`;
  await storeApi.savePhotoFile(name, buf);
  return `/photos/${name}`;
}

async function sendPhoto(storeApi, res, pathname, session) {
  const name = path.basename(pathname);
  if (!/^[\w.-]+$/.test(name)) {
    json(res, 400, { error: "相片路徑無效" });
    return;
  }
  if (storeApi.ensurePhotoLocal) await storeApi.ensurePhotoLocal(name);
  const file = path.join(storeApi.photoDir, name);
  if (!file.startsWith(storeApi.photoDir) || !fs.existsSync(file)) {
    json(res, 404, { error: "搵唔到相片" });
    return;
  }
  if (session && session.role === "shop") {
    const photoPath = `/photos/${name}`;
    const data = await storeApi.read();
    const ownerLine =
      data.records.find((row) => row.photo === photoPath) ||
      (data.hoursPhotos || []).find((row) => row.photo === photoPath);
    if (!ownerLine || !session.lineIds.includes(ownerLine.lineId)) {
      return deny(res, 403, "唔可以睇其他舖頭嘅相");
    }
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
  res.end(fs.readFileSync(file));
}

function sendStatic(res, pathname) {
  const raw = pathname === "/" ? "/index.html" : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, raw));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    json(res, 404, { error: "搵唔到頁面" });
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  res.end(fs.readFileSync(file));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 8_000_000) {
        reject(Object.assign(new Error("上傳太大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!size) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("資料格式唔啱"));
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, payload, cookies) {
  const body = JSON.stringify(payload);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  };
  if (cookies && cookies.length) headers["Set-Cookie"] = cookies;
  res.writeHead(status, headers);
  res.end(body);
}

function deny(res, status, message) {
  json(res, status, { error: message });
}

function cookieSecure(req) {
  const proto = String((req && req.headers && req.headers["x-forwarded-proto"]) || "");
  return proto.split(",")[0].trim() === "https" ? "; Secure" : "";
}

function sessionCookie(token, req) {
  return `spc_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${12 * 60 * 60}${cookieSecure(req)}`;
}

function clearCookie() {
  return "spc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0";
}

function svg(res, text) {
  res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" });
  res.end(text);
}

function demoSvg(line, name) {
  const safeLine = escapeXml(line).slice(0, 40);
  const safeName = escapeXml(name).slice(0, 40);
  const hue = [...`${line}${name}`].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 360;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640" viewBox="0 0 480 640">
  <rect width="480" height="640" fill="hsl(${hue} 28% 28%)"/>
  <rect x="36" y="48" width="408" height="64" rx="12" fill="hsl(${hue} 40% 92%)"/>
  <text x="240" y="90" text-anchor="middle" font-family="PingFang HK, Noto Sans CJK TC, WenQuanYi Micro Hei, sans-serif" font-size="28" fill="#1c1915">示範資料 · 唔係真打卡相</text>
  <circle cx="240" cy="280" r="78" fill="hsl(${hue} 35% 78%)"/>
  <text x="240" y="292" text-anchor="middle" font-family="PingFang HK, Noto Sans CJK TC, WenQuanYi Micro Hei, sans-serif" font-size="32" fill="#1c1915">${safeName}</text>
  <text x="240" y="430" text-anchor="middle" font-family="PingFang HK, Noto Sans CJK TC, WenQuanYi Micro Hei, sans-serif" font-size="28" fill="#f6f1e6">${safeLine}</text>
  <text x="240" y="560" text-anchor="middle" font-family="PingFang HK, Noto Sans CJK TC, WenQuanYi Micro Hei, sans-serif" font-size="22" fill="#f6f1e6">示範相</text>
</svg>`;
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
}

if (require.main === module) {
  const port = PORT;
  expressApp.listen(port, "0.0.0.0", () => {
    console.log(`自提點打卡試用版 http://127.0.0.1:${port}`);
    console.log("舖頭要登入。老闆管理連結同密碼唔好傳出去。");
    console.log("試用版唔會通知任何舖頭，亦唔會改現有 WhatsApp 打卡。");
  });
}

module.exports = expressApp;
module.exports.start = start;
module.exports.handleWeb = handleWeb;
module.exports.createApp = createApp;
module.exports.getApp = getApp;
