const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start, handleWeb } = require("../src/server");

test("published function serves the clock-in login page at /", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-root-"));
  const app = await start({ port: 0, dataDir: dir, authRequired: true });
  try {
    const page = await fetch(`http://127.0.0.1:${app.port}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /自提點打卡/);
    const health = await fetch(`http://127.0.0.1:${app.port}/api/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.federalShop.group, "active");
    assert.equal(body.federalShop.name, "長沙灣聯邦廣場自提點");
    assert.equal(body.federalShop.code, "");
    assert.deepEqual(body.pausedIds, ["fulai"]);
    assert.deepEqual(body.unknownIds, []);
    assert.deepEqual(body.removedIdsPresent, []);
    assert.equal(body.r74Shop.code, "R74");
    assert.equal(body.r82Shop.code, "R82");
    assert.equal(body.r82Shop.name, "葵芳美芳自提點");
    assert.equal(body.r82Shop.group, "active");
    assert.equal(body.pakTinShop.username, "shop-paktin");
    const web = await handleWeb(new Request("https://example.test/"));
    assert.equal(web.status, 200);
    assert.match(await web.text(), /自提點打卡/);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
