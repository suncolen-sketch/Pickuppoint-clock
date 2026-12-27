const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start } = require("../src/server");

function readCredentials(dir) {
  const text = fs.readFileSync(path.join(dir, "login-credentials.txt"), "utf8");
  const ownerUser = /老闆帳號：(\S+)/.exec(text)[1];
  const ownerPass = /老闆密碼：(\S+)/.exec(text)[1];
  const secret = /路徑：\/manage\/(\S+)/.exec(text)[1];
  const shops = [];
  const re = /帳號：(shop-\S+)\n\s+密碼：(\S+)/g;
  let match;
  while ((match = re.exec(text))) shops.push({ username: match[1], password: match[2] });
  return { ownerUser, ownerPass, secret, shops };
}

async function call(port, method, pathname, body, cookie, extraHeaders) {
  const headers = { ...(extraHeaders || {}) };
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { status: response.status, data, cookie: (response.headers.get("set-cookie") || "").split(";")[0] };
}

test("owner board marks only red unfinished tasks, and a recorded alert clears the notice flag", async () => {
  const appJs = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(appJs, /task\.color === "red" && !taskNotified\(line, task\.name\)/);
  assert.doesNotMatch(appJs, /task\.color !== "green" && !taskNotified/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-notice-"));
  const token = "notice-test-token";
  const previous = process.env.NOTICE_SENT_TOKEN;
  process.env.NOTICE_SENT_TOKEN = token;
  const app = await start({ port: 0, dataDir: dir });
  try {
    const creds = readCredentials(dir);
    const ownerLogin = await call(app.port, "POST", "/api/login", {
      portal: "owner",
      username: creds.ownerUser,
      password: creds.ownerPass,
      pathSecret: creds.secret,
    });
    assert.equal(ownerLogin.status, 200);
    const ownerCookie = ownerLogin.cookie;

    let response = await call(app.port, "POST", "/api/clock", { date: "2026-12-27", time: "09:00" }, ownerCookie);
    assert.equal(response.status, 200);
    const morning = response.data.state.lines.find((row) => row.id === "d69");
    assert.equal(morning.schedule.kind, "open");
    assert.equal(morning.closingCheck.sent, false);
    assert.deepEqual(morning.taskNotices, {});

    const shopLogin = await call(app.port, "POST", "/api/login", {
      portal: "shop",
      username: creds.shops[0].username,
      password: creds.shops[0].password,
    });
    const shopDenied = await call(
      app.port,
      "POST",
      "/api/task-notice",
      { lineId: "d69", task: "打卡" },
      shopLogin.cookie
    );
    assert.equal(shopDenied.status, 403);

    const badHook = await call(app.port, "POST", "/api/notice-sent", { lineId: "d69", task: "打卡", token: "wrong" });
    assert.equal(badHook.status, 401);

    const recorded = await call(
      app.port,
      "POST",
      "/api/notice-sent",
      { lineId: "d69", task: "打卡" },
      "",
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(recorded.status, 200);

    response = await call(app.port, "GET", "/api/state", null, ownerCookie);
    const afterClock = response.data.lines.find((row) => row.id === "d69");
    assert.equal(afterClock.taskNotices["返工打卡"].sent, true);
    assert.equal(afterClock.closingCheck.sent, false);

    const closing = await call(
      app.port,
      "POST",
      "/api/task-notice",
      { lineId: "d69", task: "收工前菜鳥盤庫" },
      ownerCookie
    );
    assert.equal(closing.status, 200);
    const afterClosePhoto = closing.data.state.lines.find((row) => row.id === "d69");
    assert.equal(afterClosePhoto.taskNotices["收工前菜鳥盤庫"].sent, true);
    assert.equal(afterClosePhoto.closingCheck.sent, true);

    const nextDay = await call(app.port, "POST", "/api/clock", { date: "2026-12-28", time: "09:00" }, ownerCookie);
    const fresh = nextDay.data.state.lines.find((row) => row.id === "d69");
    assert.equal(fresh.taskNotices["返工打卡"], undefined);
    assert.equal(fresh.closingCheck.sent, false);
  } finally {
    if (previous == null) delete process.env.NOTICE_SENT_TOKEN;
    else process.env.NOTICE_SENT_TOKEN = previous;
    await new Promise((resolve) => app.server.close(resolve));
  }
});
