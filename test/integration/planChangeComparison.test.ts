import { planActionsEqual, planDetailsEqual } from '../../lib/plan/planChangeComparison';
import { PlanChangeTracker } from '../../lib/plan/planChangeTracker';
import { hasStorageDecision } from '../../lib/planContract/storageDecision';
import { isSteppedLoadDevice } from '../../lib/plan/planSteppedLoad';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import type { DevicePlan, DevicePlanDevice } from '../../lib/plan/planTypes';
import { buildComparableDeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import { fixtureDeviceReason, insufficientHeadroomFixtureReason } from '../utils/deviceReasonTestUtils';
import { buildPlanDevice, buildPlanMeta, steppedPlanDevice } from '../utils/planTestUtils';

// The JSON signatures the comparison replaced, kept as the oracle: for every
// variant below, the comparison must answer what string equality of these did.
const oracleActionSignature = (plan: DevicePlan): string => JSON.stringify([
  ...(plan.activeEvTask ? [{ activeEvTask: true }] : []),
  ...plan.devices.map((device) => ({
    id: device.id,
    controlKind: isSteppedLoadDevice(device) ? 'stepped_load' : undefined,
    plannedState: device.plannedState,
    plannedTarget: isTemperaturePlanDevice(device) ? device.plannedTarget : undefined,
    desiredStepId: device.desiredStepId,
    shedAction: device.shedAction,
    deferredReleaseIntent: device.deferredReleaseIntent,
    commandAuthority: device.control.commandAuthority,
    storageDecision: hasStorageDecision(device) ? device.storageDecision : undefined,
  })),
  ...plan.inverterDecisions.map((decision) => decision.kind === 'limit'
    ? { kind: decision.kind, deviceId: decision.deviceId, limitW: decision.limitW } : decision),
  ...plan.storageReleases.map((intent) => ({
    id: intent.deviceId, storageDecision: { kind: 'release', reason: intent.reason },
  })),
]);

const oracleDetailSignature = (plan: DevicePlan): string => JSON.stringify([
  ...plan.devices.map((d) => ({
    id: d.id,
    priority: d.priority,
    controlKind: isSteppedLoadDevice(d) ? 'stepped_load' : undefined,
    selectedStepId: isSteppedLoadDevice(d) ? d.selectedStepId : undefined,
    planningPowerKw: isSteppedLoadDevice(d) ? d.planningPowerKw : undefined,
    plannedTarget: isTemperaturePlanDevice(d) ? d.plannedTarget : undefined,
    currentTarget: isTemperaturePlanDevice(d) ? d.currentTarget : null,
    plannedState: d.plannedState,
    surplusAbsorbActive: d.surplusAbsorbActive === true,
    desiredStepId: d.desiredStepId,
    lastDesiredStepId: d.lastDesiredStepId,
    currentState: d.currentState,
    reason: buildComparableDeviceReason(d.reason),
    manualTemperatureHold: d.manualTemperatureHold,
    modePreparation: d.modePreparation,
    shedAction: d.shedAction,
    commandAuthority: d.control.commandAuthority,
    stepCommandStatus: d.stepCommandStatus ?? null,
    pendingTargetDesired: d.pendingTargetCommand?.desired ?? null,
    pendingTargetRetryCount: d.pendingTargetCommand?.retryCount ?? null,
    pendingTargetNextRetryAtMs: d.pendingTargetCommand?.nextRetryAtMs ?? null,
    pendingTargetStatus: d.pendingTargetCommand?.status ?? null,
    storageDecision: hasStorageDecision(d) ? d.storageDecision : null,
    storageHold: d.storageHold,
  })),
  ...plan.storageReleases,
]);

const heater = buildPlanDevice({
  id: 'heater', name: 'Heater', deviceType: 'temperature', currentTarget: 21, currentTemperature: 20,
  plannedTarget: 15, plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15, priority: 1,
  reason: insufficientHeadroomFixtureReason({ needKw: 1, availableKw: 0.2 }),
});
const waterHeater = steppedPlanDevice({ id: 'water', name: 'Water heater', priority: 2 });
const relay = buildPlanDevice({ id: 'relay', name: 'Relay', priority: 3, reason: fixtureDeviceReason('keep')! });

// Only the fields the comparison reads; a real limit also carries its binding and observation.
const inverterLimit = (limitW: number): DevicePlan['inverterDecisions'][number] => (
  { kind: 'limit', deviceId: 'pv', limitW } as unknown as DevicePlan['inverterDecisions'][number]
);

const basePlan: DevicePlan = {
  meta: buildPlanMeta(),
  devices: [heater, waterHeater, relay],
  chargingPhaseDecisions: [],
  inverterDecisions: [inverterLimit(3000)],
  storageReleases: [],
};

// Loose on purpose: a variant may set any plan-device field, including nested
// shapes the fixtures do not build.
const withDevice = (index: number, change: Record<string, unknown>): DevicePlan => ({
  ...basePlan,
  devices: basePlan.devices.map((device, at) => (
    at === index ? { ...device, ...change } as unknown as DevicePlanDevice : device
  )),
});

const variants: [string, DevicePlan][] = [
  ['an identical copy', structuredClone(basePlan)],
  ['the planned state', withDevice(2, { plannedState: 'shed' })],
  ['the planned setpoint', withDevice(0, { plannedTarget: 16 })],
  ['the observed setpoint', withDevice(0, { currentTarget: 22 })],
  ['the desired step', withDevice(1, { desiredStepId: 'low' })],
  ['the last desired step', withDevice(1, { lastDesiredStepId: 'low' })],
  ['the selected step', withDevice(1, { selectedStepId: 'low' })],
  ['the planning power', withDevice(1, { planningPowerKw: 0.5 })],
  ['the shed action', withDevice(2, { shedAction: 'set_step' })],
  ['the release intent', withDevice(2, { deferredReleaseIntent: { kind: 'shed_release', posture: { kind: 'binary_off' } } })],
  ['an explicitly undefined release intent', withDevice(2, { deferredReleaseIntent: undefined })],
  ['the command authority', withDevice(2, { control: { ...relay.control, commandAuthority: !relay.control.commandAuthority } })],
  ['the priority', withDevice(2, { priority: 9 })],
  ['surplus absorb set false', withDevice(2, { surplusAbsorbActive: false })],
  ['surplus absorb set true', withDevice(2, { surplusAbsorbActive: true })],
  ['the observed state', withDevice(2, { currentState: 'off' })],
  ['the reason code', withDevice(2, { reason: fixtureDeviceReason('shed due to capacity')! })],
  ['the reason figures', withDevice(0, { reason: insufficientHeadroomFixtureReason({ needKw: 2, availableKw: 0.2 }) })],
  ['a manual hold', withDevice(0, { manualTemperatureHold: true })],
  ['a mode preparation', withDevice(0, { modePreparation: { mode: 'Morning' } })],
  ['the step command status', withDevice(1, { stepCommandStatus: 'pending' })],
  ['a pending target', withDevice(0, { pendingTargetCommand: { desired: 15, retryCount: 0, nextRetryAtMs: 5, status: 'waiting_confirmation' } })],
  ['a storage hold', withDevice(2, { storageHold: { kind: 'relief' } })],
  ['the name', withDevice(2, { name: 'Renamed relay' })],
  ['the measured draw', withDevice(2, { currentDrawKw: 3.3 })],
  ['the target command', withDevice(0, { targetCommand: undefined })],
  ['the device order', { ...basePlan, devices: [waterHeater, heater, relay] }],
  ['a removed device', { ...basePlan, devices: [heater, waterHeater] }],
  ['an active EV task', { ...basePlan, activeEvTask: true } as DevicePlan],
  ['the inverter limit', { ...basePlan, inverterDecisions: [inverterLimit(2500)] }],
  ['an inverter release', { ...basePlan, inverterDecisions: [{ kind: 'release', deviceId: 'pv' }] }],
  ['a battery release', { ...basePlan, storageReleases: [{ deviceId: 'battery', reason: 'not_admissible' }] }],
];

describe('plan change comparison', () => {
  it.each(variants)('answers what the JSON signatures did for %s', (_label, variant) => {
    expect(planActionsEqual(basePlan, variant))
      .toBe(oracleActionSignature(basePlan) === oracleActionSignature(variant));
    expect(planActionsEqual(variant, basePlan))
      .toBe(oracleActionSignature(variant) === oracleActionSignature(basePlan));
    expect(planDetailsEqual(basePlan, variant))
      .toBe(oracleDetailSignature(basePlan) === oracleDetailSignature(variant));
  });

  it('distinguishes the variants it should', () => {
    // Guards the oracle comparison above against a variant set that never differs.
    expect(planActionsEqual(basePlan, withDevice(2, { plannedState: 'shed' }))).toBe(false);
    expect(planDetailsEqual(basePlan, withDevice(2, { currentState: 'off' }))).toBe(false);
    expect(planActionsEqual(basePlan, withDevice(2, { currentState: 'off' }))).toBe(true);
  });
});

describe('PlanChangeTracker', () => {
  it('reports the first build as changed and counts only builds that change the plan', () => {
    const tracker = new PlanChangeTracker();
    const first = tracker.track(basePlan);
    expect(first).toMatchObject({ actionChanged: true, detailChanged: true, metaChanged: true });

    const same = tracker.track(structuredClone(basePlan));
    expect(same).toMatchObject({ actionChanged: false, detailChanged: false, metaChanged: false });
    expect(same.changeGeneration).toBe(first.changeGeneration);

    const detailOnly = tracker.track(withDevice(2, { currentState: 'off' }));
    expect(detailOnly).toMatchObject({ actionChanged: false, detailChanged: true, metaChanged: false });
    expect(detailOnly.changeGeneration).toBe(first.changeGeneration + 1);

    const metaOnly = tracker.track({ ...withDevice(2, { currentState: 'off' }), meta: buildPlanMeta({ totalKw: 4.2 }) });
    expect(metaOnly).toMatchObject({ actionChanged: false, detailChanged: false, metaChanged: true });
    expect(metaOnly.changeGeneration).toBe(first.changeGeneration + 2);
  });

  it('reports a flip of the over-cap verdict even when every rounded figure stays the same', () => {
    // 2.5 kWh + 5.008 kW × 30 min = 5.004 kWh, past a 5 kWh hour; at 4.992 kW it
    // is 4.996 kWh. Draw and projection round to the same 5.0, so only the verdict
    // moves, and the settings UI is told.
    const tracker = new PlanChangeTracker();
    const at = (totalKw: number) => ({
      ...basePlan, meta: buildPlanMeta({ totalKw, usedKWh: 2.5, minutesRemaining: 30, hardCapLimitKw: 5 }),
    });
    tracker.track(at(5.008));
    expect(tracker.track(at(4.992))).toMatchObject({ actionChanged: false, detailChanged: false, metaChanged: true });
  });
});
