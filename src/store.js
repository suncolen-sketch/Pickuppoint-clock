const fs = require("fs");
const path = require("path");
const { zonedParts } = require("./time");
const { buildStory, defaultDemoInstant, amyProfile } = require("./seed");
const persist = require("./persist");

async function createStore(dataDir) {
  persist.assertReady();
  await persist.restoreOrSeed(dataDir);
  const file = path.join(dataDir, "store.json");
  const photoDir = path.join(dataDir, "photos");
  fs.mkdirSync(photoDir, { recursive: true });

  let chain = Promise.resolve();

  function readFileStore() {
    if (!fs.existsSync(file)) return fresh();
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return normalize(parsed);
  }

  function writeFileStore(data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  async function read() {
    if (persist.enabled()) {
      const saved = await persist.loadStore();
      if (!saved) {
        if (persist.published()) {
          const error = new Error("共用資料庫未有打卡資料");
          error.status = 500;
          throw error;
        }
        return fresh();
      }
      return normalize(saved);
    }
    return readFileStore();
  }

  async function writeAndPersist(before, data) {
    if (persist.enabled()) {
      const result = await persist.commitDiff(before, data);
      const assembled = result.assembled || (await persist.loadStore());
      const ok = await persist.confirmPresent(result);
      if (!ok) {
        const error = new Error("寫入之後讀唔返呢筆紀錄，未當作成功");
        error.status = 500;
        throw error;
      }
      persist.scheduleBackup({
        inserted: result.inserted,
        updated: result.updated,
        assembled,
      });
      return assembled;
    }
    writeFileStore(data);
    return data;
  }

  function update(mutator) {
    const run = chain.then(async () => {
      let lastError = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const before = persist.clone(await read());
        const data = persist.clone(before);
        const result = await mutator(data);
        if (data._noWrite) {
          delete data._noWrite;
          return data;
        }
        data.revision = (before.revision || 0) + 1;
        try {
          const saved = await writeAndPersist(before, data);
          if (result === undefined) return saved;
          return result;
        } catch (error) {
          lastError = error;
          if (!error || error.status !== 409 || attempt === 4) throw error;
        }
      }
      throw lastError;
    });
    chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function fresh() {
    const today = zonedParts(new Date()).date;
    const story = buildStory(today);
    const clock = defaultDemoInstant(today);
    return {
      revision: 1,
      demoDate: today,
      clock: { mode: "sim", iso: clock.toISOString() },
      staffProfiles: [amyProfile()],
      roster: story.roster,
      records: story.records,
      exemptions: story.exemptions,
      confirmations: story.confirmations,
      seededDates: [today],
      hoursPhotos: [],
      taskNotices: [],
    };
  }

  function normalize(data) {
    data.staffProfiles = data.staffProfiles || [];
    data.roster = data.roster || [];
    data.records = data.records || [];
    data.exemptions = data.exemptions || [];
    data.confirmations = data.confirmations || [];
    data.seededDates = data.seededDates || [];
    data.hoursPhotos = data.hoursPhotos || [];
    data.taskNotices = data.taskNotices || [];
    data.revision = data.revision || 1;
    if (!data.staffProfiles.some((row) => row.lineId === "w32-pickup" && row.name === "Amy")) {
      data.staffProfiles.push(amyProfile());
    }
    return data;
  }

  function ensureStory(data, dateStr) {
    // Real trial: do not add demonstration records for a new day.
    if (data.seededDates.includes(dateStr)) return false;
    data.seededDates.push(dateStr);
    return true;
  }

  async function reset() {
    const next = fresh();
    if (persist.enabled()) {
      await persist.replaceAll(next);
      const saved = await persist.loadStore();
      if (!saved || saved.revision !== next.revision) {
        const error = new Error("重置之後讀唔返資料，未當作成功");
        error.status = 500;
        throw error;
      }
      persist.scheduleBackup({
        inserted: (saved.records || []).map((row) => ({ collection: "records", id: row.id, row })),
        updated: [],
        assembled: saved,
      });
      return saved;
    }
    writeFileStore(next);
    return next;
  }

  async function savePhotoFile(name, buf) {
    const mime = persist.mimeFor(name);
    if (persist.enabled()) {
      await persist.savePhoto(name, buf, mime);
      const stored = await persist.loadPhoto(name);
      if (!stored || !stored.bytes || stored.bytes.length !== buf.length) {
        const error = new Error("相片寫入之後讀唔返，未當作成功");
        error.status = 500;
        throw error;
      }
    }
    fs.writeFileSync(path.join(photoDir, name), buf);
  }

  async function ensurePhotoLocal(name) {
    const dest = path.join(photoDir, name);
    if (fs.existsSync(dest) && fs.statSync(dest).isFile()) return dest;
    if (!persist.enabled()) return dest;
    const photo = await persist.loadPhoto(name);
    if (!photo) return dest;
    fs.writeFileSync(dest, photo.bytes);
    return dest;
  }

  async function hydratePhotos(data) {
    const names = new Set();
    for (const row of data.records || []) {
      if (row.photo && String(row.photo).startsWith("/photos/")) names.add(path.basename(row.photo));
    }
    for (const row of data.hoursPhotos || []) {
      if (row.photo && String(row.photo).startsWith("/photos/")) names.add(path.basename(row.photo));
    }
    for (const name of names) await ensurePhotoLocal(name);
  }

  if (!persist.enabled() && !fs.existsSync(file)) writeFileStore(fresh());
  if (persist.enabled()) {
    const saved = await persist.loadStore();
    if (!saved && !persist.published()) {
      const seed = fs.existsSync(file) ? readFileStore() : fresh();
      await persist.saveStore(seed);
    }
    await persist.restoreOrSeed(dataDir);
  }

  return { file, photoDir, read, update, reset, ensureStory, savePhotoFile, ensurePhotoLocal, hydratePhotos };
}

module.exports = { createStore };
