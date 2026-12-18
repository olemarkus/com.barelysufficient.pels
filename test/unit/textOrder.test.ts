/**
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import {
  compareSwedishTextForDisplay,
  compareTextByCodeUnits,
  compareTextForDisplay,
} from '../../packages/shared-domain/src/textOrder';

const sorted = (values: string[], compare: (left: string, right: string) => number) => [...values].sort(compare);

const expectTotalOrder = (values: string[], compare: (left: string, right: string) => number) => {
  for (const left of values) {
    expect(compare(left, left)).toBe(0);
    for (const right of values) {
      if (left === right) continue;
      expect(compare(left, right)).not.toBe(0);
      expect(Math.sign(compare(left, right))).toBe(-Math.sign(compare(right, left)));
    }
  }
  // The same input in any order sorts the same.
  expect(sorted([...values].reverse(), compare)).toEqual(sorted(values, compare));
};

const MIXED = ['bad', 'Bad', 'Ærfugl', 'øst', 'Åsen', 'ape', 'Zebra', 'item10', 'item2', '10', '9', ''];

describe('compareTextByCodeUnits', () => {
  it('orders by UTF-16 code units, upper case before lower case', () => {
    expect(sorted(['b', 'B', 'a', 'A'], compareTextByCodeUnits)).toEqual(['A', 'B', 'a', 'b']);
  });

  it('puts non-ASCII letters after ASCII ones and compares digits as characters', () => {
    expect(sorted(['ø', 'z', 'æ', 'å', '10', '9'], compareTextByCodeUnits)).toEqual(['10', '9', 'z', 'å', 'æ', 'ø']);
  });

  it('is a total order that treats only identical strings as equal', () => {
    expectTotalOrder(MIXED, compareTextByCodeUnits);
  });
});

describe('compareTextForDisplay', () => {
  it('ignores case and puts a capitalized name before its lower-case twin', () => {
    expect(sorted(['bad', 'Zebra', 'ape', 'Bad'], compareTextForDisplay)).toEqual(['ape', 'Bad', 'bad', 'Zebra']);
  });

  it('puts æ, ø and å after z in code-unit order, whatever their case', () => {
    expect(sorted(['øst', 'Åsen', 'Zebra', 'Ærfugl'], compareTextForDisplay))
      .toEqual(['Zebra', 'Åsen', 'Ærfugl', 'øst']);
  });

  it('compares digits as characters', () => {
    expect(sorted(['item2', 'item10'], compareTextForDisplay)).toEqual(['item10', 'item2']);
  });

  it('is a total order that treats only identical strings as equal', () => {
    expectTotalOrder(MIXED, compareTextForDisplay);
  });
});

describe('compareSwedishTextForDisplay', () => {
  it('follows the Swedish alphabet: z, å, ä, ö', () => {
    expect(sorted(['Östra', 'ärla', 'Åby', 'zon', 'Ala'], compareSwedishTextForDisplay))
      .toEqual(['Ala', 'zon', 'Åby', 'ärla', 'Östra']);
    expect(sorted(['Läge', 'Låg'], compareSwedishTextForDisplay)).toEqual(['Låg', 'Läge']);
  });

  it('is a total order that treats only identical strings as equal', () => {
    expectTotalOrder([...MIXED, 'Ä', 'ä', 'å', 'Å'], compareSwedishTextForDisplay);
  });
});
