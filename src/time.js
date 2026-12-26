/** Hong Kong civil time. No daylight saving; +08:00 is always correct. */

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_ZH = ["日", "一", "二", "三", "四", "五", "六"];

function zonedParts(input) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error("時間無效");
  }
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  const bag = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  let hour = bag.hour;
  if (hour === "24") hour = "00";
  const time = `${hour}:${bag.minute}`;
  const dateStr = `${bag.year}-${bag.month}-${bag.day}`;
  return {
    epoch: date.getTime(),
    date: dateStr,
    time,
    minutes: minutesOf(time),
    second: Number(bag.second),
    weekday: WEEKDAY_INDEX[bag.weekday],
    weekdayZh: WEEKDAY_ZH[WEEKDAY_INDEX[bag.weekday]],
  };
}

function minutesOf(hhmm) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim());
  if (!match) throw new Error(`時間格式唔啱：${hhmm}`);
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) throw new Error(`時間格式唔啱：${hhmm}`);
  return h * 60 + m;
}

function hhmm(minutes) {
  const m = ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** ISO instant for a Hong Kong civil minute. Seconds are zero. */
function hkInstant(dateStr, hhmmStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error("日期無效");
  const time = hhmm(minutesOf(hhmmStr));
  const date = new Date(`${dateStr}T${time}:00+08:00`);
  if (Number.isNaN(date.getTime())) throw new Error("日期無效");
  return date;
}

function minuteStart(input) {
  const z = zonedParts(input);
  return hkInstant(z.date, z.time);
}

function addMinutes(input, minutes) {
  const base = minuteStart(input);
  return new Date(base.getTime() + minutes * 60 * 1000);
}

function sameHkDate(input, dateStr) {
  return zonedParts(input).date === dateStr;
}

module.exports = {
  WEEKDAY_ZH,
  zonedParts,
  minutesOf,
  hhmm,
  hkInstant,
  minuteStart,
  addMinutes,
  sameHkDate,
};
