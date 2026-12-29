/**
 * What a charger's Overview card and device page say about the car's own charge
 * limit. Registered in `notes/ui-terminology.md` § "A charger stopped at the
 * car's own charge limit". Browser-safe.
 */

/** Card reason line: PELS holds the charger off because the car is at the limit it reports. */
export const formatCarLimitReachedStatus = (limitPercent: number): string => (
  `At the car’s own charge limit (${limitPercent}%). Raise it in the car to charge more.`
);

/** Device page, "Charge to a battery level" off. */
export const formatCarStopsAtOwnLimit = (limitPercent: number): string => (
  `The car stops at its own limit (${limitPercent}%).`
);

/** Device page, a level set above the car's limit. */
export const formatCarLimitBelowSetting = (limitPercent: number, levelPercent: number): string => (
  `The car’s own limit (${limitPercent}%) is lower, so charging stops there. Now ${levelPercent}%.`
);
