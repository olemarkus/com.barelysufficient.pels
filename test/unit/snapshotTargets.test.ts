import { withTargetValue } from '../../lib/device/transport/snapshotTargets';

describe('withTargetValue', () => {
    const targets = Object.freeze([
        Object.freeze({ id: 'target_power', value: 1_000, unit: 'W' }),
        Object.freeze({ id: 'target_temperature', value: 21, unit: '°C' }),
    ]);

    it('replaces the array and the changed entry, and keeps the others', () => {
        const next = withTargetValue(targets, 'target_power', 2_000);
        expect(next).not.toBe(targets);
        expect(next[0]).toEqual({ id: 'target_power', value: 2_000, unit: 'W' });
        expect(next[1]).toBe(targets[1]);
        expect(targets[0]!.value).toBe(1_000);
    });

    it('withdraws the value without leaving the key behind', () => {
        const next = withTargetValue(targets, 'target_power', undefined);
        expect(next[0]).toEqual({ id: 'target_power', unit: 'W' });
        expect('value' in next[0]!).toBe(false);
    });
});
