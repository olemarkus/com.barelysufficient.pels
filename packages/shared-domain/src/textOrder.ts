// Text comparators that never touch locale data. The first
// `String#localeCompare` call in a process makes the runtime load its collation
// and locale data, which then stays resident for the life of the app, and no
// order here needs locale-aware collation.

/** Orders by UTF-16 code units: for keys, ids and output that must be stable. */
export const compareTextByCodeUnits = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

/**
 * Orders names a person reads: case-insensitive, with the code-unit order as a
 * tie-break so names that differ only by case still have one fixed order.
 */
export const compareTextForDisplay = (left: string, right: string): number => (
  compareTextByCodeUnits(left.toLowerCase(), right.toLowerCase()) || compareTextByCodeUnits(left, right)
);

// Lower-case code units already put å, ä and ö after z, but ä before å. Swapping
// the two gives the Swedish alphabet order å, ä, ö.
const swedishOrderKey = (text: string): string => (
  text.toLowerCase().replace(/[åä]/g, (letter) => (letter === 'å' ? 'ä' : 'å'))
);

/** Orders Swedish names a person reads, with å, ä and ö last as in the Swedish alphabet. */
export const compareSwedishTextForDisplay = (left: string, right: string): number => (
  compareTextByCodeUnits(swedishOrderKey(left), swedishOrderKey(right)) || compareTextByCodeUnits(left, right)
);
