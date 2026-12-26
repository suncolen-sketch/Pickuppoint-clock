const { readdir, readFile } = require("fs/promises");
const path = require("path");

async function main() {
  const url = (process.env.DATABASE_URL || "").trim();
  const dir = path.join(__dirname, "..", "migrations");
  const files = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".sql")).sort();
  if (!url || files.length === 0) {
    console.log("migrate: nothing to do");
    return;
  }
  const pg = require("pg");
  const client = new pg.Client({
    connectionString: (process.env.DATABASE_URL_UNPOOLED || "").trim() || url,
  });
  await client.connect();
  try {
    await client.query("set lock_timeout = '60s'");
    await client.query("select pg_advisory_lock(7272741)");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())"
    );
    const done = new Set((await client.query("select name from schema_migrations")).rows.map((row) => row.name));
    for (const file of files.filter((name) => !done.has(name))) {
      await client.query("begin");
      try {
        await client.query(await readFile(path.join(dir, file), "utf8"));
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
        console.log(`migrate: applied ${file}`);
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
