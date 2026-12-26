const { LINES, lineTitle } = require("./lines");
const { resolveSchedule, formatSpan } = require("./schedule");
const { zonedParts, minuteStart, hhmm, minutesOf } = require("./time");

const WARNING_STEPS = [
  { id: "opening", offset: 0, label: "開舖預警" },
  { id: "first", offset: 5, label: "第一警示" },
  { id: "second", offset: 15, label: "第二警示" },
];

function evaluate(store, nowInput, lines = LINES) {
  const nowDate = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const now = zonedParts(nowDate);
  const nowMinute = minuteStart(nowDate).getTime();
  const activeNotes = [];
  const settledNotes = [];

  const daily = [];
  const paused = [];
  const unknown = [];

  for (const line of lines) {
    const schedule = resolveSchedule(line, now.date);
    if (line.group === "paused") {
      if (line.trialOpen) {
        const view = evaluateActiveLine(line, schedule, store, now, nowMinute, [], []);
        view.trialOpen = true;
        paused.push(view);
      } else {
        paused.push(presentLine(line, schedule));
      }
      continue;
    }
    if (line.group === "unknown") {
      unknown.push({
        ...presentLine(line, schedule),
        rollup: { chips: ["時間未知"], summary: "時間未知，監察關閉，唔發遲到警示" },
        people: [],
        history: historyFor(store, line.id, now.date, nowMinute),
      });
      continue;
    }

    const view = evaluateActiveLine(line, schedule, store, now, nowMinute, activeNotes, settledNotes);
    daily.push(view);
  }

  daily.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const levelRank = { second: 0, first: 1, opening: 2 };
  activeNotes.sort((a, b) => (levelRank[a.level] ?? 9) - (levelRank[b.level] ?? 9));

  return {
    now: {
      epoch: now.epoch,
      date: now.date,
      time: now.time,
      weekdayZh: now.weekdayZh,
      label: `${now.date.slice(5, 7).replace(/^0/, "")}月${now.date.slice(8).replace(/^0/, "")}日 星期${now.weekdayZh} ${now.time}`,
    },
    lines: daily,
    paused,
    unknown,
    notifications: {
      active: activeNotes,
      settled: settledNotes,
    },
  };
}

function presentLine(line, schedule) {
  return {
    id: line.id,
    code: line.code,
    name: line.name,
    title: lineTitle(line),
    alias: line.alias || null,
    place: line.place,
    group: line.group,
    trialOpen: !!line.trialOpen,
    pauseNote: line.pauseNote || null,
    unknownNote: line.unknownNote || null,
    payrollNote: line.payrollNote || null,
    holidayNote: line.holidayNote || null,
    hours: {
      weekday: line.weekday ? formatSpan(line.weekday) : null,
      sunday: line.sunday ? formatSpan(line.sunday) : null,
      holiday: line.holidayNote || null,
    },
    schedule: {
      kind: schedule.kind,
      dayKind: schedule.dayKind,
      open: schedule.open,
      close: schedule.close,
      lunch: schedule.lunch,
      detail: schedule.detail,
      holidayName: schedule.holidayName,
      warns: schedule.warns,
    },
  };
}

function evaluateActiveLine(line, schedule, store, now, nowMinute, activeNotes, settledNotes) {
  const base = presentLine(line, schedule);
  const history = historyFor(store, line.id, now.date, nowMinute);
  const roster = (store.roster || []).filter((row) => row.lineId === line.id && row.date === now.date);

  if (schedule.kind !== "open") {
    const chip = schedule.kind === "unknown" ? "時間未知" : "休息";
    const seen = history.filter((row) => row.type === "in" && !row.voided).length;
    return {
      ...base,
      order: lineOrder(line.id),
      rank: schedule.kind === "unknown" ? 40 : 50,
      people: [],
      history,
      stock: stockFor(history),
      lastConfirmed: lastConfirmed(history, store, line.id, now.date, nowMinute),
      rollup: {
        chips: [chip],
        summary: seen ? `${schedule.detail}。有打卡紀錄，唔計遲到、唔發警示` : schedule.detail,
        activeAlert: false,
      },
    };
  }

  const expected = roster.map((row) => ({
    name: row.name,
    start: row.start || null,
    end: row.end || null,
    demo: !!row.demo,
    expected: true,
  }));

  const arrivedNames = unique(
    history.filter((row) => row.type === "in" && !row.voided).map((row) => row.staffName)
  );

  let assignees;
  if (expected.length === 0) {
    if (arrivedNames.length === 0) {
      assignees = [{ name: null, start: null, end: null, expected: true, synthetic: true, demo: false }];
    } else {
      const earliest = earliestIn(history, null);
      assignees = [
        {
          name: earliest.staffName,
          start: null,
          end: null,
          expected: true,
          synthetic: true,
          demo: !!earliest.demo,
          lineLevel: true,
        },
      ];
    }
  } else {
    assignees = expected;
  }

  const people = assignees.map((assignee) =>
    evaluatePerson({
      line,
      schedule,
      assignee,
      store,
      history,
      now,
      nowMinute,
      activeNotes,
      settledNotes,
    })
  );

  if (expected.length > 0) {
    for (const name of arrivedNames) {
      if (!expected.some((row) => row.name === name)) {
        people.push(
          evaluatePerson({
            line,
            schedule,
            assignee: { name, start: null, end: null, expected: false, extra: true },
            store,
            history,
            now,
            nowMinute,
            activeNotes,
            settledNotes,
          })
        );
      }
    }
  }

  const rollup = rollupOf(people, schedule, now);
  return {
    ...base,
    order: lineOrder(line.id),
    rank: rankOf(people),
    people,
    history,
    stock: stockFor(history),
    lastConfirmed: lastConfirmed(history, store, line.id, now.date, nowMinute),
    rollup,
  };
}

function evaluatePerson({ line, schedule, assignee, store, history, now, nowMinute, activeNotes, settledNotes }) {
  const profile = (store.staffProfiles || []).find(
    (row) => row.lineId === line.id && assignee.name && row.name === assignee.name
  );
  const startStr = assignee.start || (profile && profile.start) || schedule.open;
  const endStr = assignee.end || (profile && profile.end) || null;
  const startMin = minutesOf(startStr);
  const startAt = minuteStart(new Date(`${now.date}T${hhmm(startMin)}:00+08:00`)).getTime();
  const closeAt = minuteStart(new Date(`${now.date}T${schedule.close}:00+08:00`)).getTime();

  const exempt = findMark(store.exemptions, line.id, now.date, assignee, nowMinute);
  const confirmed = findMark(store.confirmations, line.id, now.date, assignee, nowMinute);
  const ins = matchingIns(history, assignee);
  const firstIn = ins[0] || null;
  const countedIn = latestIn(ins);
  const seenAt = firstIn ? minuteStart(firstIn.at).getTime() : null;
  const countedAt = countedIn ? minuteStart(countedIn.at).getTime() : null;

  const warnings = WARNING_STEPS.map((step) => {
    const threshold = startAt + step.offset * 60 * 1000;
    const due = nowMinute >= threshold;
    const seenByThen = seenAt != null && seenAt <= threshold;
    const exemptByThen = exempt && minuteStart(exempt.at).getTime() <= threshold;
    const fired = due && !seenByThen && !exemptByThen;
    return {
      ...step,
      time: zonedParts(threshold).time,
      fired,
      due,
    };
  });

  let lateMin = 0;
  let earlyMin = 0;
  if (countedAt != null) {
    const delta = Math.round((countedAt - startAt) / 60000);
    if (delta > 0) lateMin = delta;
    else earlyMin = -delta;
  }

  const unseen = !firstIn;
  const notDue = unseen && nowMinute < startAt;
  let chip = "已打卡";
  if (exempt && (unseen || lateMin > 0)) chip = "已豁免";
  else if (unseen && notDue) chip = "未到期";
  else if (unseen) chip = "系統未見";
  else if (lateMin > 0) chip = "遲到已見";

  const activeAlert = unseen && !exempt && warnings.some((step) => step.fired);
  const highest = [...warnings].reverse().find((step) => step.fired) || null;
  const clockOut = describeClockOut({ history, assignee, firstIn, schedule, nowMinute, closeAt });

  const person = {
    name: assignee.name,
    displayName: assignee.name || "未指定當值",
    expected: assignee.expected !== false,
    extra: !!assignee.extra,
    synthetic: !!assignee.synthetic,
    lineLevel: !!assignee.lineLevel,
    demo: countedIn ? !!countedIn.demo : !!assignee.demo,
    start: startStr,
    end: endStr,
    followsOpening: startStr === schedule.open && !(assignee.start || (profile && profile.start)),
    personalStart: !!(assignee.start || (profile && profile.start)),
    profileNote: profile && profile.note ? profile.note : null,
    chip,
    exempted: !!exempt,
    exemptNote: exempt ? exempt.note || "" : "",
    confirmed: !!confirmed,
    lateMin,
    earlyMin,
    activeAlert,
    alertLevel: highest ? highest.id : null,
    warnings,
    clockIn: countedIn
      ? {
          id: countedIn.id,
          at: countedIn.at,
          time: zonedParts(countedIn.at).time,
          photo: countedIn.photo || null,
          note: countedIn.note || "",
          demo: !!countedIn.demo,
          correctsId: countedIn.correctsId || null,
        }
      : null,
    clockOut,
    dueSoon: chip === "未到期" && startAt - nowMinute <= 30 * 60 * 1000 && startAt >= nowMinute,
  };

  if (assignee.expected !== false && (activeAlert || lateMin > 0)) {
    const note = buildNote(line, person);
    if (activeAlert) activeNotes.push(note);
    else settledNotes.push(note);
  }

  return person;
}

function buildNote(line, person) {
  const who = person.name ? `當值 ${person.displayName}` : "未指定當值同事";
  const fired = person.warnings.filter((step) => step.fired);
  const pending = person.warnings.filter((step) => !step.fired);
  let headline;
  if (person.activeAlert) {
    const top = fired[fired.length - 1];
    headline =
      top.id === "opening"
        ? `${lineTitle(line)} 已到上班時間，系統未見返工`
        : `${lineTitle(line)} ${top.label}，仍然未見返工`;
  } else if (person.exempted) {
    headline = `${lineTitle(line)} 遲到 ${person.lateMin} 分鐘，老闆已豁免，警示已停`;
  } else {
    headline = `${lineTitle(line)} 遲到 ${person.lateMin} 分鐘，已見返工，唔再追加警示`;
  }
  return {
    lineId: line.id,
    lineTitle: lineTitle(line),
    staffName: person.name,
    who,
    headline,
    active: person.activeAlert,
    level: person.alertLevel,
    lateMin: person.lateMin,
    start: person.start,
    chip: person.chip,
    exempted: person.exempted,
    fired: fired.map((step) => ({ id: step.id, label: step.label, time: step.time })),
    pending: pending.map((step) => ({ id: step.id, label: step.label, time: step.time })),
    clockInTime: person.clockIn ? person.clockIn.time : null,
  };
}

function describeClockOut({ history, assignee, firstIn, schedule, nowMinute, closeAt }) {
  if (!firstIn) {
    return { kind: "none", chip: null, label: "未上班", overdue: false, late: false };
  }
  const afterIn = (row) => minuteStart(row.at).getTime() >= minuteStart(firstIn.at).getTime();
  const outs = history.filter(
    (row) => row.type === "out" && !row.voided && matchesAssignee(row, assignee) && afterIn(row)
  );
  const hands = history.filter(
    (row) => row.type === "handover" && !row.voided && matchesAssignee(row, assignee) && afterIn(row)
  );
  const official = outs[0] || null;
  const handover = hands[0] || null;
  const pastClose = nowMinute >= closeAt;

  if (official) {
    const delta = Math.round((minuteStart(official.at).getTime() - closeAt) / 60000);
    if (delta > 0) {
      return {
        kind: "official",
        chip: "正式落班",
        label: `正式落班 ${zonedParts(official.at).time} · 收工後 ${delta} 分鐘（唔當遲到）`,
        at: official.at,
        time: zonedParts(official.at).time,
        late: false,
        afterCloseMin: delta,
        earlyMin: 0,
        overdue: false,
        note: official.note || "",
        demo: !!official.demo,
        id: official.id,
      };
    }
    return {
      kind: "official",
      chip: "正式落班",
      label:
        delta < 0
          ? `正式落班 ${zonedParts(official.at).time} · 早收 ${-delta} 分鐘`
          : `正式落班 ${zonedParts(official.at).time} · 準時收舖`,
      at: official.at,
      time: zonedParts(official.at).time,
      late: false,
      afterCloseMin: 0,
      earlyMin: delta < 0 ? -delta : 0,
      overdue: false,
      note: official.note || "",
      demo: !!official.demo,
      id: official.id,
    };
  }

  if (handover) {
    return {
      kind: "handover",
      chip: "提早交接",
      label: `提早交接 ${zonedParts(handover.at).time} · 未正式落班${pastClose ? " · 已過收舖，系統未見正式落班" : ""}`,
      at: handover.at,
      time: zonedParts(handover.at).time,
      late: false,
      overdue: pastClose,
      note: handover.note || "",
      demo: !!handover.demo,
      id: handover.id,
    };
  }

  if (pastClose) {
    return {
      kind: "none",
      chip: "系統未見",
      label: `未落班 · 已過收舖 ${schedule.close}，系統未見正式落班`,
      late: false,
      overdue: true,
    };
  }
  return {
    kind: "none",
    chip: "未到期",
    label: `未落班 · 未到收舖 ${schedule.close}`,
    late: false,
    overdue: false,
  };
}

function matchingIns(history, assignee) {
  return history
    .filter((row) => row.type === "in" && !row.voided && matchesAssignee(row, assignee))
    .sort((a, b) => minuteStart(a.at).getTime() - minuteStart(b.at).getTime());
}

function matchesAssignee(row, assignee) {
  if (assignee.lineLevel || (assignee.synthetic && !assignee.name)) return true;
  if (!assignee.name) return true;
  return row.staffName === assignee.name;
}

function latestIn(ins) {
  if (!ins.length) return null;
  return ins.reduce((best, row) => {
    const bestOrder = Number.isFinite(best.order) ? best.order : -1;
    const rowOrder = Number.isFinite(row.order) ? row.order : -1;
    if (rowOrder !== bestOrder) return rowOrder > bestOrder ? row : best;
    return minuteStart(row.at).getTime() >= minuteStart(best.at).getTime() ? row : best;
  });
}

function earliestIn(history, name) {
  return history
    .filter((row) => row.type === "in" && !row.voided && (name == null || row.staffName === name))
    .sort((a, b) => minuteStart(a.at).getTime() - minuteStart(b.at).getTime())[0];
}

function findMark(list, lineId, date, assignee, nowMinute) {
  const rows = (list || []).filter((row) => {
    if (row.lineId !== lineId || row.date !== date) return false;
    if (minuteStart(row.at).getTime() > nowMinute) return false;
    if (!row.staffName) return true;
    if (!assignee.name) return false;
    return row.staffName === assignee.name;
  });
  return rows.sort((a, b) => minuteStart(b.at).getTime() - minuteStart(a.at).getTime())[0] || null;
}

function historyFor(store, lineId, date, nowMinute) {
  const rows = (store.records || [])
    .map((row, order) => ({ ...row, order }))
    .filter((row) => row.lineId === lineId && zonedParts(row.at).date === date)
    .filter((row) => minuteStart(row.at).getTime() <= nowMinute)
    .map((row) => ({
      ...row,
      time: zonedParts(row.at).time,
    }))
    .sort((a, b) => minuteStart(a.at).getTime() - minuteStart(b.at).getTime());
  const latestByName = new Map();
  for (const row of rows) {
    if (row.type !== "in" || row.voided) continue;
    const prev = latestByName.get(row.staffName);
    if (!prev || row.order > prev.order) latestByName.set(row.staffName, row);
  }
  return rows.map((row) => {
    if (row.type !== "in" || row.voided) return row;
    const latest = latestByName.get(row.staffName);
    return { ...row, countsForLate: !latest || latest.id === row.id };
  });
}

function stockFor(history) {
  return history.filter((row) => row.type === "stock" && !row.voided);
}

function rollupOf(people, schedule, now) {
  const chips = [];
  const push = (chip) => {
    if (chip && !chips.includes(chip)) chips.push(chip);
  };
  for (const person of people) {
    push(person.chip);
    if (person.activeAlert) push("已預警");
    if (person.confirmed) push("老闆已確認");
    if (person.clockOut && person.clockOut.overdue) push("未落班");
    if (person.clockOut && person.clockOut.kind === "handover") push("提早交接");
    if (person.clockOut && person.clockOut.kind === "official") push("正式落班");
  }
  if (!chips.length) push("未到期");
  const summary = people
    .map((person) => {
      const who = person.displayName;
      if (person.chip === "系統未見") return `${who} 系統未見`;
      if (person.chip === "未到期") return `${who} 未到期（${person.start}）`;
      if (person.chip === "遲到已見") return `${who} 遲到 ${person.lateMin} 分鐘`;
      if (person.chip === "已豁免") {
        return person.lateMin ? `${who} 已豁免，遲到 ${person.lateMin} 分鐘仍保留` : `${who} 已豁免`;
      }
      if (person.earlyMin) return `${who} 早 ${person.earlyMin} 分鐘`;
      return `${who} 已打卡`;
    })
    .join("、");
  return { chips, summary, activeAlert: people.some((person) => person.activeAlert), close: schedule.close, time: now.time };
}

function rankOf(people) {
  if (people.some((person) => person.activeAlert && person.alertLevel === "second")) return 0;
  if (people.some((person) => person.activeAlert && person.alertLevel === "first")) return 1;
  if (people.some((person) => person.activeAlert && person.alertLevel === "opening")) return 2;
  if (people.some((person) => person.chip === "遲到已見")) return 3;
  if (people.some((person) => person.chip === "已豁免")) return 4;
  if (people.some((person) => person.clockOut && person.clockOut.overdue)) return 5;
  if (people.some((person) => person.clockOut && person.clockOut.kind === "handover")) return 6;
  if (people.some((person) => person.dueSoon)) return 7;
  if (people.some((person) => person.clockIn)) return 8;
  return 9;
}

function lineOrder(id) {
  const index = LINES.findIndex((line) => line.id === id);
  return index === -1 ? 999 : index;
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function lastConfirmed(history, store, lineId, date, nowMinute) {
  const times = history.map((row) => row.at);
  for (const row of [...(store.exemptions || []), ...(store.confirmations || [])]) {
    if (row.lineId !== lineId || row.date !== date) continue;
    if (minuteStart(row.at).getTime() > nowMinute) continue;
    times.push(row.at);
  }
  if (!times.length) return null;
  times.sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  const at = times[times.length - 1];
  return { at, time: zonedParts(at).time };
}

module.exports = { evaluate, WARNING_STEPS };
