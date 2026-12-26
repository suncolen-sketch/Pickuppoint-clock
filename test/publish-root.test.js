const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const handler = require("../src/server");

function invoke(url, method = "GET") {
  const req = Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = {};
  const chunks = [];
  let status = 0;
  const res = {
    writeHead(code) {
      status = code;
    },
    write(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
  };
  return handler(req, res).then(() => ({
    status,
    body: Buffer.concat(chunks).toString("utf8"),
  }));
}

test("published function serves the clock-in login page at /", async () => {
  const previous = process.env.CURSOR_APP_ID;
  process.env.CURSOR_APP_ID = "app_test_root";
  try {
    const page = await invoke("/");
    assert.equal(page.status, 200);
    assert.match(page.body, /自提點打卡/);
    const web = await handler.handleWeb(new Request("https://example.test/"));
    assert.equal(web.status, 200);
    assert.match(await web.text(), /自提點打卡/);
  } finally {
    if (previous == null) delete process.env.CURSOR_APP_ID;
    else process.env.CURSOR_APP_ID = previous;
  }
});
