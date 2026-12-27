const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start } = require("../src/server");

const DATABASE_URL = process.env.CLOCK_TEST_DATABASE_URL || "postgres://clock:clock@127.0.0.1:5432/clockdb";

function readCredentials(dir) {
  const text = fs.readFileSync(path.join(dir, "login-credentials.txt"), "utf8");
  return {
    ownerUser: /老闆帳號：(\S+)/.exec(text)[1],
    ownerPass: /老闆密碼：(\S+)/.exec(text)[1],
    secret: /路徑：\/manage\/(\S+)/.exec(text)[1],
  };
}

async function login(port, dir) {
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
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

async function request(port, method, pathname, body, cookie) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

async function withDatabase(fn) {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = DATABASE_URL;
  const pg = require("pg");
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query("drop table if exists clock_backups, clock_notices, clock_profiles, clock_roster, clock_confirmations, clock_exemptions, clock_hours_photos, clock_records, clock_meta, clock_store, clock_photos, clock_sessions cascade");
    await fn(client);
  } finally {
    await client.end();
    if (previous == null) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}

test("concurrent shops keep both records in the shared database", async (t) => {
  try {
    await withDatabase(async (client) => {
      const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "pick-db-a-"));
      const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "pick-db-b-"));
      const first = await start({ port: 0, dataDir: dirA });
      const cookieA = await login(first.port, dirA);
      await request(first.port, "POST", "/api/clock", { preset: "real" }, cookieA);
      await new Promise((resolve) => first.server.close(resolve));

      const appA = await start({ port: 0, dataDir: dirA });
      const appB = await start({ port: 0, dataDir: dirB });
      try {
        const cookie1 = await login(appA.port, dirA);
        const cookie2 = await login(appB.port, dirB);
        const [punchA, punchB] = await Promise.all([
          request(appA.port, "POST", "/api/clock-in", { lineId: "r86", staffName: "併發甲" }, cookie1),
          request(appB.port, "POST", "/api/clock-in", { lineId: "d78", staffName: "併發乙" }, cookie2),
        ]);
        assert.equal(punchA.status, 200);
        assert.equal(punchB.status, 200);
        const rows = (
          await client.query("select payload->>'staffName' as name from clock_records where payload->>'staffName' in ('併發甲','併發乙') order by 1")
        ).rows.map((row) => row.name);
        assert.deepEqual(rows, ["併發乙", "併發甲"].sort());
        const stateA = await request(appA.port, "GET", "/api/state", null, cookie1);
        const names = [];
        for (const line of stateA.data.lines || []) {
          for (const row of line.history || []) names.push(row.staffName);
        }
        assert.equal(names.includes("併發甲"), true);
        assert.equal(names.includes("併發乙"), true);
        assert.equal(stateA.data.persistence, "shared-database");
      } finally {
        await new Promise((resolve) => appA.server.close(resolve));
        await new Promise((resolve) => appB.server.close(resolve));
      }
    });
  } catch (error) {
    if (String(error.message || error).includes("ECONNREFUSED") || String(error.message || error).includes("connect")) {
      t.skip("local postgres is not available");
      return;
    }
    throw error;
  }
});

test("legacy whole-document store migrates without dropping records", async (t) => {
  try {
    await withDatabase(async (client) => {
      await client.query(`
        create table if not exists clock_store (
          id integer primary key,
          payload jsonb not null,
          updated_at timestamptz not null default now()
        )
      `);
      const payload = {
        revision: 95,
        demoDate: "2026-12-11",
        clock: { mode: "real", iso: "2026-12-27T10:40:00.000Z" },
        staffProfiles: [],
        roster: [],
        records: [
          {
            id: "keep-cheongning-pdd",
            demo: false,
            lineId: "cheongning",
            staffName: "Tasco",
            type: "delivery",
            photoKind: "pdd",
            at: "2026-12-27T10:39:32.783Z",
            photo: null,
            note: "",
            voided: false,
          },
        ],
        exemptions: [],
        confirmations: [],
        seededDates: ["2026-12-27"],
        hoursPhotos: [],
        taskNotices: [],
      };
      await client.query("insert into clock_store (id, payload) values (1, $1::jsonb)", [JSON.stringify(payload)]);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pick-migrate-"));
      const app = await start({ port: 0, dataDir: dir });
      try {
        const cookie = await login(app.port, dir);
        const state = await request(app.port, "GET", "/api/state", null, cookie);
        assert.equal(state.status, 200);
        const line = state.data.lines.find((row) => row.id === "cheongning");
        assert.equal(line.history.some((row) => row.photoKind === "pdd" && row.staffName === "Tasco"), true);
        const kept = await client.query("select id from clock_records where id = 'keep-cheongning-pdd'");
        assert.equal(kept.rows.length, 1);
        const backup = await client.query("select kind from clock_backups where kind = 'premigrate'");
        assert.equal(backup.rows.length >= 1, true);
      } finally {
        await new Promise((resolve) => app.server.close(resolve));
      }
    });
  } catch (error) {
    if (String(error.message || error).includes("ECONNREFUSED") || String(error.message || error).includes("connect")) {
      t.skip("local postgres is not available");
      return;
    }
    throw error;
  }
});

test("stale whole-document save cannot overwrite a newer revision", async (t) => {
  try {
    await withDatabase(async () => {
      const persist = require("../src/persist");
      await persist.ensureSchema();
      await persist.saveStore({
        revision: 10,
        demoDate: "2026-12-11",
        clock: { mode: "real", iso: new Date().toISOString() },
        staffProfiles: [],
        roster: [],
        records: [{ id: "newer", lineId: "r86", staffName: "新", type: "in", at: new Date().toISOString(), voided: false }],
        exemptions: [],
        confirmations: [],
        seededDates: [],
        hoursPhotos: [],
        taskNotices: [],
      });
      await assert.rejects(
        () =>
          persist.saveStore({
            revision: 9,
            demoDate: "2026-12-11",
            clock: { mode: "real", iso: new Date().toISOString() },
            staffProfiles: [],
            roster: [],
            records: [],
            exemptions: [],
            confirmations: [],
            seededDates: [],
            hoursPhotos: [],
            taskNotices: [],
          }),
        /舊版本唔可以覆蓋新版本/
      );
      const loaded = await persist.loadStore();
      assert.equal(loaded.records.some((row) => row.id === "newer"), true);
    });
  } catch (error) {
    if (String(error.message || error).includes("ECONNREFUSED") || String(error.message || error).includes("connect")) {
      t.skip("local postgres is not available");
      return;
    }
    throw error;
  }
});
