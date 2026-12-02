import {
  resolveActionCurrentLadder, resolveChargingCurrentAdapter, assertCurrentActionCeiling,
} from '../../lib/device/chargingCurrentAdapter';
import { actionControlHoldReason } from '../../lib/device/chargingCurrentFlowRoutes';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const charger = (ceiling?: number): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: 'charger', name: 'Charger', class: 'evcharger',
  driverId: 'homey:app:com.victronenergy:evcharger',
  capabilities: ['measure_current.max'],
  capabilitiesObj: ceiling === undefined ? {} : {
    'measure_current.max': { value: ceiling, lastUpdated: 2000 },
  },
});

const config = { enabled: true, preset: 'ev_charger_1_phase' } as const;
const builtIn = () => true;

test('waiting for a ceiling is not the absence of action confirmation', () => {
  const device = charger();
  const binding = resolveChargingCurrentAdapter(device);
  expect(binding).toMatchObject({ supportsAppAction: false, actionConfirmation: { kind: 'waiting' } });
  expect(actionControlHoldReason(binding, () => ({ method: 'built_in', confirmation: 'none' }), true, new Map()))
    .toBe('Waiting for the charger to report its current limit');
  expect(resolveActionCurrentLadder(device, config, builtIn)).toEqual({ kind: 'not_applicable' });
  expect(() => assertCurrentActionCeiling(device, 6)).toThrow('ceiling changed');
});

test('an accepted ceiling supplies both ladder fields only on the built-in route', () => {
  const device = charger(16);
  expect(resolveChargingCurrentAdapter(device)).toMatchObject({
    supportsAppAction: true, actionConfirmation: { kind: 'available', ceilingA: 16 },
  });
  expect(resolveActionCurrentLadder(device, config, () => false)).toEqual({ kind: 'not_applicable' });
  expect(resolveActionCurrentLadder(device, config, builtIn)).toMatchObject({
    kind: 'ladder', targetPowerConfig: { max: 3680 },
    steppedLoadProfile: { steps: expect.arrayContaining([{ id: '16a', planningPowerW: 3680, planningCurrentA: 16 }]) },
  });
  expect(() => assertCurrentActionCeiling(device, 17)).toThrow('ceiling changed');
});

test('a ceiling below the configured minimum explicitly withdraws the ladder', () => {
  expect(resolveActionCurrentLadder(charger(6), {
    ...config, currentLimits: { minA: 8, maxA: 16 },
  }, builtIn)).toEqual({ kind: 'withdrawn' });
});
