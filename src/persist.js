const fs = require("fs");
const path = require("path");

const databaseUrl = (process.env.DATABASE_URL || "").trim();
const published = (process.env.CURSOR_APP_ID || "").trim() !== "";

let pool = null;

function enabled() {
  return databaseUrl !== "";
}

function assertReady() {
  if (published && databaseUrl === "") {
    throw new Error("DATABASE_URL is not set: declare the database in cursor-app.json and publish again");
  }
}

async function getPool() {
  assertReady();
  if (!enabled()) return null;
  if (!pool) {
    const pg = require("pg");
    pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  }
  return pool;
}

async function query(text, params = []) {
  const db = await getPool();
  if (!db) return [];
  const result = await db.query(text, params);
  return result.rows;
}

async function ensureSchema() {
  if (!enabled()) return;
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
}

async function loadStore() {
  if (!enabled()) return null;
  await ensureSchema();
  const rows = await query("select payload from clock_store where id = 1");
  return rows[0] ? rows[0].payload : null;
}

async function saveStore(payload) {
  if (!enabled()) return;
  await ensureSchema();
  await query(
    `insert into clock_store (id, payload, updated_at)
     values (1, $1::jsonb, now())
     on conflict (id) do update set payload = excluded.payload, updated_at = now()`,
    [JSON.stringify(payload)]
  );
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

async function loadPhotos() {
  if (!enabled()) return [];
  await ensureSchema();
  return query("select name, mime, bytes from clock_photos");
}

function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return null;
}

async function restoreOrSeed(dataDir) {
  assertReady();
  if (!enabled()) return { restored: false };
  const storeFile = path.join(dataDir, "store.json");
  const photoDir = path.join(dataDir, "photos");
  fs.mkdirSync(photoDir, { recursive: true });

  const saved = await loadStore();
  if (saved) {
    fs.writeFileSync(storeFile, JSON.stringify(saved, null, 2));
    const photos = await loadPhotos();
    for (const photo of photos) {
      fs.writeFileSync(path.join(photoDir, photo.name), photo.bytes);
    }
    return { restored: true };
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
  assertReady,
  ensureSchema,
  loadStore,
  saveStore,
  savePhoto,
  loadPhotos,
  restoreOrSeed,
  mimeFor,
};
