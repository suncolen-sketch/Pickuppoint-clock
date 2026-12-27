const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start } = require("../src/server");

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function readCredentials(dir) {
  const text = fs.readFileSync(path.join(dir, "login-credentials.txt"), "utf8");
  const ownerUser = /老闆帳號：(\S+)/.exec(text)[1];
  const ownerPass = /老闆密碼：(\S+)/.exec(text)[1];
  const secret = /路徑：\/manage\/(\S+)/.exec(text)[1];
  const shops = [];
  const re = /帳號：(shop-\S+)\n\s+密碼：(\S+)\n\s+可打卡線：([^\n]+)/g;
  let match;
  while ((match = re.exec(text))) {
    shops.push({
      username: match[1],
      password: match[2],
      lineIds: match[3].split("、").map((item) => item.trim()),
    });
  }
  return { ownerUser, ownerPass, secret, shops, text };
}

async function call(port, method, pathname, body, cookie) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : await response.text();
  return {
    status: response.status,
    data,
    cookie: (response.headers.get("set-cookie") || "").split(";")[0],
  };
}

async function loginShop(port, shop) {
  const response = await call(port, "POST", "/api/login", {
    portal: "shop",
    username: shop.username,
    password: shop.password,
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.session.role, "shop");
  return response.cookie;
}

async function loginOwner(port, creds) {
  const response = await call(port, "POST", "/api/login", {
    portal: "owner",
    username: creds.ownerUser,
    password: creds.ownerPass,
    pathSecret: creds.secret,
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.session.role, "owner");
  return response.cookie;
}

test("login permissions keep shops apart and reserve owner actions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-auth-"));
  const app = await start({ port: 0, dataDir: dir });
  try {
    const creds = readCredentials(dir);
    assert.equal(creds.shops.length, 17);
    const paktin = creds.shops.find((shop) => shop.username === "shop-paktin");
    assert.ok(paktin);
    assert.deepEqual(paktin.lineIds, ["paktin"]);
    assert.equal(creds.shops.some((shop) => shop.username === "shop-baitian"), false);
    const federal = creds.shops.find((shop) => shop.username === "shop-federal");
    assert.ok(federal);
    assert.deepEqual(federal.lineIds, ["federal"]);
    const w32 = creds.shops.find((shop) => shop.username === "shop-w32");
    assert.deepEqual(w32.lineIds, ["w32-store", "w32-pickup"]);
    assert.equal(creds.shops.some((shop) => shop.lineIds.includes("fulai")), false);
    assert.equal(creds.shops.some((shop) => shop.lineIds.includes("r75")), false);
    assert.equal(creds.shops.some((shop) => shop.lineIds.includes("pdd-leemuk")), false);

    const anonState = await call(app.port, "GET", "/api/state");
    assert.equal(anonState.status, 401);
    const anonIn = await call(app.port, "POST", "/api/clock-in", {
      lineId: "x52",
      staffName: "未登入",
      photo: PNG,
    });
    assert.equal(anonIn.status, 401);
    const anonExempt = await call(app.port, "POST", "/api/exempt", { lineId: "x52" });
    assert.equal(anonExempt.status, 401);

    const badOwnerPath = await call(app.port, "GET", "/manage/not-the-secret");
    assert.equal(badOwnerPath.status, 404);
    const ownerPage = await call(app.port, "GET", `/manage/${creds.secret}`);
    assert.equal(ownerPage.status, 200);

    const shopOwnerPortal = await call(app.port, "POST", "/api/login", {
      portal: "owner",
      username: creds.shops[0].username,
      password: creds.shops[0].password,
      pathSecret: creds.secret,
    });
    assert.equal(shopOwnerPortal.status, 401);

    const ownerWithoutSecret = await call(app.port, "POST", "/api/login", {
      portal: "owner",
      username: creds.ownerUser,
      password: creds.ownerPass,
    });
    assert.equal(ownerWithoutSecret.status, 401);

    const shopA = creds.shops.find((shop) => shop.username === "shop-x52");
    const shopB = creds.shops.find((shop) => shop.username === "shop-r86");
    const cookieA = await loginShop(app.port, shopA);
    const cookieB = await loginShop(app.port, shopB);
    const cookieW32 = await loginShop(app.port, w32);

    const stateA = await call(app.port, "GET", "/api/state", null, cookieA);
    assert.equal(stateA.status, 200);
    assert.deepEqual(stateA.data.lines.map((line) => line.id), ["x52"]);
    assert.equal(stateA.data.paused.length, 0);
    assert.equal(stateA.data.unknown.length, 0);
    assert.equal(stateA.data.lines.some((line) => line.id === "r86"), false);

    const stateW32 = await call(app.port, "GET", "/api/state", null, cookieW32);
    assert.deepEqual(
      stateW32.data.lines.map((line) => line.id).sort(),
      ["w32-pickup", "w32-store"]
    );

    const crossWrite = await call(
      app.port,
      "POST",
      "/api/clock-in",
      { lineId: "r86", staffName: "越權", photo: PNG },
      cookieA
    );
    assert.equal(crossWrite.status, 403);

    const ownWrite = await call(
      app.port,
      "POST",
      "/api/clock-in",
      { lineId: "x52", staffName: "X52同事", photo: PNG },
      cookieA
    );
    assert.equal(ownWrite.status, 200);
    const ownPerson = ownWrite.data.state.lines.find((line) => line.id === "x52").people.find((person) => person.name === "X52同事");
    assert.ok(ownPerson.clockIn.photo);

    const w32Store = await call(
      app.port,
      "POST",
      "/api/clock-in",
      { lineId: "w32-store", staffName: "士多同事", photo: PNG },
      cookieW32
    );
    assert.equal(w32Store.status, 200);
    const w32Pickup = await call(
      app.port,
      "POST",
      "/api/clock-in",
      { lineId: "w32-pickup", staffName: "自提同事", photo: PNG },
      cookieW32
    );
    assert.equal(w32Pickup.status, 200);
    const w32Other = await call(
      app.port,
      "POST",
      "/api/clock-in",
      { lineId: "x52", staffName: "越權", photo: PNG },
      cookieW32
    );
    assert.equal(w32Other.status, 403);

    const stateB = await call(app.port, "GET", "/api/state", null, cookieB);
    const bText = JSON.stringify(stateB.data);
    assert.equal(bText.includes("X52同事"), false);
    assert.deepEqual(stateB.data.lines.map((line) => line.id), ["r86"]);

    const photoB = await fetch(`http://127.0.0.1:${app.port}${ownPerson.clockIn.photo}`, {
      headers: { Cookie: cookieB },
    });
    assert.equal(photoB.status, 403);
    const photoA = await fetch(`http://127.0.0.1:${app.port}${ownPerson.clockIn.photo}`, {
      headers: { Cookie: cookieA },
    });
    assert.equal(photoA.status, 200);

    const recordId = ownPerson.clockIn.id;
    for (const [pathname, body] of [
      ["/api/exempt", { lineId: "x52", staffName: "X52同事" }],
      ["/api/confirm", { lineId: "x52", staffName: "X52同事" }],
      ["/api/void", { recordId, reason: "舖頭唔可以作廢" }],
      ["/api/roster", { lineId: "x52", people: [{ name: "越權" }] }],
      ["/api/profile", { lineId: "x52", name: "越權", start: "15:00" }],
      ["/api/clock", { addMinutes: 5 }],
      ["/api/reset", {}],
    ]) {
      const denied = await call(app.port, "POST", pathname, body, cookieA);
      assert.equal(denied.status, 403, pathname);
    }

    const ownerCookie = await loginOwner(app.port, creds);
    const ownerState = await call(app.port, "GET", "/api/state", null, ownerCookie);
    assert.equal(ownerState.status, 200);
    assert.ok(ownerState.data.lines.length >= 16);
    assert.ok(ownerState.data.lines.some((line) => line.id === "x52"));
    assert.ok(ownerState.data.lines.some((line) => line.id === "r86"));
    assert.ok(JSON.stringify(ownerState.data).includes("X52同事"));

    const exempt = await call(
      app.port,
      "POST",
      "/api/exempt",
      { lineId: "x52", staffName: "X52同事", note: "老闆測試豁免" },
      ownerCookie
    );
    assert.equal(exempt.status, 200);
    const exempted = exempt.data.state.lines
      .find((line) => line.id === "x52")
      .people.find((person) => person.name === "X52同事");
    assert.equal(exempted.exempted, true);

    const roster = await call(
      app.port,
      "POST",
      "/api/roster",
      { lineId: "r86", people: [{ name: "當值測試", start: "10:00" }] },
      ownerCookie
    );
    assert.equal(roster.status, 200);
    assert.ok(roster.data.state.roster.some((row) => row.lineId === "r86" && row.name === "當值測試"));

    const profile = await call(
      app.port,
      "POST",
      "/api/profile",
      { lineId: "q57", name: "個人測試", start: "15:00", end: "20:00" },
      ownerCookie
    );
    assert.equal(profile.status, 200);
    assert.ok(profile.data.state.staffProfiles.some((row) => row.name === "個人測試"));

    const clock = await call(app.port, "POST", "/api/clock", { date: "2026-12-11", time: "16:00" }, ownerCookie);
    assert.equal(clock.status, 200);
    assert.equal(clock.data.state.clock.time, "16:00");

    const ownerPhoto = await fetch(`http://127.0.0.1:${app.port}${ownPerson.clockIn.photo}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerPhoto.status, 200);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
