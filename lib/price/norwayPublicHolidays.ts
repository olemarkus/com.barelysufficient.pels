const DAY_MS = 24 * 60 * 60 * 1000;

const FIXED_HOLIDAYS = new Set(['01-01', '05-01', '05-17', '12-25', '12-26']);

// Gregorian Easter Sunday, using the Meeus/Jones/Butcher algorithm.
const easterSundayMs = (year: number): number => {
  const goldenYear = year % 19;
  const century = Math.floor(year / 100);
  const yearInCentury = year % 100;
  const lunarCorrection = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3);
  const epact = (19 * goldenYear + century - Math.floor(century / 4) - lunarCorrection + 15) % 30;
  const weekdayCorrection = (32 + 2 * (century % 4) + 2 * Math.floor(yearInCentury / 4)
    - epact - yearInCentury % 4) % 7;
  const marchOffset = epact + weekdayCorrection
    - 7 * Math.floor((goldenYear + 11 * epact + 22 * weekdayCorrection) / 451);
  return Date.UTC(year, 2, marchOffset + 22);
};

// Maundy Thursday, Good Friday, Easter Sunday and Monday, Ascension Day,
// Whit Sunday and Whit Monday.
const EASTER_HOLIDAY_OFFSETS = new Set([-3, -2, 0, 1, 39, 49, 50]);

/** Whether the local calendar date is a Norwegian public holiday for tariff purposes. */
export const isNorwayPublicHoliday = (dateKey: string): boolean => {
  if (FIXED_HOLIDAYS.has(dateKey.slice(5))) return true;
  // Use UTC midnights for calendar arithmetic across daylight-saving changes.
  const dayMs = Date.parse(`${dateKey}T00:00:00Z`);
  const year = Number(dateKey.slice(0, 4));
  return EASTER_HOLIDAY_OFFSETS.has((dayMs - easterSundayMs(year)) / DAY_MS);
};
