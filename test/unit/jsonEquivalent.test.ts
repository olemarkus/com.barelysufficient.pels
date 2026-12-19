import { jsonEquivalent } from '../../lib/utils/jsonEquivalent';

const pairs: [string, unknown, unknown][] = [
  ['equal primitives', 1, 1],
  ['different primitives', 1, 2],
  ['a number and its string', 1, '1'],
  ['zero and negative zero', 0, -0],
  ['NaN and null', Number.NaN, null],
  ['infinity and null', Number.POSITIVE_INFINITY, null],
  ['null and undefined at the top', null, undefined],
  ['an undefined member and an absent one', { a: 1, b: undefined }, { a: 1 }],
  ['a null member and an absent one', { a: 1, b: null }, { a: 1 }],
  ['a function member and an absent one', { a: 1, f: () => 1 }, { a: 1 }],
  ['the same members in another order', { a: 1, b: 2 }, { b: 2, a: 1 }],
  ['an omitted member between equal ones', { a: 1, x: undefined, b: 2 }, { a: 1, b: 2, y: undefined }],
  ['an undefined array item and null', [1, undefined], [1, null]],
  ['arrays of different lengths', [1], [1, 2]],
  ['an array and an object', [], {}],
  ['nested difference', { a: { b: [1, { c: 'x' }] } }, { a: { b: [1, { c: 'y' }] } }],
  ['nested equality', { a: { b: [1, { c: 'x' }] } }, { a: { b: [1, { c: 'x' }] } }],
  ['a date and its ISO text', new Date(0), new Date(0).toISOString()],
  ['booleans', true, false],
];

describe('jsonEquivalent', () => {
  it.each(pairs)('answers JSON text equality for %s', (_label, left, right) => {
    expect(jsonEquivalent(left, right)).toBe(JSON.stringify(left) === JSON.stringify(right));
    expect(jsonEquivalent(right, left)).toBe(JSON.stringify(right) === JSON.stringify(left));
  });
});
