const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

let pool = null;
let poolUrl = "";

const COLLECTIONS = [
  { key: "records", table: "clock_records" },
  { key: "hoursPhotos", table: "clock_hours_photos" },
  { key: "exemptions", table: "clock_exemptions" },
  { key: "confirmations", table: "clock_confirmations" },
  { key: "roster", table: "clock_roster" },
  { key: "staffProfiles", table: "clock_profiles" },
  { key: "taskNotices", table: "clock_notices" },
];

function databaseUrl() {
  return (process.env.DATABASE_URL || "").trim();
}

function published() {
  return (process.env.CURSOR_APP_ID || "").trim() !== "";
}

function enabled() {
  return databaseUrl() !== "";
}

function assertReady() {
  if (published() && databaseUrl() === "") {
    throw new Error("DATABASE_URL is not set: declare the database in cursor-app.json and publish again");
  }
}

async function getPool() {
  assertReady();
  if (!enabled()) return null;
  const url = databaseUrl();
  if (!pool || poolUrl !== url) {
    const pg = require("pg");
    pool = new pg.Pool({ connectionString: url, max: 5 });
    poolUrl = url;
  }
  return pool;
}

async function query(text, params = []) {
  const db = await getPool();
  if (!db) return [];
  const result = await db.query(text, params);
  return result.rows;
}

async function withClient(fn) {
  const db = await getPool();
  if (!db) return null;
  const client = await db.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function ensureSchema() {
  if (!enabled()) return;
  await withClient(async (client) => {
    await client.query("select pg_advisory_lock(7272742)");
    try {
      await ensureSchemaUnlocked(client);
    } finally {
      await client.query("select pg_advisory_unlock(7272742)");
    }
  });
}

async function ensureSchemaUnlocked(client) {
  const query = (text, params = []) => client.query(text, params);
  await query(`
    create table if not exists clock_store (
      id integer primary key,
      payload jsonb not null,
      updated_at timestamptz not null default now()
    )
  `);
  await query(`
    create table if not exists clock_photos (
      name text primary key,
      mime text not null,
      bytes bytea not null,
      updated_at timestamptz not null default now()
    )
  `);
  await query(`
    create table if not exists clock_sessions (
      token text primary key,
      payload jsonb not null,
      expires_at bigint not null
    )
  `);
  await query(`
    create table if not exists clock_meta (
      id integer primary key,
      revision integer not null,
      payload jsonb not null,
      updated_at timestamptz not null default now()
    )
  `);
  for (const item of COLLECTIONS) {
    await query(`
      create table if not exists ${item.table} (
        id text primary key,
        ord bigserial,
        payload jsonb not null,
        updated_at timestamptz not null default now()
      )
    `);
  }
  await query(`
    create table if not exists clock_backups (
      id text primary key,
      kind text not null,
      record_id text,
      day date,
      payload jsonb not null,
      created_at timestamptz not null default now()
    )
  `);
  await query(`create index if not exists clock_backups_kind_created_idx on clock_backups (kind, created_at)`);
  await query(`create index if not exists clock_backups_day_idx on clock_backups (day)`);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function same(a, b) {
  return stable(a) === stable(b);
}

function metaFrom(data) {
  return {
    demoDate: data.demoDate,
    clock: data.clock,
    seededDates: data.seededDates || [],
  };
}

function emptyAssembled() {
  return {
    revision: 1,
    demoDate: null,
    clock: { mode: "real", iso: new Date().toISOString() },
    staffProfiles: [],
    roster: [],
    records: [],
    exemptions: [],
    confirmations: [],
    seededDates: [],
    hoursPhotos: [],
    taskNotices: [],
  };
}

async function loadLegacyStore(client) {
  const rows = (await client.query("select payload from clock_store where id = 1")).rows;
  return rows[0] ? rows[0].payload : null;
}

async function insertBackup(client, kind, payload, extra = {}) {
  await client.query(
    `insert into clock_backups (id, kind, record_id, day, payload, created_at)
     values ($1, $2, $3, $4, $5::jsonb, now())`,
    [randomUUID(), kind, extra.recordId || null, extra.day || null, JSON.stringify(payload)]
  );
}

async function replaceCollection(client, table, rows) {
  await client.query(`delete from ${table}`);
  for (const row of rows || []) {
    if (!row || !row.id) continue;
    await client.query(
      `insert into ${table} (id, payload, updated_at) values ($1, $2::jsonb, now())`,
      [row.id, JSON.stringify(row)]
    );
  }
}

async function writeAssembled(client, data) {
  const revision = Number(data.revision || 1);
  await client.query(
    `insert into clock_meta (id, revision, payload, updated_at)
     values (1, $1, $2::jsonb, now())
     on conflict (id) do update set revision = excluded.revision, payload = excluded.payload, updated_at = now()`,
    [revision, JSON.stringify(metaFrom(data))]
  );
  for (const item of COLLECTIONS) {
    await replaceCollection(client, item.table, data[item.key] || []);
  }
}

async function migrateLegacyIfNeeded(client) {
  const meta = (await client.query("select revision from clock_meta where id = 1")).rows[0];
  if (meta) return { migrated: false };
  const legacy = await loadLegacyStore(client);
  if (!legacy) return { migrated: false };
  await insertBackup(client, "premigrate", {
    source: "clock_store",
    savedAt: new Date().toISOString(),
    payload: legacy,
  });
  const assembled = {
    ...emptyAssembled(),
    ...legacy,
    records: legacy.records || [],
    hoursPhotos: legacy.hoursPhotos || [],
    exemptions: legacy.exemptions || [],
    confirmations: legacy.confirmations || [],
    roster: legacy.roster || [],
    staffProfiles: legacy.staffProfiles || [],
    taskNotices: legacy.taskNotices || [],
    seededDates: legacy.seededDates || [],
    revision: Number(legacy.revision || 1),
  };
  await writeAssembled(client, assembled);
  return { migrated: true, revision: assembled.revision, records: assembled.records.length };
}

async function loadCollection(client, table) {
  const rows = (await client.query(`select payload from ${table} order by ord asc, id asc`)).rows;
  return rows.map((row) => row.payload);
}

async function mergeMissingFromLegacy(client) {
  const meta = (await client.query("select revision, payload from clock_meta where id = 1")).rows[0];
  if (!meta) return;
  const legacy = await loadLegacyStore(client);
  if (!legacy) return;
  for (const item of COLLECTIONS) {
    for (const row of legacy[item.key] || []) {
      if (!row || !row.id) continue;
      await client.query(
        `insert into ${item.table} (id, payload, updated_at)
         values ($1, $2::jsonb, now())
         on conflict (id) do nothing`,
        [row.id, JSON.stringify(row)]
      );
    }
  }
  const liveMeta = meta.payload || {};
  const mergedDates = Array.from(new Set([...(liveMeta.seededDates || []), ...(legacy.seededDates || [])]));
  const legacyRev = Number(legacy.revision || 0);
  const nextRev = Math.max(Number(meta.revision || 0), legacyRev);
  if (mergedDates.length !== (liveMeta.seededDates || []).length || nextRev !== Number(meta.revision || 0)) {
    await client.query(
      `update clock_meta
       set revision = $1,
           payload = $2::jsonb,
           updated_at = now()
       where id = 1`,
      [
        nextRev,
        JSON.stringify({
          demoDate: liveMeta.demoDate || legacy.demoDate,
          clock: liveMeta.clock || legacy.clock,
          seededDates: mergedDates,
        }),
      ]
    );
  }
}

async function loadAssembledFrom(client) {
  await migrateLegacyIfNeeded(client);
  await mergeMissingFromLegacy(client);
  const meta = (await client.query("select revision, payload from clock_meta where id = 1")).rows[0];
  if (!meta) return null;
  const data = emptyAssembled();
  data.revision = Number(meta.revision || 1);
  data.demoDate = meta.payload.demoDate;
  data.clock = meta.payload.clock || data.clock;
  data.seededDates = meta.payload.seededDates || [];
  for (const item of COLLECTIONS) {
    data[item.key] = await loadCollection(client, item.table);
  }
  return data;
}

async function loadStore() {
  if (!enabled()) return null;
  await ensureSchema();
  return withClient((client) => loadAssembledFrom(client));
}

async function saveStoreSnapshot(client, data) {
  const revision = Number(data.revision || 0);
  await client.query(
    `insert into clock_store (id, payload, updated_at)
     values (1, $1::jsonb, now())
     on conflict (id) do update
       set payload = excluded.payload, updated_at = now()
       where coalesce((clock_store.payload->>'revision')::int, 0) <= $2`,
    [JSON.stringify(data), revision]
  );
}

async function saveStore(payload) {
  if (!enabled()) return;
  await ensureSchema();
  await withClient(async (client) => {
    await client.query("begin");
    try {
      await migrateLegacyIfNeeded(client);
      const current = (await client.query("select revision from clock_meta where id = 1")).rows[0];
      const nextRev = Number(payload.revision || 0);
      if (current && Number(current.revision) > nextRev) {
        const error = new Error("舊版本唔可以覆蓋新版本");
        error.status = 409;
        throw error;
      }
      await writeAssembled(client, payload);
      await saveStoreSnapshot(client, payload);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

function idsOf(rows) {
  return new Set((rows || []).map((row) => row && row.id).filter(Boolean));
}

function byId(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (row && row.id) map.set(row.id, row);
  }
  return map;
}

async function upsertRow(client, table, row) {
  await client.query(
    `insert into ${table} (id, payload, updated_at)
     values ($1, $2::jsonb, now())
     on conflict (id) do update set payload = excluded.payload, updated_at = now()`,
    [row.id, JSON.stringify(row)]
  );
}

async function commitDiff(before, after) {
  if (!enabled()) return { inserted: [], updated: [] };
  await ensureSchema();
  return withClient(async (client) => {
    await client.query("begin");
    try {
      await migrateLegacyIfNeeded(client);
      const inserted = [];
      const updated = [];
      for (const item of COLLECTIONS) {
        const prev = byId(before[item.key]);
        const next = byId(after[item.key]);
        for (const [id, row] of next.entries()) {
          if (!prev.has(id)) {
            await client.query(
              `insert into ${item.table} (id, payload, updated_at) values ($1, $2::jsonb, now())`,
              [id, JSON.stringify(row)]
            );
            inserted.push({ collection: item.key, id, row });
          } else if (!same(prev.get(id), row)) {
            await upsertRow(client, item.table, row);
            updated.push({ collection: item.key, id, row });
          }
        }
        for (const id of prev.keys()) {
          if (!next.has(id)) {
            await client.query(`delete from ${item.table} where id = $1`, [id]);
            updated.push({ collection: item.key, id, removed: true });
          }
        }
      }

      const current = (await client.query("select revision, payload from clock_meta where id = 1 for update")).rows[0];
      const beforeMeta = metaFrom(before);
      const afterMeta = metaFrom(after);
      let metaToWrite = afterMeta;
      if (current) {
        const liveMeta = current.payload || {};
        const intendedMetaChange = !same(beforeMeta, afterMeta);
        if (intendedMetaChange && !same(liveMeta, beforeMeta) && !same(liveMeta, afterMeta)) {
          const error = new Error("資料剛被其他人更新，請再試一次");
          error.status = 409;
          throw error;
        }
        if (!intendedMetaChange) {
          metaToWrite = {
            demoDate: liveMeta.demoDate,
            clock: liveMeta.clock,
            seededDates: Array.from(new Set([...(liveMeta.seededDates || []), ...(afterMeta.seededDates || [])])),
          };
        }
      }

      const bumped = (await client.query(
        `update clock_meta
         set revision = revision + 1,
             payload = $1::jsonb,
             updated_at = now()
         where id = 1
         returning revision`,
        [JSON.stringify(metaToWrite)]
      )).rows[0];
      if (!bumped) {
        await client.query(
          `insert into clock_meta (id, revision, payload, updated_at)
           values (1, $1, $2::jsonb, now())`,
          [Number(after.revision || 1), JSON.stringify(metaFrom(after))]
        );
      } else {
        after.revision = Number(bumped.revision);
      }

      const assembled = await loadAssembledFrom(client);
      await saveStoreSnapshot(client, assembled);
      await client.query("commit");
      return { inserted, updated, assembled };
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function replaceAll(data) {
  if (!enabled()) return data;
  await ensureSchema();
  return withClient(async (client) => {
    await client.query("begin");
    try {
      await migrateLegacyIfNeeded(client);
      const current = (await client.query("select revision from clock_meta where id = 1 for update")).rows[0];
      if (current && Number(data.revision || 0) < Number(current.revision || 0) && Number(data.revision || 0) !== 1) {
        const error = new Error("舊版本唔可以覆蓋新版本");
        error.status = 409;
        throw error;
      }
      await writeAssembled(client, data);
      await saveStoreSnapshot(client, data);
      await client.query("commit");
      return data;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function confirmPresent(expected) {
  if (!enabled()) return true;
  const assembled = await loadStore();
  if (!assembled) return false;
  for (const item of expected.inserted || []) {
    const rows = assembled[item.collection] || [];
    const found = rows.find((row) => row.id === item.id);
    if (!found) return false;
    if (item.row && item.row.voided && !found.voided) return false;
  }
  for (const item of expected.updated || []) {
    const rows = assembled[item.collection] || [];
    if (item.removed) {
      if (rows.some((row) => row.id === item.id)) return false;
      continue;
    }
    const found = rows.find((row) => row.id === item.id);
    if (!found) return false;
    if (item.row && item.row.voided && !found.voided) return false;
  }
  return true;
}

async function savePhoto(name, bytes, mime) {
  if (!enabled()) return;
  await ensureSchema();
  await query(
    `insert into clock_photos (name, mime, bytes, updated_at)
     values ($1, $2, $3, now())
     on conflict (name) do update set mime = excluded.mime, bytes = excluded.bytes, updated_at = now()`,
    [name, mime, bytes]
  );
}

async function loadPhoto(name) {
  if (!enabled() || !name) return null;
  await ensureSchema();
  const rows = await query("select name, mime, bytes from clock_photos where name = $1", [name]);
  return rows[0] || null;
}

async function loadPhotos() {
  if (!enabled()) return [];
  await ensureSchema();
  return query("select name, mime, bytes from clock_photos");
}

async function saveSession(token, payload, expiresAt) {
  if (!enabled()) return;
  await ensureSchema();
  await query(
    `insert into clock_sessions (token, payload, expires_at)
     values ($1, $2::jsonb, $3)
     on conflict (token) do update set payload = excluded.payload, expires_at = excluded.expires_at`,
    [token, JSON.stringify(payload), expiresAt]
  );
}

async function loadSession(token) {
  if (!enabled() || !token) return null;
  await ensureSchema();
  const rows = await query("select payload, expires_at from clock_sessions where token = $1", [token]);
  return rows[0] || null;
}

async function deleteSession(token) {
  if (!enabled() || !token) return;
  await ensureSchema();
  await query("delete from clock_sessions where token = $1", [token]);
}

function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return null;
}

function hkDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

async function pruneBackups(client) {
  await client.query(`delete from clock_backups where kind = 'record' and created_at < now() - interval '30 days'`);
  await client.query(`delete from clock_backups where kind = 'daily' and created_at < now() - interval '90 days'`);
}

async function backupAfterWrite(info) {
  if (!enabled()) return;
  await ensureSchema();
  await withClient(async (client) => {
    const assembled = info.assembled || (await loadAssembledFrom(client));
    for (const item of info.inserted || []) {
      await insertBackup(
        client,
        "record",
        {
          savedAt: new Date().toISOString(),
          collection: item.collection,
          record: item.row,
          revision: assembled ? assembled.revision : null,
        },
        { recordId: item.id }
      );
    }
    for (const item of info.updated || []) {
      await insertBackup(
        client,
        "record",
        {
          savedAt: new Date().toISOString(),
          collection: item.collection,
          record: item.row || { id: item.id, removed: true },
          revision: assembled ? assembled.revision : null,
        },
        { recordId: item.id }
      );
    }
    const day = hkDay();
    const existing = (
      await client.query("select id from clock_backups where kind = 'daily' and day = $1::date limit 1", [day])
    ).rows[0];
    if (!existing && assembled) {
      await insertBackup(
        client,
        "daily",
        {
          savedAt: new Date().toISOString(),
          day,
          payload: assembled,
        },
        { day }
      );
    }
    await pruneBackups(client);
  });
}

function scheduleBackup(info) {
  if (!enabled()) return;
  setImmediate(() => {
    backupAfterWrite(info).catch((error) => {
      console.error("backup failed", error && error.message ? error.message : error);
    });
  });
}

async function restorePhotos(photoDir) {
  fs.mkdirSync(photoDir, { recursive: true });
  const photos = await loadPhotos();
  for (const photo of photos) {
    fs.writeFileSync(path.join(photoDir, photo.name), photo.bytes);
  }
}

async function restoreOrSeed(dataDir) {
  assertReady();
  if (!enabled()) return { restored: false };
  const storeFile = path.join(dataDir, "store.json");
  const photoDir = path.join(dataDir, "photos");
  fs.mkdirSync(photoDir, { recursive: true });
  await ensureSchema();

  const saved = await loadStore();
  if (saved) {
    await restorePhotos(photoDir);
    return { restored: true, revision: saved.revision };
  }

  if (published()) {
    throw new Error("shared database has no clock data; refusing to seed over the live store");
  }

  if (fs.existsSync(storeFile)) {
    const payload = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    await saveStore(payload);
  }
  if (fs.existsSync(photoDir)) {
    for (const name of fs.readdirSync(photoDir)) {
      const file = path.join(photoDir, name);
      if (!fs.statSync(file).isFile()) continue;
      const mime = mimeFor(name);
      if (!mime) continue;
      await savePhoto(name, fs.readFileSync(file), mime);
    }
  }
  return { restored: false };
}

module.exports = {
  enabled,
  published,
  assertReady,
  ensureSchema,
  loadStore,
  saveStore,
  commitDiff,
  replaceAll,
  confirmPresent,
  savePhoto,
  loadPhoto,
  loadPhotos,
  saveSession,
  loadSession,
  deleteSession,
  restoreOrSeed,
  mimeFor,
  scheduleBackup,
  backupAfterWrite,
  clone,
};
