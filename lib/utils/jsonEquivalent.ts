/**
 * Whether two in-process values serialize to the same JSON text, without
 * serializing them: `jsonEquivalent(a, b)` answers
 * `JSON.stringify(a) === JSON.stringify(b)` for plain data. Arrays and object
 * members compare in order. An object member whose value JSON omits
 * (`undefined`, a function or a symbol) counts as absent; inside an array it
 * counts as `null`, as does a non-finite number. A `toJSON` method is honoured.
 *
 * It stops at the first difference and allocates only the lists of an
 * object's member names, which makes it the cheaper way to ask "did this
 * change?" of a large value that is otherwise not written anywhere.
 */
export function jsonEquivalent(a: unknown, b: unknown): boolean {
  const left = toJsonValue(a);
  const right = toJsonValue(b);
  if (left === right) return true;
  if (isJsonNull(left) && isJsonNull(right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return false;
  return leftIsArray
    ? arraysEquivalent(left as readonly unknown[], right as readonly unknown[])
    : objectsEquivalent(left as Record<string, unknown>, right as Record<string, unknown>);
}

type ToJsonCarrier = { toJSON: () => unknown };

const hasToJson = (value: unknown): value is ToJsonCarrier => (
  typeof value === 'object' && value !== null && typeof (value as Partial<ToJsonCarrier>).toJSON === 'function'
);

const toJsonValue = (value: unknown): unknown => (hasToJson(value) ? value.toJSON() : value);

const isOmittedInObject = (value: unknown): boolean => (
  value === undefined || typeof value === 'function' || typeof value === 'symbol'
);

// What JSON writes as `null`. An omitted value is `null` only inside an array,
// which `arraysEquivalent` handles.
const isJsonNull = (value: unknown): boolean => (
  value === null || (typeof value === 'number' && !Number.isFinite(value))
);

function arraysEquivalent(left: readonly unknown[], right: readonly unknown[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftItem = isOmittedInObject(left[index]) ? null : left[index];
    const rightItem = isOmittedInObject(right[index]) ? null : right[index];
    if (!jsonEquivalent(leftItem, rightItem)) return false;
  }
  return true;
}

// The index of the first key from `from` on whose value JSON writes.
function nextPresentKey(value: Record<string, unknown>, keys: readonly string[], from: number): number {
  for (let index = from; index < keys.length; index += 1) {
    const key = keys[index];
    if (key !== undefined && !isOmittedInObject(value[key])) return index;
  }
  return keys.length;
}

function objectsEquivalent(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const rightKeys = Object.keys(right);
  let rightIndex = 0;
  for (const key of Object.keys(left)) {
    if (isOmittedInObject(left[key])) continue;
    rightIndex = nextPresentKey(right, rightKeys, rightIndex);
    if (rightKeys[rightIndex] !== key || !jsonEquivalent(left[key], right[key])) return false;
    rightIndex += 1;
  }
  return nextPresentKey(right, rightKeys, rightIndex) === rightKeys.length;
}
