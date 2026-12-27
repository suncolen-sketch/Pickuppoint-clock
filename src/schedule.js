const { isPublicHoliday, holidayName } = require("./holidays");
const { zonedParts, minutesOf } = require("./time");

function asOpen(spec) {
  if (!spec || spec.closed) {
    return { kind: "closed", open: null, close: null, lunch: null };
  }
  return {
    kind: "open",
    open: spec.open,
    close: spec.close,
    lunch: spec.lunch || null,
    openMin: minutesOf(spec.open),
    closeMin: minutesOf(spec.close),
  };
}

/**
 * Day rule: public holiday (non-Sunday gazette dates) wins,
 * then Sunday, otherwise Monday–Saturday including Saturday.
 */
function resolveSchedule(line, dateStr) {
  if (line.group === "unknown") {
    return base(line, dateStr, {
      kind: "unknown",
      open: null,
      close: null,
      lunch: null,
      dayKind: "unknown",
      detail: line.unknownNote || "時間未知",
    });
  }

  if (line.openFrom && dateStr < line.openFrom) {
    return base(line, dateStr, {
      kind: "closed",
      open: null,
      close: null,
      lunch: null,
      dayKind: "before-open",
      detail: `${line.openFrom} 先開張，今日未開始營業。星期一至六 ${line.weekday.open}–${line.weekday.close}，星期日休息，公眾假期休息`,
    });
  }

  const weekday = zonedParts(hkNoon(dateStr)).weekday;
  // Sun 2026-12-26: treat R73 石蔭 as a normal Saturday today, not holiday rest.
  if (line.id === "r73" && dateStr === "2026-12-26") {
    const resolved = asOpen(line.weekday);
    const range = `${resolved.open}–${resolved.close}`;
    return base(line, dateStr, {
      ...resolved,
      dayKind: "saturday",
      detail: `今日當正常營業，跟星期六 ${range}`,
    });
  }
  const holiday = isPublicHoliday(dateStr);
  let dayKind = "weekday";
  let resolved;

  if (holiday) {
    dayKind = "holiday";
    const rule = line.holiday || { type: "unknown" };
    if (rule.type === "unknown") {
      resolved = { kind: "unknown", open: null, close: null, lunch: null };
    } else if (rule.type === "closed") {
      resolved = { kind: "closed", open: null, close: null, lunch: null };
    } else if (rule.type === "sunday") {
      resolved = asOpen(line.sunday);
    } else if (rule.type === "custom") {
      resolved = asOpen(rule);
    } else {
      resolved = asOpen(line.weekday);
    }
  } else if (weekday === 0) {
    dayKind = "sunday";
    resolved = asOpen(line.sunday);
  } else {
    dayKind = weekday === 6 ? "saturday" : "weekday";
    resolved = asOpen(line.weekday);
  }

  const detail = describe(line, dayKind, resolved, dateStr);
  return base(line, dateStr, { ...resolved, dayKind, detail });
}

function base(line, dateStr, schedule) {
  return {
    ...schedule,
    date: dateStr,
    holidayName: holidayName(dateStr),
    monitors: line.group === "active" && schedule.kind === "open",
    warns: line.group === "active" && schedule.kind === "open",
  };
}

function describe(line, dayKind, resolved, dateStr) {
  const name = holidayName(dateStr);
  if (resolved.kind === "unknown") {
    if (dayKind === "holiday") return `公眾假期（${name}）時間未知，唔發遲到警示`;
    return "時間未知，唔發遲到警示";
  }
  if (resolved.kind === "closed") {
    if (dayKind === "holiday") return `公眾假期（${name}）休息，唔使打卡`;
    if (dayKind === "sunday") return "星期日休息，唔使打卡";
    return "今日休息，唔使打卡";
  }
  const range = `${resolved.open}–${resolved.close}`;
  const lunch = resolved.lunch ? `，午休 ${resolved.lunch[0]}–${resolved.lunch[1]}` : "";
  if (dayKind === "holiday") {
    return `公眾假期（${name}）${range}${lunch}。${line.holidayNote || ""}`;
  }
  if (dayKind === "sunday") return `星期日 ${range}${lunch}`;
  if (dayKind === "saturday") return `星期六跟星期一至六 ${range}${lunch}`;
  return `星期一至六 ${range}${lunch}`;
}

function hkNoon(dateStr) {
  return new Date(`${dateStr}T12:00:00+08:00`);
}

function formatSpan(spec) {
  if (!spec || spec.closed) return "休息";
  const lunch = spec.lunch ? `，午休 ${spec.lunch[0]}–${spec.lunch[1]}` : "";
  return `${spec.open}–${spec.close}${lunch}`;
}

module.exports = { resolveSchedule, formatSpan };
