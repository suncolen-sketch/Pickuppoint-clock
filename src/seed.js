const { hkInstant } = require("./time");
const { isPublicHoliday } = require("./holidays");
const { zonedParts } = require("./time");
const { LINES } = require("./lines");
const { resolveSchedule } = require("./schedule");

function rid(prefix, date, key) {
  return `demo-${date}-${prefix}-${key}`;
}

function photo(line, name) {
  const params = new URLSearchParams({ line: line.code || line.name, name });
  return `/demo-photo.svg?${params.toString()}`;
}

function at(date, time) {
  return hkInstant(date, time).toISOString();
}

function clockIn({ date, line, name, time, note, correctsId }) {
  return {
    id: rid("in", date, `${line.id}-${name}-${time}`),
    demo: true,
    lineId: line.id,
    staffName: name,
    type: "in",
    at: at(date, time),
    photo: photo(line, name),
    note: note || "",
    voided: false,
    voidReason: null,
    voidedAt: null,
    correctsId: correctsId || null,
    items: null,
  };
}

/**
 * Full-day demonstration records. evaluate() ignores anything after the
 * simulated clock, so jumping forward reveals the next example.
 */
function buildStory(dateStr) {
  const weekday = zonedParts(hkInstant(dateStr, "12:00")).weekday;
  const holiday = isPublicHoliday(dateStr);
  if (weekday === 0 && !holiday) return sundayStory(dateStr);
  if (holiday) return holidayStory(dateStr);
  return weekdayStory(dateStr);
}

function weekdayStory(date) {
  const line = (id) => LINES.find((row) => row.id === id);
  const roster = [
    duty(date, "r86", "示範·阿明"),
    duty(date, "w32-store", "示範·家輝"),
    duty(date, "w32-pickup", "Amy"),
    duty(date, "d41", "示範·志偉"),
    duty(date, "d69", "示範·TOM"),
    duty(date, "q66", "示範·筠"),
    duty(date, "t80", "示範·Candy"),
    duty(date, "t87", "示範·阿俊"),
    duty(date, "q44", "示範·Eva"),
    duty(date, "q57", "示範·moan", "15:00", "20:00"),
    duty(date, "r73", "示範·聰"),
    duty(date, "cheongning", "示範·翔"),
  ];
  const wrong = {
    id: rid("in", date, "t87-wrong"),
    demo: true,
    lineId: "t87",
    staffName: "示範·錯名",
    type: "in",
    at: at(date, "12:04"),
    photo: photo(line("t87"), "錯名"),
    note: "打錯線上嘅名",
    voided: true,
    voidReason: "打錯名，已更正為示範·阿俊",
    voidedAt: at(date, "12:08"),
    correctsId: null,
    items: null,
  };
  const fixed = clockIn({
    date,
    line: line("t87"),
    name: "示範·阿俊",
    time: "12:09",
    note: "更正剛才作廢嗰筆",
    correctsId: wrong.id,
  });
  const records = [
    clockIn({ date, line: line("r86"), name: "示範·阿明", time: "09:52", note: "示範：早到" }),
    {
      id: rid("stock", date, "r86"),
      demo: true,
      lineId: "r86",
      staffName: "示範·阿明",
      type: "stock",
      at: at(date, "13:20"),
      photo: null,
      note: "示範盤庫",
      voided: false,
      items: [
        { name: "紙巾", qty: "12", unit: "包" },
        { name: "水", qty: "30", unit: "枝" },
      ],
    },
    clockIn({ date, line: line("w32-store"), name: "示範·家輝", time: "11:18" }),
    clockIn({ date, line: line("w32-pickup"), name: "Amy", time: "12:02", note: "個人上班 12:00，遲 2 分鐘，未到 +5" }),
    clockIn({ date, line: line("d69"), name: "示範·TOM", time: "12:00" }),
    {
      id: rid("hand", date, "d69"),
      demo: true,
      lineId: "d69",
      staffName: "示範·TOM",
      type: "handover",
      at: at(date, "13:10"),
      photo: null,
      note: "提早交接俾示範·阿強，唔算正式落班",
      voided: false,
      items: null,
    },
    clockIn({ date, line: line("q66"), name: "示範·筠", time: "12:22" }),
    clockIn({ date, line: line("t80"), name: "示範·Candy", time: "12:07", note: "遲 7 分鐘：第一警示响過，第二警示未响" }),
    wrong,
    fixed,
  ];
  const exemptions = [
    {
      id: rid("ex", date, "q66"),
      demo: true,
      date,
      lineId: "q66",
      staffName: "示範·筠",
      at: at(date, "12:30"),
      note: "老闆口頭豁免。遲到 22 分鐘照記，系統冇自動豁免。",
    },
  ];
  const confirmations = [
    {
      id: rid("ok", date, "r86"),
      demo: true,
      date,
      lineId: "r86",
      staffName: "示範·阿明",
      at: at(date, "13:30"),
      note: "",
    },
  ];
  return { roster, records, exemptions, confirmations };
}

function sundayStory(date) {
  const roster = [duty(date, "cheongning", "示範·翔")];
  const records = [];
  for (const line of LINES) {
    if (line.group !== "active" || line.id === "cheongning") continue;
    const schedule = resolveSchedule(line, date);
    if (schedule.kind !== "open") continue;
    records.push(
      clockIn({
        date,
        line,
        name: "示範·日更",
        time: schedule.open,
        note: "星期日示範：已按開門時間打卡，方便淨睇昌寧同 R73",
      })
    );
  }
  return { roster, records, exemptions: [], confirmations: [] };
}

function holidayStory(date) {
  const records = [];
  for (const line of LINES) {
    if (line.group !== "active") continue;
    const schedule = resolveSchedule(line, date);
    if (schedule.kind !== "open") continue;
    if (minutesOfSafe(schedule.open) >= 14 * 60) continue;
    records.push(
      clockIn({
        date,
        line,
        name: "示範·假期",
        time: schedule.open,
        note: "公眾假期示範",
      })
    );
  }
  return { roster: [], records, exemptions: [], confirmations: [] };
}

function duty(date, lineId, name, start = null, end = null) {
  return {
    id: rid("duty", date, `${lineId}-${name}`),
    demo: true,
    date,
    lineId,
    name,
    start,
    end,
  };
}

function minutesOfSafe(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function defaultDemoInstant(dateStr) {
  const weekday = zonedParts(hkInstant(dateStr, "12:00")).weekday;
  if (weekday === 0 && !isPublicHoliday(dateStr)) return hkInstant(dateStr, "14:55");
  return hkInstant(dateStr, "13:50");
}

function amyProfile() {
  return {
    id: "profile-w32-amy",
    demo: true,
    lineId: "w32-pickup",
    name: "Amy",
    start: "12:00",
    end: "16:30",
    note: "W32 自提 Amy 出糧例外：每日 12:00–16:30，計 4.5 個鐘；就算提早收工都照計 4.5 鐘。遲到警示用呢個上班時間 12:00，唔用全線出糧鐘數。收工遲過關門唔當遲到。",
  };
}

module.exports = { buildStory, defaultDemoInstant, amyProfile, photo };
