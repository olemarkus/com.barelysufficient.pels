import { withDeviceConfiguration } from '../utils/planTestUtils';
/**
 * Coverage for `toPlanDevice`'s R7b per-home options (`ToPlanDeviceOptions`):
 * a sub-home capacity bundle overrides the surplus posture (capacity-only, no
 * price/surplus signal), the PELS-OFF provenance cleanup, and binary-command
 * reachability. There is no pending-binary override — that read left the seam
 * entirely. The compatibility wrapper's default must match the explicit
 * main-home projection policy — that equality is the single-home safety proof.
 *
 * Only the SDK seam (settings store + the mock ctx readers) is stubbed; the real
 * producer resolves the flat bits.
 */
import { describe, expect, it, vi, type Mock } from 'vitest';
import { toPlanDevice } from '../../setup/appInit';
import { createDefaultToPlanDeviceOptions } from '../../lib/planInput/projectPlanInputDevice';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { createAppContextMock } from '../helpers/appContextTestHelpers';
import { POWER_SOURCE } from '../../lib/utils/settingsKeys';
import type { AppContext } from '../../lib/app/appContext';
import type {
  DecoratedDeviceSnapshot,
  EvObservedProbe,
  MeasuredPowerObservedProbe,
  SteppedLoadProfile,
  TargetDeviceSnapshot,
  TemperatureObservedProbe,
  ThermostatModeObservedProbe,
} from '../../packages/contracts/src/types';

// A plain binary managed+controllable device that WOULD be stamped
// `surplusOnly` on the metered power source when `surplusWilling` — the exact
// shape a sub-home must NOT hold off (it has no surplus signal to satisfy).
const SURPLUS_DEVICE_ID = 'dump-load-1';
const buildSurplusWillingSnapshot = (): TargetDeviceSnapshot & EvObservedProbe => ({
  available: true,
  id: SURPLUS_DEVICE_ID,
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
  name: 'Dump load',
  targets: [],
  deviceClass: 'socket',
  deviceType: 'onoff',
  isEvCharger: false,
  binaryControllable: true,
  binaryCapabilityId: 'onoff',
  binaryControl: { on: true },
  // A metered dump load: PELS switches a device only with a power reading.
  measuredPowerKw: 1,
}) as unknown as TargetDeviceSnapshot & EvObservedProbe;

// A ctx whose readers make the surplus posture RESOLVE TRUE on the default path:
// metered power source, managed + controllable, surplusWilling opt-in, and a
// home whose surplus pool can actually open (exhibited export) — without that
// last part the producer declines the stamp, because a device stamped on an
// unreachable pool is held OFF forever.
const buildSurplusCtx = (): AppContext => {
  const ctx = createAppContextMock({
    powerTracker: { exportDailyTotals: { '2026-08-05': 4 } },
    priceOptimizationSettings: { [SURPLUS_DEVICE_ID]: { surplusWilling: true, surplusDelta: 1 } as never },
  });
  (ctx.homey.settings.get as Mock).mockImplementation(
    (key: string) => (key === POWER_SOURCE ? 'homey_energy' : undefined),
  );
  ctx.isCapacityControlEnabled = vi.fn(() => true);
  ctx.resolveManagedState = vi.fn(() => true);
  return ctx;
};

describe('toPlanDevice — R7b per-home options', () => {
  it('carries the device owner’s resolved car-identification fact into objective input', () => {
    const ctx = buildSurplusCtx();
    if (!ctx.deviceManager) throw new Error('missing fixture device manager');
    ctx.deviceManager.isWaitingForCarAssociation = (id) => id === SURPLUS_DEVICE_ID;
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot()))
      .waitingForCarAssociation).toBe(true);
  });

  it('keeps car confirmation metadata out of planner input', () => {
    const snapshot = {
      ...buildSurplusWillingSnapshot(),
      carConfirmation: { carId: 'car', carName: 'Polestar', available: true },
    };
    const result = toPlanDevice(buildSurplusCtx(), withDeviceConfiguration(snapshot));
    expect(result).not.toHaveProperty('carConfirmation');
  });

  it('preserves an explicitly unavailable transport snapshot', () => {
    const ctx = buildSurplusCtx();
    const snapshot = { ...buildSurplusWillingSnapshot(), available: false };

    expect(toPlanDevice(ctx, withDeviceConfiguration(snapshot)).available).toBe(false);
  });

  describe('thermal direction never reaches the planner', () => {
    const heatPump = (thermostatMode?: string) => ({
      available: true,
      id: 'heatpump-1',
      name: 'Living Room Heat Pump',
      deviceClass: 'heatpump',
      deviceType: 'temperature',
      isEvCharger: false,
      isBatteryOrSolar: false,
      binaryControllable: true,
      managed: true,
      temperature: { currentTemperature: 25, target: { id: 'target_temperature', value: 22, unit: '°C' } },
      targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
      capabilities: ['target_temperature', 'measure_temperature', 'thermostat_mode'],
      binaryControl: { on: true },
      ...(thermostatMode !== undefined ? { thermostatMode } : {}),
      expectedPowerKw: 1, expectedPowerSource: 'default',
      powerCapable: false, controllable: true, budgetExempt: false,
    } satisfies DecoratedDeviceSnapshot & TemperatureObservedProbe & ThermostatModeObservedProbe);

    // Ranked back into a full `PlanInputDevice` so the production guard narrows
    // to the INPUT cluster; `toPlanDevice` returns the unranked shape and the
    // planner's ranking pass is what adds `priority`.
    const planDeviceFor = (thermostatMode?: string): PlanInputDevice => {
      const ctx = createAppContextMock();
      ctx.isCapacityControlEnabled = vi.fn(() => true);
      ctx.resolveManagedState = vi.fn(() => true);
      return { ...toPlanDevice(ctx, withDeviceConfiguration(heatPump(thermostatMode))), priority: 1 } as PlanInputDevice;
    };

    it('strips the raw mode, so no planner code can re-derive a direction from it', () => {
      expect('thermostatMode' in planDeviceFor('cooling')).toBe(false);
    });
  });

  it('keeps a disabled temperature-only device fail-closed without inventing binary control', () => {
    const ctx = createAppContextMock();
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    const temperatureOnly = {
      available: true,
      id: 'temperature-only',
      name: 'Temperature-only thermostat',
      deviceClass: 'thermostat',
      deviceType: 'temperature',
      isEvCharger: false,
      isBatteryOrSolar: false,
      powerCapable: false, controllable: true, budgetExempt: false,
      binaryControllable: false,
      managed: true,
      temperature: { currentTemperature: 21, target: { id: 'target_temperature', value: 21, unit: '°C' } },
      targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      capabilities: ['target_temperature', 'measure_temperature'],
      controlModel: 'binary_power',
      temperatureControlDisabled: true,
      expectedPowerKw: 1, expectedPowerSource: 'default',
    } satisfies DecoratedDeviceSnapshot & TemperatureObservedProbe;

    const result = toPlanDevice(ctx, withDeviceConfiguration(temperatureOnly));

    expect(result.targets).toEqual([]);
    expect('binaryCapabilityId' in result).toBe(false);
    expect(result.canSetControlResolved).toBe(false);
    expect('currentOn' in result).toBe(false);
  });

  it('falls back to binary turn-off shedding when the atomic temperature facet is absent', () => {
    const ctx = createAppContextMock();
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    ctx.getShedBehavior = vi.fn((): ReturnType<AppContext['getShedBehavior']> => ({
      action: 'set_temperature',
      temperature: 16,
    }));
    const binarySurvivor = {
      ...buildSurplusWillingSnapshot(),
      measuredPowerKw: 0.7,
    } as DecoratedDeviceSnapshot;

    const result = toPlanDevice(ctx, withDeviceConfiguration(binarySurvivor));

    expect(ctx.getShedBehavior).toHaveBeenCalledWith(SURPLUS_DEVICE_ID);
    expect(result.residualKw.shed).toBe(0.7);
    expect('currentTemperature' in result).toBe(false);
    expect('currentOn' in result && result.currentOn).toBe(true);
  });

  it('derives deviceType from facet presence — a snapshot CLAIMING temperature without the facet plans as onoff', () => {
    // The half-cluster this pins as unrepresentable: a carrier stamped
    // `deviceType: 'temperature'` (e.g. hand-built, or drifted from an older
    // decoration) with no atomic facet. Trusting the claim would let
    // `isTemperaturePlanDevice` narrow to required numbers that are undefined
    // at runtime; the producer DERIVES the discriminant instead
    // (`resolveTemperatureInputFields`), so the device honestly plans as onoff.
    const ctx = createAppContextMock();
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    const claimingSnapshot = {
      ...buildSurplusWillingSnapshot(),
      deviceType: 'temperature',
      targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
    } as DecoratedDeviceSnapshot;

    const result = toPlanDevice(ctx, withDeviceConfiguration(claimingSnapshot));

    expect(result.deviceType).toBe('onoff');
    expect('currentTemperature' in result).toBe(false);
    expect('currentTarget' in result).toBe(false);
  });

  it('falls back to stepped shedding when only the stepped facet survives temperature demotion', () => {
    const ctx = createAppContextMock();
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    ctx.getShedBehavior = vi.fn((): ReturnType<AppContext['getShedBehavior']> => ({
      action: 'set_temperature',
      temperature: 16,
    }));
    const steppedSurvivor = {
      available: true,
      id: 'stepped-survivor',
      name: 'Stepped survivor',
      targets: [],
      deviceClass: 'heater',
      deviceType: 'onoff',
      isEvCharger: false,
      isBatteryOrSolar: false,
      binaryControllable: false,
      managed: true,
      expectedPowerKw: 2,
      expectedPowerSource: 'default',
      controlModel: 'stepped_load',
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: 'low', planningPowerW: 1_000 },
          { id: 'high', planningPowerW: 2_000 },
        ],
      },
      selectedStepId: 'high',
      planningPowerKw: 2,
      measuredPowerKw: 2,
      capabilities: [], powerCapable: false, controllable: true, budgetExempt: false,
    } satisfies DecoratedDeviceSnapshot & MeasuredPowerObservedProbe;

    const result = toPlanDevice(ctx, withDeviceConfiguration(steppedSurvivor));

    expect(result.residualKw.shed).toBeGreaterThan(0);
    expect('currentTemperature' in result).toBe(false);
    expect('currentOn' in result).toBe(false);
  });

  it.each([
    ['plugged_in_finished', undefined, ['off', '6a']],
    ['plugged_in_charging', undefined, ['off', '6a', '10a', '16a']],
    // The car takes what the 10 A step allows: PELS may offer more.
    ['plugged_in_charging', [9.6, 9.7, 9.5], ['off', '6a', '10a', '16a']],
    // A single-phase car at its full 10 A draws a third of the step's watts, and still uses the step.
    ['plugged_in_charging', [9.8, 0, 0], ['off', '6a', '10a', '16a']],
    // The car draws 4.6 A on each phase at 10 A: a higher step would offer current it does not take.
    ['plugged_in_charging', [4.5, 4.7, 4.6], ['off', '6a', '10a']],
    // Not charging: the trim judges only a car that is drawing.
    ['plugged_in_paused', [0, 0, 0], ['off', '6a', '10a', '16a']],
  ] as const)('plans a charger in %s with phase currents %j on %j', (evChargingState, currents, stepIds) => {
    // A finished session keeps the minimum on offer: its car takes nothing more,
    // and a higher step would queue ahead of a charger whose car is charging.
    const ctx = createAppContextMock();
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    const charger = {
      available: true,
      id: 'charger',
      name: 'Charger',
      targets: [],
      deviceClass: 'evcharger',
      deviceType: 'onoff',
      isEvCharger: true,
      isBatteryOrSolar: false,
      binaryControllable: true,
      managed: true,
      expectedPowerKw: 11,
      expectedPowerSource: 'default',
      controlModel: 'stepped_load',
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: '6a', planningPowerW: 4_140, planningCurrentA: 6 },
          { id: '10a', planningPowerW: 6_900, planningCurrentA: 10 },
          { id: '16a', planningPowerW: 11_040, planningCurrentA: 16 },
        ],
      },
      selectedStepId: '10a',
      reportedStepId: '10a',
      planningPowerKw: 6.9,
      measuredPowerKw: 0,
      evChargingState,
      ...(currents ? { chargerPhaseCurrentsA: currents } : {}),
      capabilities: [], powerCapable: false, controllable: true, budgetExempt: false,
    } satisfies DecoratedDeviceSnapshot & MeasuredPowerObservedProbe & EvObservedProbe;

    const idsOf = (profile?: SteppedLoadProfile) => profile?.steps.map((step) => step.id);
    const planned = () => {
      const result = toPlanDevice(ctx, withDeviceConfiguration(charger));
      const { steppedLoadProfile } = result as { steppedLoadProfile?: SteppedLoadProfile };
      return { live: idsOf(steppedLoadProfile), booking: idsOf(result.bookingLoadProfile) };
    };
    // What the car takes now says nothing about the hours a task books ahead.
    const full = ['off', '6a', '10a', '16a'];
    expect(planned()).toEqual({ live: stepIds, booking: stepIds.length === full.length ? undefined : full });

    const limits = ctx.deviceManager!.evCarOfferLimits;
    const planOf = () => toPlanDevice(ctx, withDeviceConfiguration(charger)) as {
      steppedLoadProfile?: SteppedLoadProfile; stepUpSparePowerOnly?: true;
    };
    if (stepIds.at(-1) === '10a') {
      // A car that followed a change of its offer takes a share of any offer: the whole ladder, ordinary.
      limits.followsOffer = () => true;
      expect(idsOf(planOf().steppedLoadProfile)).toEqual(full);
      expect(planOf().stepUpSparePowerOnly).toBeUndefined();
      limits.followsOffer = () => false;
      // A trial due above the running step is the one way up, on spare power only.
      limits.readCarOfferTrial = () => ({ aboveA: 10, levelA: 16 });
      expect(idsOf(planOf().steppedLoadProfile)).toEqual(full);
      expect(planOf().stepUpSparePowerOnly).toBe(true);
      // A trial the charger already runs stays one, and opens nothing above it.
      limits.readCarOfferTrial = () => ({ aboveA: 6, levelA: 10 });
      expect(idsOf(planOf().steppedLoadProfile)).toEqual(stepIds);
      expect(planOf().stepUpSparePowerOnly).toBe(true);
      // A trial level under the running step opens nothing.
      limits.readCarOfferTrial = () => ({ aboveA: 4, levelA: 6 });
      expect(idsOf(planOf().steppedLoadProfile)).toEqual(stepIds);
      expect(planOf().stepUpSparePowerOnly).toBeUndefined();
      limits.readCarOfferTrial = () => undefined;
    }

    // A car that takes its step climbs on the whole ladder; above where trials begin, on spare power only.
    if (currents?.[0] === 9.6) {
      limits.readCarOfferTrial = () => ({ aboveA: 10 });
      expect(planOf().stepUpSparePowerOnly).toBe(true);
      limits.readCarOfferTrial = () => ({ aboveA: 16 });
      expect(planOf().stepUpSparePowerOnly).toBeUndefined();
      // Under where trials begin, or off, the ladder ends there and its steps are ordinary.
      limits.readCarOfferTrial = () => ({ aboveA: 10, levelA: 16 });
      for (const below of [
        { reportedStepId: '6a', selectedStepId: '6a', chargerPhaseCurrentsA: [6, 6, 6] as const },
        { binaryControl: { on: false } },
      ]) {
        const plan = toPlanDevice(ctx, withDeviceConfiguration({ ...charger, ...below })) as ReturnType<typeof planOf>;
        expect(idsOf(plan.steppedLoadProfile)).toEqual(['off', '6a', '10a']);
        expect(plan.stepUpSparePowerOnly).toBeUndefined();
      }
      // A limit under the lowest level leaves that level an ordinary step.
      limits.readCarOfferTrial = () => ({ aboveA: 4 });
      const lowest = toPlanDevice(ctx, withDeviceConfiguration({ ...charger, binaryControl: { on: false } })) as
        ReturnType<typeof planOf>;
      expect(idsOf(lowest.steppedLoadProfile)).toEqual(['off', '6a']);
      expect(lowest.stepUpSparePowerOnly).toBeUndefined();
      limits.readCarOfferTrial = () => undefined;
    }

    // Once the offer has gone unanswered, no state or phase current gets a higher step.
    ctx.deviceManager!.isCarNotTakingPower = (id) => id === 'charger';
    expect(planned()).toEqual({ live: stepIds.filter((id) => id !== '16a'), booking: full });
  });

  it('DEFAULT stamps surplusOnly for a surplusWilling metered dump load (main-home behavior)', () => {
    const ctx = buildSurplusCtx();
    const result = toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot()));
    expect(result.surplusOnly).toBe(true);
  });

  it('does not stamp surplusOnly on a dump load the owner never opted in', () => {
    const ctx = createAppContextMock({ powerTracker: { exportDailyTotals: { '2026-08-05': 4 } } });
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot())).surplusOnly).toBeUndefined();
  });

  it('does not stamp surplusOnly in a home whose surplus pool can never open', () => {
    // This guard was deleted once, when the `meteredPowerSource` gate came out,
    // and the trap it had been holding shut re-opened immediately: a device
    // stamped `surplusOnly` in a home whose pool can never open is held OFF
    // forever by `resolveSurplusHold`, with no time-based escape and no UI
    // recourse. The gate is now the honest runtime question
    // (`resolveSurplusPoolReachable`) rather than the source name, but the
    // reason it must exist is unchanged.
    const ctx = createAppContextMock({
      priceOptimizationSettings: { [SURPLUS_DEVICE_ID]: { surplusWilling: true, surplusDelta: 1 } as never },
    });
    // A store that answers: another key is listed, the export bit is not. An
    // empty key list is a flake, which leaves the export latch unreadable.
    vi.mocked(ctx.homey.settings.getKeys).mockReturnValue([POWER_SOURCE]);
    ctx.isCapacityControlEnabled = vi.fn(() => true);
    ctx.resolveManagedState = vi.fn(() => true);
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot())).surplusOnly).toBeUndefined();
  });

  it('byte-identity guard: the main-home projection policy matches the wired default', () => {
    const ctx = buildSurplusCtx();
    const implicitDefault = toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot()));
    const explicitDefault = toPlanDevice(
      ctx,
      withDeviceConfiguration(buildSurplusWillingSnapshot()),
      createDefaultToPlanDeviceOptions(),
    );
    expect(explicitDefault).toEqual(implicitDefault);
  });

  it('surplusPostureEnabled=false NEVER stamps surplusOnly (sub-home capacity-only)', () => {
    const ctx = buildSurplusCtx();
    const result = toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot()), {
      ...createDefaultToPlanDeviceOptions(),
      surplusPostureEnabled: false,
    });
    expect(result.surplusOnly).toBeUndefined();
  });

  it('projects normally when the persisted source key read is suspect — the posture no longer reads it', () => {
    // This used to THROW, aborting the producer cycle so the plan service kept
    // its last-good plan rather than transiently stamping an authoritative Flow
    // posture. That hazard only existed while the posture depended on the power
    // source. It no longer does, so there is nothing left for the abort to
    // protect, and a suspect read of an unrelated key must not fence a device
    // out of its plan.
    const ctx = buildSurplusCtx();
    (ctx.homey.settings.get as Mock).mockReturnValue(undefined);
    vi.spyOn(ctx.homey.settings, 'getKeys').mockReturnValue([POWER_SOURCE]);
    // Only what the plan path itself writes: building the context let the
    // helper's tracker arm the export latch, which is not this path's doing.
    (ctx.homey.settings.set as Mock).mockClear();

    // `priceOptimizationSettings` lives on the context, not the settings store,
    // so the willing opt-in survives a settings read that answers nothing.
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot())).surplusOnly).toBe(true);
    // The plan path writes nothing: it neither repairs the suspect key nor arms
    // the export latch, which the tracker component does when it adopts state.
    expect(ctx.homey.settings.set).not.toHaveBeenCalled();
  });

  it('keeps the surplus posture after the usage history is reset', () => {
    // "Reset usage history" empties the tracker's export families. Reading
    // reachability off them dropped the dump load's stamp, and the generic
    // restore lane then ran it from the grid. The feed's capability is latched.
    const ctx = buildSurplusCtx();
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot())).surplusOnly).toBe(true);

    ctx.mainTracker.adopt({});

    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSurplusWillingSnapshot())).surplusOnly).toBe(true);
  });

  it('carries no in-flight binary command state at all', () => {
    // The pending-command pair came OFF the plan-input seam. Every consumer
    // that decides on it asks `PendingBinaryCommandStore` directly, and the two
    // questions it answers ("a turn-ON" vs "any direction") are different, so a
    // single producer-stamped copy could only ever be right for one of them.
    // With nothing stamped, a sub-home has nothing to isolate itself from here
    // either — hence no `getPendingBinaryCommand` override.
    const result = toPlanDevice(buildSurplusCtx(), withDeviceConfiguration(buildSurplusWillingSnapshot()));

    expect(result).not.toHaveProperty('binaryCommandPending');
    expect(result).not.toHaveProperty('binaryCommandPendingDesired');
  });

  it('strips raw observed evidence at runtime — the resolved answers are the only answers', () => {
    // The plan contract omits these BY TYPE, but a `...device` spread carries
    // them in memory where any structural consumer (or the test-only settle
    // fallback) could read them as a second answer beside the resolved
    // `currentOn`/`currentState`/`currentDrawKw`. Assert on key PRESENCE, not
    // value: `expect(result.x).toBeUndefined()` cannot tell a stripped key from
    // a carried `undefined`.
    const ctx = buildSurplusCtx();
    const snapshot = {
      ...buildSurplusWillingSnapshot(),
      binaryControl: { on: true },
      binaryControlObservation: {
        observedValue: true,
        capabilityId: 'onoff',
        observedAtMs: 1_000,
        observedCapabilityIds: ['onoff'],
      },
      measuredPowerKw: 0.7,
    } as unknown as TargetDeviceSnapshot & EvObservedProbe;

    const result = toPlanDevice(ctx, withDeviceConfiguration(snapshot));

    expect('binaryControl' in result).toBe(false);
    expect('binaryControlObservation' in result).toBe(false);
    expect('measuredPowerKw' in result).toBe(false);
    // The producer-resolved answers survive in their place.
    expect('currentOn' in result && result.currentOn).toBe(true);
    expect(result.currentState).toBe('on');
    expect('currentDrawKw' in result && result.currentDrawKw).toBe(0.7);
  });
});
