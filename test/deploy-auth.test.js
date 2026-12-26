const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start } = require("../src/server");

test("published host refuses to generate replacement logins", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-auth-required-"));
  const app = await start({ port: 0, dataDir: dir, authRequired: true });
  try {
    assert.equal(fs.existsSync(path.join(dir, "auth.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "login-credentials.txt")), false);
    const home = await fetch(`http://127.0.0.1:${app.port}/`);
    assert.equal(home.status, 200);
    const login = await fetch(`http://127.0.0.1:${app.port}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ portal: "shop", username: "shop-r73", password: "anything" }),
    });
    assert.equal(login.status, 401);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test("AUTH_JSON keeps provided hashes and does not write credential files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-auth-json-"));
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-auth-seed-"));
  const seeded = await start({ port: 0, dataDir: seedDir });
  await new Promise((resolve) => seeded.server.close(resolve));
  const authJson = fs.readFileSync(path.join(seedDir, "auth.json"), "utf8");
  const app = await start({ port: 0, dataDir: dir, authJson, authRequired: true });
  try {
    assert.equal(fs.existsSync(path.join(dir, "auth.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "login-credentials.txt")), false);
    const health = await fetch(`http://127.0.0.1:${app.port}/api/health`);
    assert.equal(health.status, 200);
    const home = await fetch(`http://127.0.0.1:${app.port}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /自提點打卡/);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
