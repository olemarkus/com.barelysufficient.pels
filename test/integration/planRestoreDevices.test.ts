import type { ObservedCurrentState } from '../../packages/contracts/src/types';
import {
  isOffBinaryRestoreHoldCandidate,
  getInactiveReason,
  getOffDevices,
  getOnDevices,
  getRestoreCandidates,
  isRestoreLiveEligibleDevice,
  isSteppedRestoreCandidate,
  isOffSteppedRestoreCandidate,
  getSteppedRestoreCandidates,
  isShedPostureBinaryRestoreCandidate,
} from '../../lib/plan/restore/devices';
import { holdOffDevices, markOffDevicesStayOff } from '../../lib/plan/restore/marking';
import { buildOffSteppedRestoreHoldUpdate } from '../../lib/plan/restore/planDeviceUpdates';
import { applyOffStateReason } from '../../lib/plan/planOffStateReason';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { ShedDecisions } from '../../lib/plan/shedDecisions';
import { buildIdentityDecorationBundle } from '../../lib/plan/planBuilderDecoration';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import type {
  DevicePlanDevice,
  TemperatureDiscriminantProbe,
  BinaryControlDiscriminantProbe,
  SteppedDiscriminantProbe,
} from '../../lib/plan/planTypes';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { buildPlanDevice, restoreCycleFixture } from '../utils/planTestUtils';
import { fixtureDeviceReason, reasonText } from '../utils/deviceReasonTestUtils';
import { fixtureSetpointLimit, fixtureTemperatureSetpointsEntry } from '../helpers/temperatureSetpointsFixture';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

const makeDevice = (
  overrides: Partial<DevicePlanDevice>
    & TemperatureDiscriminantProbe
    & SteppedDiscriminantProbe
    & BinaryControlDiscriminantProbe
    & {
      reason?: DevicePlanDevice['reason'] | string;
      evChargingState?: string;
      binaryCapabilityId?: string;
    },
): DevicePlanDevice => {
  const { binaryControl, ...rest } = overrides;
  const device = buildPlanDevice({
    // `makeDevice` defaults `currentState` to `'off'`; `buildPlanDevice` defaults
    // to `'on'`, so set it explicitly before the spread can override it.
    currentState: 'off' as const,
    binaryCapabilityId: 'onoff',
    ...rest,
  });
  if (binaryControl === undefined) return device;
  return withBinaryDiscriminant({ ...device, binaryControl }) as DevicePlanDevice;
};

describe('plan restore device helpers', () => {
  it('filters restore candidates and swap-out devices by priority and shed behavior', () => {
    const devices = [
      makeDevice({ id: 'low', priority: 1, currentState: 'off' as const }),
      makeDevice({ id: 'high', priority: 5, currentState: 'off' as const }),
      makeDevice({ id: 'on', priority: 10, currentState: 'on' as const }),
      makeDevice({ id: 'na', priority: 7, currentState: 'not_applicable' as const }),
      makeDevice({
        id: 'temp-blocked', priority: 8, currentState: 'on' as const, currentTarget: 21, currentTemperature: 21, plannedTarget: 21,
      }),
      makeDevice({ id: 'shed', currentState: 'off' as const, plannedState: 'shed' }),
    ];

    expect(getOffDevices(devices).map((device) => device.id)).toEqual(['low', 'high']);
    expect(getOnDevices(devices, (deviceId) => (
      deviceId === 'temp-blocked'
        ? { action: 'set_temperature', temperature: 21 }
        : { action: 'turn_off' }
    // At its limit already: limiting it releases nothing, so it is no swap victim.
    ), new Map([['temp-blocked', fixtureTemperatureSetpointsEntry({ shed: fixtureSetpointLimit(21, false) })]]))
      .map((device) => device.id)).toEqual(['on', 'na']);
    expect(getOnDevices(
      [makeDevice({ id: 'temp', currentState: 'on' as const, currentTarget: 23, currentTemperature: 23, plannedTarget: 23 })],
      () => ({ action: 'set_temperature', temperature: 20 }),
      new Map([['temp', fixtureTemperatureSetpointsEntry({ shed: fixtureSetpointLimit(20, true) })]]),
    ).map((device) => device.id)).toEqual(['temp']);
    expect(getOnDevices(
      [makeDevice({ id: 'temp', currentState: 'on' as const, currentTarget: 20, currentTemperature: 20, plannedTarget: 20 })],
      () => ({ action: 'set_temperature', temperature: 20 }),
      new Map([['temp', fixtureTemperatureSetpointsEntry({ shed: fixtureSetpointLimit(20, false) })]]),
    )).toEqual([]);
  });

  it('orders mixed binary and stepped restore candidates by priority', () => {
    const devices = [
      makeDevice({ id: 'binary-lower-priority', priority: 5, currentState: 'off' as const }),
      makeDevice({
        id: 'stepped-higher-priority',
        priority: 1,
        currentState: 'off' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'off',
      }),
      makeDevice({
        id: 'stepped-lower-priority',
        priority: 8,
        currentState: 'on' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'low',
      }),
      makeDevice({ id: 'binary-higher-priority', priority: 2, currentState: 'off' as const }),
    ];

    const lastPlannedShedIds = new Set([
      'binary-lower-priority', 'stepped-higher-priority', 'binary-higher-priority',
    ]);
    const history = new ShedDecisions();
    history.lastPlannedShedIds = lastPlannedShedIds;
    history.lastPlannedDeviceIds = new Set(devices.map(({ id }) => id));
    expect(getRestoreCandidates(devices, history).map((candidate) => [candidate.kind, candidate.device.id])).toEqual([
      ['stepped', 'stepped-higher-priority'],
      ['binary', 'binary-higher-priority'],
      ['binary', 'binary-lower-priority'],
    ]);
  });

  it('admits devices absent from the previous plan from the shed posture', () => {
    const device = makeDevice({ id: 'new-device', currentState: 'off' as const });
    const history = new ShedDecisions();
    history.lastPlannedDeviceIds = new Set(['existing-device']);

    expect(getRestoreCandidates([device], history).map((candidate) => candidate.device.id))
      .toEqual(['new-device']);
  });

  it('uses the cold-start activation gate until a non-empty plan exists', () => {
    const offDevice = makeDevice({ id: 'off-at-start', currentState: 'off' as const });
    const onDevice = makeDevice({ id: 'already-on-at-start', currentState: 'on' as const });
    const history = new ShedDecisions();
    history.recordPlannedShed([], buildIdentityDecorationBundle([]), createPendingBinaryCommandStore({}, fixedConfirmationWindows), true);

    expect(getRestoreCandidates([offDevice, onDevice], history).map(({ device }) => device.id))
      .toEqual(['off-at-start']);
  });

  // Behaviour change (resolved-control refactor): on/off is the latched `currentOn`
  // with no staleness gate (stale-off = trusted-off, stale-on = trusted-on), so
  // stale devices are classified by their last value rather than excluded.
  it('trusts stale observations (last value) when selecting restore and swap candidates', () => {
    const devices = [
      makeDevice({ id: 'fresh-off', priority: 1, currentState: 'off' as const }),
      makeDevice({ id: 'stale-off', priority: 2, currentState: 'off' as const }),
      makeDevice({
        id: 'fresh-step',
        priority: 3,
        currentState: 'on' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'low',
      }),
      makeDevice({
        id: 'stale-step',
        priority: 4,
        currentState: 'on' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'low',
      }),
      makeDevice({
        id: 'unknown-step-off',
        priority: 2,
        currentState: 'off' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'off',
      }),
      makeDevice({
        id: 'high-step-off',
        priority: 5,
        currentState: 'off' as const,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'max',
      }),
      makeDevice({
        id: 'no-binary-step',
        priority: 7,
        currentState: 'on' as const,
        binaryCapabilityId: undefined,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'low',
      }),
      makeDevice({ id: 'fresh-on', priority: 5, currentState: 'on' as const }),
      makeDevice({ id: 'stale-on', priority: 6, currentState: 'on' as const }),
    ];

    expect(getOffDevices(devices).map((device) => device.id)).toEqual(['fresh-off', 'stale-off']);
    // `no-binary-step` (a stepped device with no `binaryCapabilityId`, e.g. a
    // target-power load) carries no binary `currentOn`, but on/off is still a real
    // question answered by the STEP axis: parked at an active, below-highest step it
    // is restore-eligible (step it up), exactly as the retired `isObservedOn` resolved
    // it. The step lanes drive these devices (`deviceActionProjection` → `set_step`),
    // so they must not silently drop out of restore after a cap.
    expect(getSteppedRestoreCandidates(devices).map((device) => device.id))
      .toEqual(['unknown-step-off', 'fresh-step', 'stale-step', 'high-step-off', 'no-binary-step']);
    // Stale-on / stale-step are now trusted-on (last value), so they join the swap-out set.
    expect(getOnDevices(devices, () => ({ action: 'turn_off' }), new Map())
      .map((device) => device.id)).toEqual(['stale-on', 'fresh-on', 'stale-step', 'fresh-step']);
    expect(getOnDevices(devices, () => ({ action: 'set_step' }), new Map())
      .map((device) => device.id)).toEqual(['stale-on', 'fresh-on']);
  });

  it('classifies a step-only stepped device (no binary handle) for restore via the step axis', () => {
    // A target-power stepped load has no `binaryCapabilityId`/`currentOn`, so its
    // restore eligibility comes from the STEP axis (mirrors the retired
    // `isObservedOff`/`isObservedOn`): off step ⇒ restore from off; active but
    // below-highest step ⇒ step up; highest step ⇒ nothing to restore. Without this
    // the device is capped via `set_step` and never stepped back up.
    const steppedProfile = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'low', planningPowerW: 1250 },
        { id: 'max', planningPowerW: 3000 },
      ],
    };
    const stepOnly = (selectedStepId: string, currentState: ObservedCurrentState): DevicePlanDevice =>
      makeDevice({
        id: `step-only-${selectedStepId}`,
        priority: 1,
        binaryCapabilityId: undefined,
        currentState,
        steppedLoadProfile: steppedProfile,
        selectedStepId,
      });

    const atOffStep = stepOnly('off', 'off');
    expect(isSteppedRestoreCandidate(atOffStep)).toBe(true);
    expect(isOffSteppedRestoreCandidate(atOffStep)).toBe(true);

    const atLowStep = stepOnly('low', 'on');
    expect(isSteppedRestoreCandidate(atLowStep)).toBe(true);
    expect(isOffSteppedRestoreCandidate(atLowStep)).toBe(false);

    const atMaxStep = stepOnly('max', 'on');
    expect(isSteppedRestoreCandidate(atMaxStep)).toBe(false);
    expect(isOffSteppedRestoreCandidate(atMaxStep)).toBe(false);
  });

  it('holds an off on/off stepper without an off step at its lowest rung', () => {
    // The desired step only: no shed rung is recorded, so the end state stays a binary off.
    const device = makeDevice({
      id: 'no-off', currentState: 'off', binaryControl: { on: false }, selectedStepId: 'max',
      steppedLoadProfile: { steps: [{ id: 'low', planningPowerW: 1000 }, { id: 'max', planningPowerW: 2000 }] },
    });
    const update = buildOffSteppedRestoreHoldUpdate(device, { code: PLAN_REASON_CODES.keep, detail: null });
    expect(update).toMatchObject({ plannedState: 'shed', desiredStepId: 'low', shedAction: 'turn_off' });
    expect(update).not.toHaveProperty('plannedShedStepId');
  });

  it('uses generic producer commandability to mark off devices as staying off', () => {
    expect(reasonText(getInactiveReason(makeDevice({
      binaryCapabilityId: 'evcharger_charging',
      evChargingState: 'plugged_out',
      objectiveKind: 'ev_soc',
      commandableNow: false,
      commandabilityReason: 'charger_unplugged',
    })) ?? undefined)).toBe('inactive (charger is unplugged)');
    expect(getInactiveReason(makeDevice({
      binaryCapabilityId: 'evcharger_charging',
      evChargingState: 'plugged_in_paused',
      objectiveKind: 'ev_soc',
      commandableNow: true,
      expectedPowerSource: 'default',
    }))).toBeNull();

    const deviceMap = new Map<string, DevicePlanDevice>([
      ['dev1', makeDevice({ id: 'dev1', name: 'Device 1', expectedPowerKw: 1.1 })],
      ['dev2', makeDevice({ id: 'dev2', name: 'Device 2', reason: fixtureDeviceReason('shed due to capacity')!, expectedPowerKw: 2.2 })],
      ['ev1', makeDevice({
        id: 'ev1',
        name: 'EV 1',
        binaryCapabilityId: 'evcharger_charging',
        evChargingState: 'plugged_out',
        objectiveKind: 'ev_soc',
          commandableNow: false,
        commandabilityReason: 'charger_unplugged',
        expectedPowerSource: 'load-setting',
      })],
    ]);
    markOffDevicesStayOff(restoreCycleFixture(deviceMap, createPlanEngineState(), {
      inCooldown: true,
      restoreCooldownSeconds: 12,
      shedCooldownRemainingSec: 7,
    }));
    expect(deviceMap.get('dev1')).toMatchObject({
      plannedState: 'shed',
      reason: fixtureDeviceReason('cooldown (shedding, 7s remaining)'),
    });
    expect(deviceMap.get('ev1')).toMatchObject({
      plannedState: 'inactive',
      reason: fixtureDeviceReason('inactive (charger is unplugged)'),
    });
    deviceMap.set('dev2', makeDevice({ id: 'dev2', name: 'Device 2', reason: fixtureDeviceReason('shed due to capacity')!, expectedPowerKw: 2.2 }));

    holdOffDevices(deviceMap, (device) => ({ code: 'inactive', detail: `blocked ${device.id}` }));
    expect(deviceMap.get('dev2')?.reason).toEqual({ code: 'inactive', detail: 'blocked dev2' });
  });

  it('lets a smart task or charge-target hold outrank a turn-on back-off it makes moot', () => {
    // A device that undid a turn-on in a booked hour is still in its back-off
    // when the next, unbooked hour starts and its own task holds it off. PELS
    // sends it no turn-on then, so the card keeps the task's wait and the plan
    // keeps the task's shed, not the back-off's "tries again" line.
    const backingOff = {
      commandableNow: false,
      commandabilityReason: 'binary_command_reverted' as const,
    };
    const taskHeld = applyOffStateReason(makeDevice({
      ...backingOff,
      plannedState: 'shed',
      reason: { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
      deferredHoldActive: true,
    }), false);
    expect(taskHeld.plannedState).toBe('shed');
    expect(taskHeld.reason).toEqual({ code: PLAN_REASON_CODES.deferredObjectiveAvoid });

    expect(getInactiveReason(makeDevice({
      ...backingOff,
      chargeTargetHeld: { kind: 'target_reached', targetPercent: 80 },
    }))).toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 80 });

    // A block other than the back-off still explains the device.
    expect(getInactiveReason(makeDevice({
      commandableNow: false,
      commandabilityReason: 'charger_unplugged',
      deferredHoldActive: true,
    }))).toEqual({ code: PLAN_REASON_CODES.inactive, detail: 'charger is unplugged' });

    // No hold: the back-off is what keeps the device off.
    expect(getInactiveReason(makeDevice(backingOff)))
      .toEqual({ code: PLAN_REASON_CODES.inactive, detail: 'device went off again' });
  });

  it('skips devices excluded by deviceFilter and defaults to marking every candidate', () => {
    const deviceMap = new Map<string, DevicePlanDevice>([
      ['exempt', makeDevice({ id: 'exempt', name: 'Exempt', budgetExempt: true, expectedPowerKw: 1 })],
      ['plain', makeDevice({ id: 'plain', name: 'Plain', expectedPowerKw: 1 })],
    ]);
    const cycle = restoreCycleFixture(deviceMap, createPlanEngineState(), { activeOvershoot: true });
    // Filtered: only the non-exempt device is marked (the exempt lane relies on
    // this so marking cannot overwrite an admission it makes afterwards).
    markOffDevicesStayOff(cycle, (dev) => dev.budgetExempt !== true);
    expect(deviceMap.get('exempt')?.plannedState).toBe('keep');
    expect(deviceMap.get('plain')?.plannedState).toBe('shed');

    // Default (no filter): both candidates are marked — unchanged behavior.
    markOffDevicesStayOff(cycle);
    expect(deviceMap.get('exempt')?.plannedState).toBe('shed');
  });

  it('shares the same live eligibility gate across restore candidate paths', () => {
    const eligible = makeDevice({ id: 'eligible', currentState: 'off' as const });
    const stale = makeDevice({ id: 'stale', currentState: 'off' as const });
    const shed = makeDevice({ id: 'shed', currentState: 'off' as const, plannedState: 'shed' });
    const inactiveSteppedEv = makeDevice({
      id: 'inactive-stepped-ev',
      isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging',
      currentState: 'off' as const,
      plannedState: 'inactive',
      evChargingState: 'plugged_out',
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: '6a', planningPowerW: 4140 },
        ],
      },
      selectedStepId: '6a',
    });

    expect(isRestoreLiveEligibleDevice(eligible)).toBe(true);
    expect(isOffBinaryRestoreHoldCandidate(eligible)).toBe(true);
    // Stale-off is trusted for the protective hold lane (no staleness gate).
    expect(isOffBinaryRestoreHoldCandidate(stale)).toBe(true);
    expect(isOffBinaryRestoreHoldCandidate(shed)).toBe(false);
    expect(isRestoreLiveEligibleDevice(inactiveSteppedEv)).toBe(false);
    expect(isSteppedRestoreCandidate(inactiveSteppedEv)).toBe(false);
    const history = new ShedDecisions();
    history.lastPlannedShedIds = new Set(['inactive-stepped-ev']);
    history.lastPlannedDeviceIds = new Set(['inactive-stepped-ev']);
    expect(getRestoreCandidates([inactiveSteppedEv], history)).toEqual([]);
  });

  it('does not treat target-only (not_applicable) devices as binary restore candidates', () => {
    // Target-only devices have no onoff capability — restore happens via the
    // temperature/target path, not via binary on. The defaulted currentOn flag
    // on the snapshot is not authoritative for "is this device off".
    const targetOnlyOff = makeDevice({
      id: 'target-only-off',
      currentState: 'not_applicable' as const,
      binaryCapabilityId: undefined,
    });

    const history = new ShedDecisions();
    history.lastPlannedShedIds = new Set([targetOnlyOff.id]);
    history.lastPlannedDeviceIds = new Set([targetOnlyOff.id]);
    expect(isShedPostureBinaryRestoreCandidate(targetOnlyOff, history)).toBe(false);
  });

  it('leaves setpoint restores to the target lane', () => {
    const setpointShed = makeDevice({
      id: 'setpoint-shed',
      currentState: 'off' as const,
      binaryControl: { on: false },
      shedAction: 'set_temperature',
    });

    const history = new ShedDecisions();
    history.lastPlannedShedIds = new Set([setpointShed.id]);
    history.lastPlannedDeviceIds = new Set([setpointShed.id]);
    expect(getRestoreCandidates([setpointShed], history)).toEqual([]);
  });
});
