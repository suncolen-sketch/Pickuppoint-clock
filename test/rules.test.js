const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluate } = require("../src/evaluate");
const { buildStory, amyProfile } = require("../src/seed");
const { resolveSchedule } = require("../src/schedule");
const { getLine } = require("../src/lines");

function storyStore(date) {
  const story = buildStory(date);
  return {
    roster: story.roster,
    records: story.records,
    exemptions: story.exemptions,
    confirmations: story.confirmations,
    staffProfiles: [amyProfile()],
  };
}

function emptyStore() {
  return { roster: [], records: [], exemptions: [], confirmations: [], staffProfiles: [amyProfile()] };
}

function at(date, time) {
  return new Date(`${date}T${time}:00+08:00`);
}

function lineOf(view, id) {
  return view.lines.find((row) => row.id === id);
}

function personOf(view, id, name) {
  const line = lineOf(view, id);
  assert.ok(line, id);
  const person = line.people.find((row) => row.name === name);
  assert.ok(person, `${id} ${name}`);
  return person;
}

test("weekday demo at 13:50 records lateness and only warns lines still unseen", () => {
  const view = evaluate(storyStore("2026-12-11"), at("2026-12-11", "13:50"));
  const text = JSON.stringify(view);
  assert.equal(text.includes("缺卡"), false);
  assert.equal(text.includes("缺席"), false);

  const d41 = personOf(view, "d41", "示範·志偉");
  assert.equal(d41.chip, "系統未見");
  assert.equal(d41.activeAlert, true);
  assert.equal(d41.alertLevel, "second");
  assert.deepEqual(
    d41.warnings.map((step) => step.fired),
    [true, true, true]
  );
  assert.ok(lineOf(view, "d41").rollup.chips.includes("已預警"));
  assert.ok(view.notifications.active.some((note) => note.lineId === "d41" && note.staffName === "示範·志偉"));

  const amy = personOf(view, "w32-pickup", "Amy");
  assert.equal(amy.start, "12:00");
  assert.equal(amy.lateMin, 2);
  assert.equal(amy.chip, "遲到已見");
  assert.equal(amy.activeAlert, false);
  assert.equal(amy.warnings.find((step) => step.id === "opening").fired, true);
  assert.equal(amy.warnings.find((step) => step.id === "first").fired, false);
  assert.equal(amy.warnings.find((step) => step.id === "second").fired, false);

  const candy = personOf(view, "t80", "示範·Candy");
  assert.equal(candy.lateMin, 7);
  assert.equal(candy.warnings.find((step) => step.id === "first").fired, true);
  assert.equal(candy.warnings.find((step) => step.id === "second").fired, false);
  assert.equal(candy.activeAlert, false);

  const lateSeen = personOf(view, "w32-store", "示範·家輝");
  assert.equal(lateSeen.lateMin, 18);
  assert.equal(lateSeen.activeAlert, false);
  assert.equal(lateSeen.warnings.every((step) => step.fired), true);

  const exempted = personOf(view, "q66", "示範·筠");
  assert.equal(exempted.chip, "已豁免");
  assert.equal(exempted.lateMin, 22);
  assert.equal(exempted.activeAlert, false);

  const early = personOf(view, "r86", "示範·阿明");
  assert.equal(early.chip, "已打卡");
  assert.equal(early.earlyMin, 8);
  assert.equal(early.confirmed, true);
  assert.equal(early.warnings.some((step) => step.fired), false);

  const handover = personOf(view, "d69", "示範·TOM");
  assert.equal(handover.clockOut.kind, "handover");
  assert.equal(handover.clockOut.chip, "提早交接");
  assert.match(handover.clockOut.label, /未正式落班/);

  const corrected = lineOf(view, "t87");
  assert.ok(corrected.history.some((row) => row.voided && row.staffName === "示範·錯名"));
  const fixed = personOf(view, "t87", "示範·阿俊");
  assert.equal(fixed.lateMin, 9);
  assert.ok(fixed.clockIn.correctsId);

  assert.equal(personOf(view, "q44", "示範·Eva").chip, "未到期");
  assert.equal(personOf(view, "q57", "示範·moan").chip, "未到期");
  assert.equal(personOf(view, "q57", "示範·moan").start, "15:00");
  assert.equal(lineOf(view, "q44").schedule.open, "14:00");
  assert.notEqual(lineOf(view, "w32-store").id, lineOf(view, "w32-pickup").id);
});

test("+5 and +15 follow opening, and a personal start is not the payroll opening", () => {
  const store = storyStore("2026-12-11");
  const at1400 = evaluate(store, at("2026-12-11", "14:00"));
  const eva1400 = personOf(at1400, "q44", "示範·Eva");
  assert.equal(eva1400.chip, "系統未見");
  assert.equal(eva1400.alertLevel, "opening");
  assert.equal(eva1400.warnings.find((step) => step.id === "first").fired, false);
  assert.equal(personOf(at1400, "q57", "示範·moan").chip, "未到期");

  const at1405 = evaluate(store, at("2026-12-11", "14:05"));
  const eva1405 = personOf(at1405, "q44", "示範·Eva");
  assert.equal(eva1405.alertLevel, "first");
  assert.equal(eva1405.warnings.find((step) => step.id === "second").fired, false);
  assert.equal(personOf(at1405, "q57", "示範·moan").chip, "未到期");
  assert.equal(personOf(at1405, "q57", "示範·moan").activeAlert, false);

  const at1415 = evaluate(store, at("2026-12-11", "14:15"));
  assert.equal(personOf(at1415, "q44", "示範·Eva").alertLevel, "second");
  assert.equal(personOf(at1415, "q57", "示範·moan").start, "15:00");
  assert.equal(personOf(at1415, "q57", "示範·moan").activeAlert, false);

  const at1505 = evaluate(store, at("2026-12-11", "15:05"));
  const moan = personOf(at1505, "q57", "示範·moan");
  assert.equal(moan.alertLevel, "first");
  assert.equal(moan.start, "15:00");
  assert.notEqual(lineOf(at1505, "q57").schedule.open, moan.start);

  const at1130 = evaluate(store, at("2026-12-11", "11:30"));
  assert.equal(personOf(at1130, "q44", "示範·Eva").chip, "未到期");
  assert.equal(viewHasActive(at1130, "q44"), false);
});

test("clock-in stops later warnings but keeps late minutes; clock-out after close is not late", () => {
  const store = emptyStore();
  store.roster.push({ date: "2026-12-11", lineId: "q44", name: "Eva", start: null, end: null });
  store.records.push(
    {
      id: "in",
      lineId: "q44",
      staffName: "Eva",
      type: "in",
      at: at("2026-12-11", "14:08").toISOString(),
      voided: false,
      photo: "/photos/eva.jpg",
    },
    {
      id: "out",
      lineId: "q44",
      staffName: "Eva",
      type: "out",
      at: at("2026-12-11", "20:40").toISOString(),
      voided: false,
    }
  );
  const view = evaluate(store, at("2026-12-11", "20:45"));
  const eva = personOf(view, "q44", "Eva");
  assert.equal(eva.lateMin, 8);
  assert.equal(eva.chip, "遲到已見");
  assert.equal(eva.activeAlert, false);
  assert.equal(eva.warnings.find((step) => step.id === "first").fired, true);
  assert.equal(eva.warnings.find((step) => step.id === "second").fired, false);
  assert.equal(eva.clockOut.kind, "official");
  assert.equal(eva.clockOut.late, false);
  assert.equal(eva.clockOut.afterCloseMin, 40);
  assert.match(eva.clockOut.label, /唔當遲到/);
  assert.equal(view.notifications.active.some((note) => note.lineId === "q44"), false);
});

test("a voided clock-in is not treated as seen, and another line does not clear this one", () => {
  const store = emptyStore();
  store.roster.push(
    { date: "2026-12-11", lineId: "w32-store", name: "家輝", start: null, end: null },
    { date: "2026-12-11", lineId: "w32-pickup", name: "Amy", start: null, end: null }
  );
  store.records.push({
    id: "bad",
    lineId: "w32-pickup",
    staffName: "Amy",
    type: "in",
    at: at("2026-12-11", "12:01").toISOString(),
    voided: true,
    voidReason: "影錯",
  });
  store.records.push({
    id: "store-in",
    lineId: "w32-store",
    staffName: "家輝",
    type: "in",
    at: at("2026-12-11", "11:02").toISOString(),
    voided: false,
    photo: "/x",
  });
  const view = evaluate(store, at("2026-12-11", "12:20"));
  const amy = personOf(view, "w32-pickup", "Amy");
  assert.equal(amy.chip, "系統未見");
  assert.equal(amy.alertLevel, "second");
  assert.equal(personOf(view, "w32-store", "家輝").chip, "遲到已見");
  assert.ok(lineOf(view, "w32-pickup").history.some((row) => row.voided));
});

test("owner exemption before the next threshold stops further warnings", () => {
  const store = emptyStore();
  store.roster.push({ date: "2026-12-11", lineId: "q44", name: "Eva", start: null, end: null });
  store.exemptions.push({
    id: "ex",
    date: "2026-12-11",
    lineId: "q44",
    staffName: "Eva",
    at: at("2026-12-11", "14:02").toISOString(),
    note: "口頭",
  });
  const view = evaluate(store, at("2026-12-11", "14:20"));
  const eva = personOf(view, "q44", "Eva");
  assert.equal(eva.chip, "已豁免");
  assert.equal(eva.activeAlert, false);
  assert.equal(eva.warnings.find((step) => step.id === "opening").fired, true);
  assert.equal(eva.warnings.find((step) => step.id === "first").fired, false);
  assert.equal(eva.warnings.find((step) => step.id === "second").fired, false);
});

test("Sunday, Saturday and public holidays use Alice's table, not payroll hours", () => {
  const sunday = evaluate(storyStore("2026-12-13"), at("2026-12-13", "14:55"));
  assert.equal(lineOf(sunday, "cheongning").schedule.open, "15:00");
  assert.equal(personOf(sunday, "cheongning", "示範·翔").chip, "未到期");
  assert.equal(lineOf(sunday, "r73").schedule.kind, "closed");
  assert.equal(lineOf(sunday, "r73").rollup.chips.includes("休息"), true);
  assert.equal(viewHasActive(sunday, "r73"), false);
  assert.equal(viewHasActive(sunday, "cheongning"), false);

  const open = evaluate(storyStore("2026-12-13"), at("2026-12-13", "15:00"));
  assert.equal(personOf(open, "cheongning", "示範·翔").alertLevel, "opening");
  const first = evaluate(storyStore("2026-12-13"), at("2026-12-13", "15:05"));
  assert.equal(personOf(first, "cheongning", "示範·翔").alertLevel, "first");
  const second = evaluate(storyStore("2026-12-13"), at("2026-12-13", "15:15"));
  assert.equal(personOf(second, "cheongning", "示範·翔").alertLevel, "second");
  assert.equal(lineOf(second, "r73").schedule.kind, "closed");
  assert.equal(viewHasActive(second, "r73"), false);

  const saturday = evaluate(emptyStore(), at("2026-12-12", "13:50"));
  assert.equal(lineOf(saturday, "r73").schedule.kind, "open");
  assert.equal(lineOf(saturday, "r73").schedule.open, "14:00");
  assert.equal(lineOf(saturday, "cheongning").schedule.open, "17:00");
  assert.equal(lineOf(saturday, "r73").schedule.dayKind, "saturday");

  const chingMingSunday = evaluate(emptyStore(), at("2026-04-05", "15:30"));
  assert.equal(lineOf(chingMingSunday, "w32-store").schedule.kind, "open");
  assert.equal(lineOf(chingMingSunday, "w32-store").schedule.open, "12:00");
  assert.equal(lineOf(chingMingSunday, "w32-store").schedule.dayKind, "sunday");
  assert.equal(lineOf(chingMingSunday, "cheongning").schedule.open, "15:00");
  assert.equal(viewHasActive(chingMingSunday, "w32-store"), true);

  const holiday = evaluate(emptyStore(), at("2026-04-06", "11:30"));
  assert.equal(lineOf(holiday, "w32-store").schedule.kind, "unknown");
  assert.equal(lineOf(holiday, "w32-pickup").schedule.kind, "unknown");
  assert.equal(viewHasActive(holiday, "w32-store"), false);
  assert.equal(viewHasActive(holiday, "w32-pickup"), false);
  assert.equal(lineOf(holiday, "cheongning").schedule.kind, "closed");
  assert.equal(lineOf(holiday, "d78").schedule.kind, "closed");
  assert.equal(lineOf(holiday, "r73").schedule.kind, "closed");
  assert.equal(lineOf(holiday, "q44").schedule.open, "14:00");
  assert.equal(lineOf(holiday, "q44").people[0].chip, "未到期");
  assert.equal(lineOf(holiday, "r74").schedule.open, "10:00");

  const holidayLate = evaluate(emptyStore(), at("2026-07-01", "18:00"));
  assert.equal(lineOf(holidayLate, "w32-store").schedule.kind, "unknown");
  assert.equal(viewHasActive(holidayLate, "w32-store"), false);
  assert.equal(lineOf(holidayLate, "d78").rollup.chips[0], "休息");
  assert.equal(lineOf(holidayLate, "r74").schedule.open, "10:00");
  assert.equal(lineOf(holidayLate, "q44").people[0].alertLevel, "second");

  const holidaySaturday = resolveSchedule(getLine("r73"), "2026-04-04");
  assert.equal(holidaySaturday.kind, "closed");
  assert.equal(holidaySaturday.dayKind, "holiday");
});

test("unknown hours and paused shops never enter the daily warning list", () => {
  const view = evaluate(emptyStore(), at("2026-12-11", "18:00"));
  assert.equal(view.unknown.some((row) => row.id === "r75"), false);
  assert.equal(view.lines.some((row) => row.id === "federal"), true);
  assert.equal(view.paused.some((row) => row.id === "federal"), false);
  assert.equal(view.notifications.active.some((note) => note.lineId === "meifang-unknown"), false);
  assert.equal(view.unknown.length, 0);
  assert.equal(view.paused.length, 1);
  assert.equal(view.lines.length, 18);
  assert.ok(view.lines.some((row) => row.id === "paktin" && row.code === "" && row.name === "白田街市自提點"));
  assert.ok(view.paused.some((row) => row.id === "fulai"));
  assert.equal(view.paused.some((row) => row.id === "pdd-leemuk"), false);
  assert.equal(view.unknown.some((row) => row.id === "pdd-cheongning"), false);
  assert.equal(view.unknown.some((row) => row.id === "meifang-unknown"), false);
  assert.equal(view.lines.some((row) => row.id === "meifang-unknown"), false);
  assert.ok(view.lines.some((row) => row.id === "r74" && row.code === "R74"));
  assert.ok(view.lines.some((row) => row.id === "cheongning"));
  assert.ok(view.lines.some((row) => row.id === "r82" && row.code === "R82" && row.name === "葵芳美芳自提點"));
});

test("長沙灣聯邦廣場自提點 is monitored with weekday 17:00–21:00 and Sunday/holiday rest", () => {
  const line = getLine("federal");
  assert.equal(line.code, "");
  assert.equal(line.group, "active");
  assert.equal(line.weekday.open, "17:00");
  assert.equal(line.weekday.close, "21:00");
  assert.equal(line.sunday.closed, true);
  assert.equal(line.holiday.type, "closed");
  assert.equal(line.pauseNote, undefined);
  assert.equal(line.trialOpen, undefined);

  const weekday = resolveSchedule(line, "2026-12-28");
  assert.equal(weekday.kind, "open");
  assert.equal(weekday.open, "17:00");
  assert.equal(weekday.close, "21:00");

  const sunday = resolveSchedule(line, "2026-12-27");
  assert.equal(sunday.kind, "closed");

  const holiday = resolveSchedule(line, "2026-12-25");
  assert.equal(holiday.kind, "closed");

  const view = evaluate(emptyStore(), at("2026-12-28", "17:20"));
  const federal = view.lines.find((row) => row.id === "federal");
  assert.ok(federal);
  assert.equal(federal.group, "active");
  assert.equal(federal.schedule.open, "17:00");
  assert.equal(view.notifications.active.some((note) => note.lineId === "federal"), true);
});

test("白田街市自提點 opens on 2026-12-28 with weekday hours and Sunday/holiday rest", () => {
  const line = getLine("paktin");
  assert.equal(line.code, "");
  assert.equal(line.group, "active");
  assert.equal(line.weekday.open, "14:00");
  assert.equal(line.weekday.close, "20:00");
  assert.equal(line.sunday.closed, true);
  assert.equal(line.holiday.type, "closed");

  const beforeOpen = resolveSchedule(line, "2026-12-27");
  assert.equal(beforeOpen.kind, "closed");
  assert.match(beforeOpen.detail, /14:00–20:00/);
  assert.match(beforeOpen.detail, /星期日休息/);
  assert.match(beforeOpen.detail, /公眾假期休息/);

  const monday = resolveSchedule(line, "2026-12-28");
  assert.equal(monday.kind, "open");
  assert.equal(monday.open, "14:00");
  assert.equal(monday.close, "20:00");
  assert.equal(monday.dayKind, "weekday");

  const saturday = resolveSchedule(line, "2027-01-02");
  assert.equal(saturday.kind, "open");
  assert.equal(saturday.open, "14:00");
  assert.equal(saturday.close, "20:00");

  const sunday = resolveSchedule(line, "2027-01-03");
  assert.equal(sunday.kind, "closed");

  const holiday = resolveSchedule(line, "2026-12-25");
  assert.equal(holiday.kind, "closed");
});

function viewHasActive(view, lineId) {
  return view.notifications.active.some((note) => note.lineId === lineId);
}
