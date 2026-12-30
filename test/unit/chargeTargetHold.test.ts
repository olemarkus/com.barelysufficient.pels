import { describe, expect, it } from 'vitest';
import {
  isChargeTargetHoldShed,
  resolveChargeTargetHold,
} from '../../lib/plan/shedding/chargeTargetHold';
import { projectChargeTargetHold } from '../../lib/planInput/chargeTargetHold';
import type { ToPlanDeviceInput } from '../../lib/planInput/planInputDeviceTypes';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import type { DeferredAdmissionDecision } from '../../lib/objectives/deferredObjectives/admission';
import { getInactiveReason } from '../../lib/plan/restore/devices';
import type { DevicePlanDevice } from '../../lib/plan/planTypes';
import type {
  ChargeTargetHold,
  DeviceControlPosture,
} from '../../packages/planner-types/src/planInputDevice';
import type { DeviceStateOfChargeSnapshot, EvChargeTargetConfig } from '../../packages/contracts/src/types';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import {
  formatDeviceReason,
  formatDeviceReasonUserFacing,
} from '../../packages/shared-domain/src/planReasonFormatting';
import { buildComparableDeviceReason } from '../../packages/shared-domain/src/planReasonComparable';
import { normalizeEvChargeTargetSettings } from '../../packages/shared-domain/src/settings/evChargeTarget';
import { inputDevice } from '../utils/planConvergenceFixtures';
import { partialDouble } from '../helpers/partialDouble';

const TARGET: EvChargeTargetConfig = { targetPercent: 30, chargeBeforeLevelKnown: true };
const WAIT_FOR_LEVEL: EvChargeTargetConfig = { targetPercent: 30, chargeBeforeLevelKnown: false };
const AUTHORITY: DeviceControlPosture = { managed: true, commandAuthority: true };

const known = (percent: number): DeviceStateOfChargeSnapshot['level'] => (
  { kind: 'known', percent, observedAtMs: 1, carId: null }
);

/** The charger as the producer sees it: EV identity, a plug state, and maybe a level. */
const charger = (
  level: DeviceStateOfChargeSnapshot['level'] | null,
  evChargingState = 'plugged_in_charging',
): ToPlanDeviceInput => partialDouble<ToPlanDeviceInput>({
  id: 'charger',
  isEvCharger: true,
  evChargingState,
  ...(level ? { stateOfCharge: { level } } : {}),
} as Partial<ToPlanDeviceInput>);

/** The producer with the charge-target setting and the car's session high as its owner reads. */
const projectHold = (
  config: EvChargeTargetConfig | undefined,
  device: ToPlanDeviceInput,
  control: DeviceControlPosture,
  sessionHighPercent: number | undefined,
  carStoppedAtLimitPercent?: number,
): ChargeTargetHold => projectChargeTargetHold({
  deviceControl: { getEvChargeTargetConfig: () => config },
  readChargeSession: () => (
    sessionHighPercent === undefined ? undefined : { highPercent: sessionHighPercent, carStoppedAtLimitPercent }
  ),
}, device, control);

describe('projectChargeTargetHold (producer)', () => {
  it('holds a charger whose known level is at the target', () => {
    expect(projectHold(TARGET, charger(known(30)), AUTHORITY, undefined))
      .toEqual({ kind: 'target_reached', targetPercent: 30 });
  });

  it('holds a charger whose known level is above the target', () => {
    expect(projectHold(TARGET, charger(known(55)), AUTHORITY, undefined))
      .toEqual({ kind: 'target_reached', targetPercent: 30 });
  });

  it('never holds at a 100% target, so a full car that still draws keeps the charger on', () => {
    const full: EvChargeTargetConfig = { targetPercent: 100, chargeBeforeLevelKnown: true };
    expect(projectHold(full, charger(known(100)), AUTHORITY, undefined))
      .toEqual({ kind: 'at_full_target', targetPercent: 100 });
  });

  it('does not hold a charger below its target, and names the target it is short of', () => {
    expect(projectHold(TARGET, charger(known(25)), AUTHORITY, undefined))
      .toEqual({ kind: 'below_target', targetPercent: 30 });
  });

  describe('resume margin', () => {
    const EIGHTY: EvChargeTargetConfig = { targetPercent: 80, chargeBeforeLevelKnown: true };
    const REACHED = { kind: 'target_reached', targetPercent: 80 };
    const BELOW = { kind: 'below_target', targetPercent: 80 };

    it('keeps holding a car that reached its target this session until it falls past the margin', () => {
      expect(projectHold(EIGHTY, charger(known(79)), AUTHORITY, 80)).toEqual(REACHED);
      expect(projectHold(EIGHTY, charger(known(77)), AUTHORITY, 80)).toEqual(REACHED);
      expect(projectHold(EIGHTY, charger(known(76.9)), AUTHORITY, 80)).toEqual(BELOW);
      expect(projectHold(EIGHTY, charger(known(76)), AUTHORITY, 81)).toEqual(BELOW);
    });

    it('charges a car that has not reached its target this session, however close it is', () => {
      expect(projectHold(EIGHTY, charger(known(78)), AUTHORITY, 78)).toEqual(BELOW);
      expect(projectHold(EIGHTY, charger(known(79)), AUTHORITY, undefined)).toEqual(BELOW);
    });

    it('releases the hold when the owner raises the target above the level the car reached', () => {
      const raised: EvChargeTargetConfig = { targetPercent: 82, chargeBeforeLevelKnown: true };
      expect(projectHold(raised, charger(known(80)), AUTHORITY, 80))
        .toEqual({ kind: 'below_target', targetPercent: 82 });
    });

    it('has no margin at a 100% target', () => {
      const full: EvChargeTargetConfig = { targetPercent: 100, chargeBeforeLevelKnown: true };
      expect(projectHold(full, charger(known(99)), AUTHORITY, 100))
        .toEqual({ kind: 'below_target', targetPercent: 100 });
    });

    it('ends with the plug', () => {
      expect(projectHold(EIGHTY, charger(known(79), 'plugged_out'), AUTHORITY, 80)).toEqual({ kind: 'none' });
    });
  });

  it('does not hold a charger with no target, and says it has none', () => {
    expect(projectHold(undefined, charger(known(90)), AUTHORITY, undefined)).toEqual({ kind: 'no_target' });
    // No car connected is still nothing at all, target or not.
    expect(projectHold(undefined, charger(null, 'plugged_out'), AUTHORITY, undefined)).toEqual({ kind: 'none' });
  });

  it('charges before the level is known by default, saying the level is unknown', () => {
    expect(projectHold(TARGET, charger({ kind: 'unavailable', reasonCode: 'not_reported' }), AUTHORITY, undefined))
      .toEqual({ kind: 'level_unknown' });
    expect(projectHold(TARGET, charger(null), AUTHORITY, undefined)).toEqual({ kind: 'level_unknown' });
  });

  it('waits for the level when the owner chose not to charge before it is known', () => {
    expect(projectHold(
      WAIT_FOR_LEVEL,
      charger({ kind: 'unavailable', reasonCode: 'not_reported' }),
      AUTHORITY,
      undefined,
    )).toEqual({ kind: 'awaiting_level' });
    // A charger that has never reported a level waits the same way.
    expect(projectHold(WAIT_FOR_LEVEL, charger(null), AUTHORITY, undefined)).toEqual({ kind: 'awaiting_level' });
  });

  it('does not hold a charger with no car connected', () => {
    expect(projectHold(
      WAIT_FOR_LEVEL,
      charger({ kind: 'unavailable', reasonCode: 'not_connected' }),
      AUTHORITY,
      undefined,
    )).toEqual({ kind: 'none' });
    expect(projectHold(WAIT_FOR_LEVEL, charger(null, 'plugged_out'), AUTHORITY, undefined))
      .toEqual({ kind: 'none' });
  });

  it('does not hold a charger PELS only watches', () => {
    expect(projectHold(TARGET, charger(known(80)), { managed: true, commandAuthority: false }, undefined))
      .toEqual({ kind: 'none' });
    expect(projectHold(TARGET, charger(known(80)), { managed: false, commandAuthority: false }, undefined))
      .toEqual({ kind: 'none' });
  });

  it('never holds a device that is not a charger', () => {
    const heater = partialDouble<ToPlanDeviceInput>({ id: 'heater', isEvCharger: false });
    expect(projectHold(WAIT_FOR_LEVEL, heater, AUTHORITY, undefined)).toEqual({ kind: 'none' });
  });
});

describe('projectChargeTargetHold against the car\'s own limit', () => {
  const setting = (targetPercent: number): EvChargeTargetConfig => ({ targetPercent, chargeBeforeLevelKnown: true });
  const limited = (percent: number, limit: number | undefined, state = 'plugged_in_paused') => charger(
    { kind: 'known', percent, observedAtMs: 1, carId: 'car', ...(limit === undefined ? {} : { carChargeLimitPercent: limit }) },
    state,
  );
  const target = (targetPercent: number) => ({ kind: 'target_reached', targetPercent });
  const carLimit = (limitPercent: number, targetPercent: number | null) => (
    { kind: 'car_limit_reached', limitPercent, targetPercent }
  );

  // One row per line of the stop rule: the lower of the values that are known.
  it.each([
    [80, undefined, 80, target(80)],
    [60, 80, 60, target(60)],
    [90, 80, 80, carLimit(80, 90)],
    [80, 80, 80, target(80)],
    [undefined, 80, 80, carLimit(80, null)],
    [100, 80, 80, carLimit(80, 100)],
  ] as const)('setting %s, car limit %s: stops at %i', (level, limit, stop, held) => {
    const config = level === undefined ? undefined : setting(level);
    expect(projectHold(config, limited(stop, limit), AUTHORITY, stop)).toEqual(held);
    const short = projectHold(config, limited(stop - 1, limit), AUTHORITY, stop - 1);
    // Short of the stop nothing holds, and a charger with no setting still has no target.
    expect(short).toEqual(level === undefined ? { kind: 'no_target' } : { kind: 'below_target', targetPercent: level });
  });

  it.each([undefined, 100])('leaves a full car to itself with no lower limit (limit %s)', (limit) => {
    expect(projectHold(undefined, limited(100, limit), AUTHORITY, 100)).toEqual({ kind: 'no_target' });
    expect(projectHold(setting(100), limited(100, limit), AUTHORITY, 100))
      .toEqual({ kind: 'at_full_target', targetPercent: 100 });
  });

  it('charges again when the limit is raised, and past the resume margin', () => {
    expect(projectHold(undefined, limited(77, 80), AUTHORITY, 80)).toEqual(carLimit(80, null));
    expect(projectHold(undefined, limited(76, 80), AUTHORITY, 80)).toEqual({ kind: 'no_target' });
    expect(projectHold(undefined, limited(80, 82), AUTHORITY, 80)).toEqual({ kind: 'no_target' });
  });

  it('counts a car that stopped itself just short of its limit as there, for that limit only', () => {
    expect(projectHold(undefined, limited(79, 80), AUTHORITY, 79, 80)).toEqual(carLimit(80, null));
    expect(projectHold(undefined, limited(76, 80), AUTHORITY, 79, 80)).toEqual({ kind: 'no_target' });
    expect(projectHold(undefined, limited(79, 82), AUTHORITY, 79, 80)).toEqual({ kind: 'no_target' });
    // An equal setting is reached with it, and a lower one is judged on its own.
    expect(projectHold(setting(80), limited(79, 80), AUTHORITY, 79, 80)).toEqual(target(80));
    expect(projectHold(setting(79.5), limited(79, 80), AUTHORITY, 79, 80))
      .toEqual({ kind: 'below_target', targetPercent: 79.5 });
  });

  it('holds nothing without an authority, a car or a level', () => {
    expect(projectHold(undefined, limited(80, 80), { managed: true, commandAuthority: false }, 80)).toEqual({ kind: 'none' });
    expect(projectHold(undefined, limited(80, 80, 'plugged_out'), AUTHORITY, 80)).toEqual({ kind: 'none' });
    expect(projectHold(setting(100), charger({ kind: 'unavailable', reasonCode: 'not_reported' }), AUTHORITY, 80))
      .toEqual({ kind: 'level_unknown' });
  });
});

const planInput = (chargeTargetHold: ChargeTargetHold, lifted = false) => inputDevice({
  id: 'charger',
  name: 'Charger',
  isEvCharger: true,
  binaryCapabilityId: 'evcharger_charging',
  binaryControl: { on: true },
  controllable: true,
  managed: true,
  commandAuthority: true,
  chargeTargetHold,
  ...(lifted ? { chargeTargetHoldLifted: true as const } : {}),
});

describe('resolveChargeTargetHold (planner)', () => {
  it('holds a charger at its target and names the target', () => {
    const result = resolveChargeTargetHold([planInput({ kind: 'target_reached', targetPercent: 60 })]);
    expect([...result.holdIds]).toEqual(['charger']);
    expect(result.reasonById.get('charger'))
      .toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 60 });
  });

  it('holds a charger waiting for a level with a reason that carries nothing', () => {
    const result = resolveChargeTargetHold([planInput({ kind: 'awaiting_level' })]);
    expect(result.reasonById.get('charger')).toEqual({ code: PLAN_REASON_CODES.awaitingBatteryLevel });
  });

  it('holds nothing when the producer resolved no hold', () => {
    expect([...resolveChargeTargetHold([planInput({ kind: 'none' })]).holdIds]).toEqual([]);
  });

  it.each([
    { kind: 'below_target', targetPercent: 60 },
    { kind: 'at_full_target', targetPercent: 100 },
    { kind: 'no_target' },
    { kind: 'level_unknown' },
  ] as const)('holds nothing for a charger the target does not hold ($kind)', (hold) => {
    expect([...resolveChargeTargetHold([planInput(hold)]).holdIds]).toEqual([]);
  });

  it('holds nothing while a smart task lifts it', () => {
    const result = resolveChargeTargetHold([planInput({ kind: 'target_reached', targetPercent: 60 }, true)]);
    expect([...result.holdIds]).toEqual([]);
  });

  it('reads a capacity shed of a held charger as pressure, and its own shed as the hold', () => {
    const held = planInput({ kind: 'target_reached', targetPercent: 60 });
    expect(isChargeTargetHoldShed(held, new Map())).toBe(true);
    expect(isChargeTargetHoldShed(held, new Map([
      ['charger', { code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 60 }],
    ]))).toBe(true);
    expect(isChargeTargetHoldShed(held, new Map([['charger', { code: PLAN_REASON_CODES.capacity }]]))).toBe(false);
  });
});

describe('smart task lift (deferred admission)', () => {
  const planned: DeferredAdmissionDecision = {
    kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false,
  };
  const idle: DeferredAdmissionDecision = { kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours' };
  const inactive: DeferredAdmissionDecision = { kind: 'inactive', budgetExempt: false };
  const admit = (hold: ChargeTargetHold, decision: DeferredAdmissionDecision) => (
    applyDeferredAdmissionToInput([planInput(hold)], new Map([['charger', decision]])).admittedDevices[0]!
  );

  it('a planned hour lifts the hold', () => {
    const device = admit({ kind: 'target_reached', targetPercent: 30 }, planned);
    expect(device.chargeTargetHoldLifted).toBe(true);
    expect([...resolveChargeTargetHold([device]).holdIds]).toEqual([]);
  });

  it('a planned hour keeps trying a car at its own limit, and an idle one does not', () => {
    const atLimit: ChargeTargetHold = { kind: 'car_limit_reached', limitPercent: 80, targetPercent: null };
    expect(admit(atLimit, planned).chargeTargetHoldLifted).toBe(true);
    expect([...resolveChargeTargetHold([admit(atLimit, idle)]).holdIds]).toEqual(['charger']);
  });

  it('names the task\'s goal where the car\'s limit equals it, as nothing constrains the task', () => {
    const atLimit: ChargeTargetHold = { kind: 'car_limit_reached', limitPercent: 80, targetPercent: null };
    const met: DeferredAdmissionDecision = {
      kind: 'hold_charge_target', budgetExempt: false, hold: { kind: 'target_reached', targetPercent: 80 },
    };
    expect(admit(atLimit, met).chargeTargetHold).toEqual({ kind: 'target_reached', targetPercent: 80 });
  });

  it('an idle hour does not lift it', () => {
    const device = admit({ kind: 'target_reached', targetPercent: 30 }, idle);
    expect(device.chargeTargetHoldLifted).toBeUndefined();
    expect([...resolveChargeTargetHold([device]).holdIds]).toEqual(['charger']);
  });

  it('an inactive task does not lift a hold that waits for a level', () => {
    const device = admit({ kind: 'awaiting_level' }, inactive);
    expect(device.chargeTargetHoldLifted).toBeUndefined();
    expect([...resolveChargeTargetHold([device]).holdIds]).toEqual(['charger']);
  });

  it('a planned hour stamps nothing on a charger with no hold', () => {
    expect(admit({ kind: 'none' }, planned).chargeTargetHoldLifted).toBeUndefined();
    expect(admit({ kind: 'below_target', targetPercent: 30 }, planned).chargeTargetHoldLifted).toBeUndefined();
    expect(admit({ kind: 'no_target' }, planned).chargeTargetHoldLifted).toBeUndefined();
    expect(admit({ kind: 'level_unknown' }, planned).chargeTargetHoldLifted).toBeUndefined();
  });
});

describe('a held charger that is already off', () => {
  const planDevice = (fields: Partial<DevicePlanDevice>) => partialDouble<DevicePlanDevice>({
    commandableNow: true, ...fields,
  });

  it('is inactive with the reason naming its target', () => {
    expect(getInactiveReason(planDevice({ chargeTargetHeld: { kind: 'target_reached', targetPercent: 30 } })))
      .toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 30 });
  });

  it('names the car\'s own limit whatever the charger reports of the stop, and over a waiting task', () => {
    const held = { kind: 'car_limit_reached', limitPercent: 80, targetPercent: null } as const;
    const atLimit = { code: PLAN_REASON_CODES.carLimitReached, limitPercent: 80 };
    for (const fields of [
      {}, { deferredHoldActive: true }, { startPolicyHoldActive: true },
      { commandableNow: false, commandabilityReason: 'car_stopped' },
      { commandableNow: false, commandabilityReason: 'charger_waiting' },
    ] as const) expect(getInactiveReason(planDevice({ chargeTargetHeld: held, ...fields }))).toEqual(atLimit);
    expect(getInactiveReason(planDevice({
      chargeTargetHeld: held, commandableNow: false, commandabilityReason: 'charger_unplugged',
    }))).toMatchObject({ code: PLAN_REASON_CODES.inactive });
  });

  it('names the target over the start policy where both hold it', () => {
    expect(getInactiveReason(planDevice({
      chargeTargetHeld: { kind: 'awaiting_level' }, startPolicyHoldActive: true,
    }))).toEqual({ code: PLAN_REASON_CODES.awaitingBatteryLevel });
  });
});

describe('charge target reasons', () => {
  const reached = { code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 60 } as const;
  const waiting = { code: PLAN_REASON_CODES.awaitingBatteryLevel } as const;

  it('read the same in the log and on the card, naming the target and never a car', () => {
    expect(formatDeviceReason(reached)).toBe('reached its battery target (60%)');
    expect(formatDeviceReasonUserFacing(reached)).toBe('Reached its battery target (60%)');
    expect(formatDeviceReason(waiting)).toBe('waiting for battery level');
    expect(formatDeviceReasonUserFacing(waiting)).toBe('Waiting for battery level');
  });

  it('name the car\'s limit', () => {
    const atLimit = { code: PLAN_REASON_CODES.carLimitReached, limitPercent: 80 } as const;
    expect(resolveChargeTargetHold([planInput({ kind: 'car_limit_reached', limitPercent: 80, targetPercent: 90 })])
      .reasonById.get('charger')).toEqual(atLimit);
    expect(formatDeviceReasonUserFacing(atLimit))
      .toBe('At the car’s own charge limit (80%)');
    expect(buildComparableDeviceReason(atLimit)).toEqual({ code: 'car_limit_reached', limitPercent: 80 });
  });

  it('compare on the target alone, so they are byte-stable across cycles', () => {
    expect(JSON.stringify(buildComparableDeviceReason(reached)))
      .toBe(JSON.stringify({ code: 'charge_target_reached', targetPercent: 60 }));
    expect(buildComparableDeviceReason(waiting)).toEqual({ code: 'awaiting_battery_level' });
  });
});

describe('normalizeEvChargeTargetSettings', () => {
  it('keeps whole-percent targets and defaults charging before the level is known', () => {
    expect(normalizeEvChargeTargetSettings({
      a: { targetPercent: 80, chargeBeforeLevelKnown: false },
      b: { targetPercent: 60 },
      c: { targetPercent: 59.6, chargeBeforeLevelKnown: 'no' },
    })).toEqual({
      a: { targetPercent: 80, chargeBeforeLevelKnown: false },
      b: { targetPercent: 60, chargeBeforeLevelKnown: true },
      c: { targetPercent: 60, chargeBeforeLevelKnown: true },
    });
  });

  it('retains explicit disabled preferences and gives a valid target precedence', () => {
    expect(normalizeEvChargeTargetSettings({
      off: { disabled: true, chargeBeforeLevelKnown: false },
      mixed: { disabled: true, targetPercent: 65, chargeBeforeLevelKnown: false },
      junk: { disabled: true, chargeBeforeLevelKnown: 'no' },
    })).toEqual({
      off: { disabled: true, chargeBeforeLevelKnown: false },
      mixed: { targetPercent: 65, chargeBeforeLevelKnown: false },
    });
  });

  it('drops entries with no usable target or explicit disabled preference', () => {
    expect(normalizeEvChargeTargetSettings({
      zero: { targetPercent: 0 },
      over: { targetPercent: 101 },
      text: { targetPercent: '50' },
      nan: { targetPercent: Number.NaN },
      junk: null,
    })).toEqual({});
    expect(normalizeEvChargeTargetSettings(['x'])).toEqual({});
    expect(normalizeEvChargeTargetSettings(null)).toEqual({});
  });
});
