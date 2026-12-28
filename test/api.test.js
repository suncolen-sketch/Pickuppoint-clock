const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start } = require("../src/server");

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let ownerCookie = "";

function readCredentials(dir) {
  const text = fs.readFileSync(path.join(dir, "login-credentials.txt"), "utf8");
  const ownerUser = /老闆帳號：(\S+)/.exec(text)[1];
  const ownerPass = /老闆密碼：(\S+)/.exec(text)[1];
  const secret = /路徑：\/manage\/(\S+)/.exec(text)[1];
  const shops = [];
  const re = /帳號：(shop-\S+)\n\s+密碼：(\S+)\n\s+可打卡線：([^\n]+)/g;
  let match;
  while ((match = re.exec(text))) {
    shops.push({ username: match[1], password: match[2], lineIds: match[3].split("、").map((item) => item.trim()) });
  }
  return { ownerUser, ownerPass, secret, shops };
}

async function request(port, method, pathname, body, cookie = ownerCookie) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  const setCookie = response.headers.get("set-cookie") || "";
  return { status: response.status, data, setCookie };
}

async function loginOwner(port, dir) {
  const creds = readCredentials(dir);
  const response = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      portal: "owner",
      username: creds.ownerUser,
      password: creds.ownerPass,
      pathSecret: creds.secret,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "owner login failed");
  ownerCookie = (response.headers.get("set-cookie") || "").split(";")[0];
  return creds;
}

test("clock-in photo, clock-out, stock count and Sunday warnings persist", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-clock-"));
  const first = await start({ port: 0, dataDir: dir });
  try {
    await loginOwner(first.port, dir);
    const missing = await request(first.port, "POST", "/api/clock-in", {
      lineId: "x52",
      staffName: "冇相都可以上班",
    });
    assert.equal(missing.status, 200);

    const deliveryMissing = await request(first.port, "POST", "/api/delivery", {
      lineId: "x52",
      staffName: "試用員",
    });
    assert.equal(deliveryMissing.status, 400);

    const paused = await request(first.port, "POST", "/api/clock-in", {
      lineId: "fulai",
      staffName: "試用員",
      photo: PNG,
    });
    assert.equal(paused.status, 400);

    let response = await request(first.port, "POST", "/api/clock", {
      date: "2026-12-11",
      time: "16:00",
    });
    response = await request(first.port, "POST", "/api/clock-in", {
      lineId: "x52",
      staffName: "試用員",
      photo: PNG,
      note: "試相",
    });
    assert.equal(response.status, 200);
    let person = response.data.state.lines.find((row) => row.id === "x52").people[0];
    assert.equal(person.name, "試用員");
    assert.equal(person.lateMin, 120);
    assert.equal(person.activeAlert, false);
    assert.match(person.clockIn.photo, /^\/photos\//);
    const photoResponse = await fetch(`http://127.0.0.1:${first.port}${person.clockIn.photo}`, { headers: { Cookie: ownerCookie } });
    assert.equal(photoResponse.status, 200);

    response = await request(first.port, "POST", "/api/clock", { date: "2026-12-11", time: "20:10" });
    response = await request(first.port, "POST", "/api/clock-out", {
      lineId: "x52",
      staffName: "試用員",
      kind: "handover",
      note: "交俾同事",
    });
    person = response.data.state.lines.find((row) => row.id === "x52").people[0];
    assert.equal(person.clockOut.kind, "handover");
    assert.equal(person.clockOut.late, false);

    response = await request(first.port, "POST", "/api/clock", { date: "2026-12-11", time: "20:40" });
    response = await request(first.port, "POST", "/api/clock-out", {
      lineId: "x52",
      staffName: "試用員",
      kind: "out",
    });
    person = response.data.state.lines.find((row) => row.id === "x52").people[0];
    assert.equal(person.clockOut.kind, "official");
    assert.equal(person.clockOut.late, false);
    assert.equal(person.clockOut.afterCloseMin, 40);

    response = await request(first.port, "POST", "/api/stock", {
      lineId: "x52",
      staffName: "試用員",
      items: [{ name: "口罩", qty: "4", unit: "盒" }],
      note: "試盤",
    });
    const stock = response.data.state.lines.find((row) => row.id === "x52").stock;
    assert.equal(stock.at(-1).items[0].name, "口罩");
    assert.equal(stock.at(-1).demo, false);

    response = await request(first.port, "POST", "/api/clock", { date: "2026-12-13", time: "15:05" });
    const sunday = response.data.state;
    assert.equal(sunday.clock.weekdayZh, "日");
    const cheongning = sunday.lines.find((row) => row.id === "cheongning");
    const r73 = sunday.lines.find((row) => row.id === "r73");
    assert.equal(cheongning.schedule.open, "15:00");
    assert.equal(cheongning.people[0].alertLevel, "first");
    assert.equal(cheongning.people[0].chip, "系統未見");
    assert.equal(r73.schedule.kind, "closed");
    assert.equal(sunday.notifications.active.some((note) => note.lineId === "r73"), false);
    assert.ok(sunday.notifications.active.some((note) => note.lineId === "cheongning"));
  } finally {
    await new Promise((resolve) => first.server.close(resolve));
  }

  const second = await start({ port: 0, dataDir: dir });
  try {
    await loginOwner(second.port, dir);
    const again = await request(second.port, "GET", "/api/state");
    assert.equal(again.data.clock.date, "2026-12-13");
    assert.equal(again.data.lines.find((row) => row.id === "r73").schedule.kind, "closed");
    const friday = await request(second.port, "POST", "/api/clock", { date: "2026-12-11", time: "20:40" });
    const person = friday.data.state.lines.find((row) => row.id === "x52").people[0];
    assert.equal(person.name, "試用員");
    assert.match(person.clockIn.photo, /^\/photos\//);
    assert.equal(person.clockOut.kind, "official");
    const stock = friday.data.state.lines.find((row) => row.id === "x52").stock;
    assert.ok(stock.some((row) => row.items.some((item) => item.name === "口罩")));
  } finally {
    await new Promise((resolve) => second.server.close(resolve));
  }
});

test("closing uploads keep photoKind and stocktake photos for the boss lights", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(appJs, /name: "營業時間"/);
  assert.match(appJs, /name: "返工打卡"/);
  assert.match(appJs, /name: "菜鳥入庫"/);
  assert.match(appJs, /name: "收工前拼多多入庫"/);
  assert.match(appJs, /name: "收工前菜鳥盤庫"/);
  assert.match(appJs, /function unfinishedSummary/);
  assert.match(appJs, /task\.color === "red" && task\.name !== "營業時間"/);
  assert.match(appJs, /今日未完成/);
  assert.doesNotMatch(appJs, /meifang-unknown/);
  assert.doesNotMatch(appJs, /葵芳美芳自提點（無代碼群）/);
  assert.doesNotMatch(appJs, /name: "三點前上相"/);
  assert.doesNotMatch(appJs, /name: "收工前上相"/);
  assert.doesNotMatch(appJs, /菜料/);
  assert.match(appJs, /CAINIAO_ONLY_LINES/);
  assert.match(appJs, /PDD_ONLY_LINES/);
  assert.match(appJs, /NO_CAINIAO_INBOUND_LINES/);
  assert.match(appJs, /: "grey"/);
  assert.doesNotMatch(appJs, /CAINIAO_ONLY_LINES = new Set\(\["r74"/);
  assert.doesNotMatch(appJs, /試用範圍：今次核 R73/);
  assert.doesNotMatch(appJs, /試用範圍：今次只核 R73/);
  assert.match(appJs, /row\.photoKind === "pdd"/);
  assert.match(appJs, /row\.type === "stocktake"/);
  assert.match(appJs, /row\.photoKind !== "pdd"/);
  assert.match(appJs, /clockInExempted/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-close-"));
  const app = await start({ port: 0, dataDir: dir });
  try {
    await loginOwner(app.port, dir);
    await request(app.port, "POST", "/api/clock", { date: "2026-12-27", time: "17:40" });
    const before = await request(app.port, "GET", "/api/state");
    const d69Before = before.data.lines.find((row) => row.id === "d69");
    assert.equal(d69Before.closingCheck.due, true);
    assert.equal((d69Before.history || []).some((row) => row.type === "delivery" && row.photoKind === "pdd" && !row.voided), false);
    assert.equal((d69Before.history || []).some((row) => row.type === "stocktake" && !row.voided), false);

    let response = await request(app.port, "POST", "/api/delivery", {
      lineId: "d69",
      staffName: "預覽同事",
      photo: PNG,
      photoKind: "pdd",
    });
    assert.equal(response.status, 200);
    response = await request(app.port, "POST", "/api/stock-photo", {
      lineId: "d69",
      staffName: "預覽同事",
      photo: PNG,
    });
    assert.equal(response.status, 200);
    const d69 = response.data.state.lines.find((row) => row.id === "d69");
    assert.equal(d69.history.some((row) => row.type === "delivery" && row.photoKind === "pdd" && row.photo && !row.voided), true);
    assert.equal(d69.history.some((row) => row.type === "stocktake" && row.photo && !row.voided), true);
    assert.equal(d69.closingCheck.pass, false);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test("shop photo uploads can proceed without a duty name, punches still require one", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(appJs, /data-action="submit-in" \$\{named \? "" : "disabled"\}/);
  assert.doesNotMatch(appJs, /要先填今日當值姓名/);
  assert.doesNotMatch(appJs, /pick-cainiao-shelf" \$\{named/);
  assert.doesNotMatch(appJs, /pick-pdd-shelf" \$\{named/);
  assert.doesNotMatch(appJs, /pick-stock-photo" \$\{named/);
  assert.match(appJs, /querySelectorAll\('\[data-action="submit-in"\]'\)/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-photo-name-"));
  const app = await start({ port: 0, dataDir: dir });
  try {
    await loginOwner(app.port, dir);
    const missingIn = await request(app.port, "POST", "/api/clock-in", { lineId: "d69" });
    assert.equal(missingIn.status, 400);
    assert.match(missingIn.data.error, /要填今日當值姓名/);

    const missingOut = await request(app.port, "POST", "/api/clock-out", { lineId: "d69", kind: "out" });
    assert.equal(missingOut.status, 400);
    assert.match(missingOut.data.error, /要填今日當值姓名/);

    let response = await request(app.port, "POST", "/api/delivery", {
      lineId: "d69",
      photo: PNG,
      photoKind: "cainiao",
    });
    assert.equal(response.status, 200);
    let d69 = response.data.state.lines.find((row) => row.id === "d69");
    const unnamedCainiao = d69.history.find((row) => row.type === "delivery" && row.photoKind === "cainiao" && !row.voided && !row.demo);
    assert.ok(unnamedCainiao);
    assert.equal(unnamedCainiao.staffName, null);
    assert.match(unnamedCainiao.photo, /^\/photos\//);

    response = await request(app.port, "POST", "/api/delivery", {
      lineId: "d69",
      staffName: "   ",
      photo: PNG,
      photoKind: "pdd",
    });
    assert.equal(response.status, 200);
    d69 = response.data.state.lines.find((row) => row.id === "d69");
    const unnamedPdd = d69.history.find((row) => row.type === "delivery" && row.photoKind === "pdd" && !row.voided && !row.demo);
    assert.ok(unnamedPdd);
    assert.equal(unnamedPdd.staffName, null);

    response = await request(app.port, "POST", "/api/stock-photo", {
      lineId: "d69",
      photo: PNG,
    });
    assert.equal(response.status, 200);
    d69 = response.data.state.lines.find((row) => row.id === "d69");
    const unnamedStock = d69.history.find((row) => row.type === "stocktake" && !row.voided && !row.demo);
    assert.ok(unnamedStock);
    assert.equal(unnamedStock.staffName, null);
    assert.match(unnamedStock.photo, /^\/photos\//);

    response = await request(app.port, "POST", "/api/delivery", {
      lineId: "d69",
      staffName: "有名同事",
      photo: PNG,
      photoKind: "cainiao",
    });
    assert.equal(response.status, 200);
    d69 = response.data.state.lines.find((row) => row.id === "d69");
    assert.equal(
      d69.history.some((row) => row.type === "delivery" && row.photoKind === "cainiao" && row.staffName === "有名同事" && !row.voided),
      true
    );
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test("login and state stay available while photo checks run, and auto refresh is once a minute", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const serverJs = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.match(appJs, /setInterval\(\(\) => \{[\s\S]*load\(\)\.catch\(\(\) => \{\}\);\s*\}, 60000\);/);
  assert.doesNotMatch(appJs, /\}, 4000\);/);
  assert.doesNotMatch(serverJs, /spawnSync/);
  assert.match(appJs, /await load\(\);/);
  assert.match(appJs, /toast = "已登入"/);
  assert.match(appJs, /READ_TIMEOUT_MS = 5000/);
  assert.match(appJs, /READ_IMMEDIATE_RETRIES = 3/);
  assert.match(appJs, /READ_SLOW_RETRY_MS = 8000/);
  assert.match(appJs, /controller\.abort\(\)/);
  assert.match(appJs, /讀資料較慢，稍後再試/);
  assert.match(appJs, /readJson\("\/api\/session"\)/);
  assert.match(appJs, /readJson\("\/api\/state"\)/);
  assert.doesNotMatch(appJs, /readJson\("\/api\/clock-in"\)/);
  assert.doesNotMatch(appJs, /readJson\("\/api\/clock-out"\)/);
  assert.doesNotMatch(appJs, /readJson\("\/api\/delivery"\)/);
  assert.doesNotMatch(appJs, /readJson\("\/api\/stock-photo"\)/);
  assert.match(appJs, /async function post\(path, body\) \{\n  const response = await fetch\(path, \{/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-login-fast-"));
  const app = await start({ port: 0, dataDir: dir });
  try {
    const creds = await loginOwner(app.port, dir);
    const shop = creds.shops.find((row) => row.username === "shop-d69") || creds.shops[0];
    await request(app.port, "POST", "/api/delivery", {
      lineId: "d69",
      photo: PNG,
      photoKind: "cainiao",
    });

    const started = Date.now();
    const [login, state] = await Promise.all([
      fetch(`http://127.0.0.1:${app.port}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ portal: "shop", username: shop.username, password: shop.password }),
      }).then(async (response) => ({ status: response.status, data: await response.json() })),
      request(app.port, "GET", "/api/state"),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(login.status, 200);
    assert.equal(login.data.session.role, "shop");
    assert.equal(state.status, 200);
    assert.ok(elapsed < 5000, `login and state took ${elapsed}ms`);
    const d69 = state.data.lines.find((row) => row.id === "d69");
    assert.equal(d69.history.some((row) => row.type === "delivery" && row.photo && !row.voided), true);

    let ready = state.data;
    for (let i = 0; i < 20 && ready.photoChecksPending; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      ready = (await request(app.port, "GET", "/api/state")).data;
    }
    const checked = ready.lines.find((row) => row.id === "d69").history.find((row) => row.type === "delivery" && row.photo && !row.voided && !row.demo);
    assert.ok(checked);
    assert.equal(!!(checked.shelfCheck && checked.shelfCheck.pending), false);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
