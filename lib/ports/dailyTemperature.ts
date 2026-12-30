/**
 * The home's daily mean outdoor temperatures by local `YYYY-MM-DD` day,
 * resolved by the weather owner (`lib/weather/dailyTemperatures.ts`).
 */
export type DailyTemperatures = {
  /** Mean over a past day, °C; `undefined` for a day without a full record. */
  observedMeanC(dateKey: string): number | undefined;
  /** Expected mean of today or a coming day, °C; `undefined` without a forecast or recent days. */
  expectedMeanC(dateKey: string): number | undefined;
};

export type DailyTemperatureSource = {
  /** `undefined` while the home collects no outdoor temperature. */
  read(): DailyTemperatures | undefined;
};
