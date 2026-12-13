import { describe, expect, it } from 'vitest';
import { readSettingsSizes } from '../../lib/diagnostics/settingsSizes';

describe('readSettingsSizes', () => {
  it('sizes each value as JSON and lists the largest first', () => {
    const values: Record<string, unknown> = { small: 1, large: { list: [1, 2, 3] }, text: 'é', empty: undefined };

    const sizes = readSettingsSizes({ getKeys: () => Object.keys(values), get: (key) => values[key] });

    expect(sizes).toEqual({
      keys: 4,
      bytes: 16 + 4 + 1 + 0,
      largest: [
        { key: 'large', bytes: 16 },
        { key: 'text', bytes: 4 },
        { key: 'small', bytes: 1 },
        { key: 'empty', bytes: 0 },
      ],
    });
  });
});
