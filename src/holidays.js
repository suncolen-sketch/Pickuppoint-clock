/**
 * Hong Kong general holidays for 2026, excluding Sundays.
 * Sundays follow each shop's Sunday hours. A Sunday is not treated as a
 * public holiday here, even though the gazette lists every Sunday.
 * Source: https://www.gov.hk/en/about/abouthk/holiday/2026.htm
 */
const HOLIDAYS_2026 = {
  "2026-01-01": "一月一日",
  "2026-02-17": "農曆年初一",
  "2026-02-18": "農曆年初二",
  "2026-02-19": "農曆年初三",
  "2026-04-03": "耶穌受難節",
  "2026-04-04": "受難節翌日",
  "2026-04-06": "清明節翌日",
  "2026-04-07": "復活節星期一翌日",
  "2026-05-01": "勞動節",
  "2026-05-25": "佛誕翌日",
  "2026-06-19": "端午節",
  "2026-07-01": "特區成立紀念日",
  "2026-09-26": "中秋節翌日",
  "2026-10-01": "國慶日",
  "2026-10-19": "重陽節翌日",
  "2026-12-25": "聖誕節",
  "2026-12-26": "聖誕節後第一個周日",
};

function holidayName(dateStr) {
  return HOLIDAYS_2026[dateStr] || null;
}

function isPublicHoliday(dateStr) {
  return Object.prototype.hasOwnProperty.call(HOLIDAYS_2026, dateStr);
}

function listHolidays() {
  return Object.entries(HOLIDAYS_2026).map(([date, name]) => ({ date, name }));
}

module.exports = { HOLIDAYS_2026, holidayName, isPublicHoliday, listHolidays };
