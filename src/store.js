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

  function read() {
    if (!fs.existsSync(file)) return fresh();
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return normalize(parsed);
  }

  function write(data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  async function writeAndPersist(data) {
    write(data);
    await persist.saveStore(data);
  }

  function update(mutator) {
    const run = chain.then(async () => {
      const data = read();
      const result = await mutator(data);
      if (data._noWrite) {
        delete data._noWrite;
        return data;
      }
      data.revision = (data.revision || 0) + 1;
      await writeAndPersist(data);
      return result === undefined ? data : result;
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
    await writeAndPersist(next);
    return next;
  }

  async function savePhotoFile(name, buf) {
    fs.writeFileSync(path.join(photoDir, name), buf);
    await persist.savePhoto(name, buf, persist.mimeFor(name));
  }

  if (!fs.existsSync(file)) write(fresh());
  if (persist.enabled()) {
    await persist.saveStore(read());
    for (const name of fs.readdirSync(photoDir)) {
      const photoFile = path.join(photoDir, name);
      if (!fs.statSync(photoFile).isFile()) continue;
      const mime = persist.mimeFor(name);
      if (!mime) continue;
      await persist.savePhoto(name, fs.readFileSync(photoFile), mime);
    }
  }

  return { file, photoDir, read, update, reset, ensureStory, savePhotoFile };
}

module.exports = { createStore };
