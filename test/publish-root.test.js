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
    const web = await handleWeb(new Request("https://example.test/"));
    assert.equal(web.status, 200);
    assert.match(await web.text(), /自提點打卡/);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
