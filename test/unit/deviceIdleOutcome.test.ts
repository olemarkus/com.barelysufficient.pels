import { vi } from 'vitest';
import type { TaskDeliveryEvidence } from '../../packages/contracts/src/taskDelivery';
import { hasConfirmedDeadlineIdle, reconcileIdleAtDeadline } from '../../lib/objectives/deferredObjectives/deviceIdleOutcome';
import { resolveTaskOutcome } from '../../lib/objectives/deferredObjectives/taskCompletion';
import type { InProgressRecord } from '../../lib/objectives/deferredObjectives/planHistoryInProgressState';
import { partialDouble } from '../helpers/partialDouble';

const HOUR_MS = 3_600_000;

const accepted: TaskDeliveryEvidence = {
  energyIdle: { kind: 'accepted' },
  nonDelivery: { kind: 'confirmed', sinceMs: 0 },
  explanation: {
    kind: 'recorded',
    primary: { kind: 'blocked', cause: 'device_not_accepting' },
    intervals: [],
    contributors: [],
  },
};

const run = (overrides: Partial<InProgressRecord> = {}): InProgressRecord => partialDouble<InProgressRecord>({
  deviceId: 'relay',
  objectiveKind: 'energy',
  targetValue: 10,
  finalProgressValue: 3,
  finalProgressDirection: 'increasing',
  satisfied: false,
  startedAtMs: 0,
  deadlineAtMs: 8 * HOUR_MS,
  deliveryEvidence: accepted,
  ...overrides,
});

const isDeviceIdleOutcome = (record: InProgressRecord): boolean => (
  resolveTaskOutcome(record, 'deadline_passed', hasConfirmedDeadlineIdle(record)) === 'device_idle'
);

describe('energy task device-idle outcome', () => {
  it('ends a short run whose device stopped taking power while permitted as device idle', () => {
    expect(isDeviceIdleOutcome(run())).toBe(true);
  });

  it('does not let earlier holds or a large shortfall turn a cut-out into a miss', () => {
    const heldEarlier: TaskDeliveryEvidence = {
      ...accepted,
      explanation: {
        kind: 'recorded',
        primary: { kind: 'clear' },
        contributors: ['uncontrolled', 'capacity_limited', 'device_not_accepting'],
        intervals: [
          { cause: 'uncontrolled', fromMs: 0, toMs: 30_000 },
          { cause: 'capacity_limited', fromMs: HOUR_MS, toMs: 2 * HOUR_MS },
          { cause: 'device_not_accepting', fromMs: 2 * HOUR_MS, toMs: 5 * HOUR_MS },
        ],
      },
    };
    expect(isDeviceIdleOutcome(run({ deliveryEvidence: heldEarlier, finalProgressValue: 0.5 }))).toBe(true);
  });

  it('leaves a run without an accepted stop at the deadline as a miss', () => {
    expect(isDeviceIdleOutcome(run({ deliveryEvidence: { ...accepted, energyIdle: { kind: 'uncertain' } } })))
      .toBe(false);
    expect(isDeviceIdleOutcome(run({
      deliveryEvidence: { ...accepted, energyIdle: { kind: 'recovering', startedKWh: 3, previouslyAccepted: true } },
    }))).toBe(false);
    expect(isDeviceIdleOutcome(run({ deliveryEvidence: { ...accepted, energyIdle: undefined } }))).toBe(false);
  });

  it('applies only to unfinished runs with a known final reading', () => {
    expect(isDeviceIdleOutcome(run({ finalProgressValue: 10 }))).toBe(false);
    expect(isDeviceIdleOutcome(run({ finalProgressValue: null }))).toBe(false);
  });

  // The device's own stop at the deadline ends idle whatever the goal: a car at
  // its limit, not only an energy relay.
  it('ends a run the device itself stopped short of its target as idle, for any goal', () => {
    const stopped = { deviceStopped: true, deliveryEvidence: { ...accepted, energyIdle: { kind: 'uncertain' } } } as const;
    expect(isDeviceIdleOutcome(run({ ...stopped, objectiveKind: 'ev_soc', targetValue: 80, finalProgressValue: 70 })))
      .toBe(true);
    expect(isDeviceIdleOutcome(run({ ...stopped, deviceStopped: false }))).toBe(false);
    const record = run({ ...stopped, objectiveKind: 'ev_soc', targetValue: 80, finalProgressValue: 70 });
    expect(reconcileIdleAtDeadline(record, record.deadlineAtMs, () => 3).deviceStopped).toBe(false);
  });

  it('uses the device reading at the deadline to invalidate a retained idle verdict', () => {
    const record = run();
    const drawAtDeadline = vi.fn(() => 2);
    expect(isDeviceIdleOutcome(reconcileIdleAtDeadline(record, record.deadlineAtMs, drawAtDeadline))).toBe(false);
    expect(drawAtDeadline).toHaveBeenCalledWith('relay', record.deadlineAtMs);
    expect(isDeviceIdleOutcome(reconcileIdleAtDeadline(record, record.deadlineAtMs, () => 0))).toBe(true);
  });

  it('needs a live reading at the deadline', () => {
    const record = run();
    expect(isDeviceIdleOutcome(reconcileIdleAtDeadline(record, record.deadlineAtMs, () => null))).toBe(false);
  });

  it('needs the run observed up to the deadline, not only before a lifecycle gap', () => {
    const record = run();
    const lastTickBeforeDeadline = record.deadlineAtMs - 30_000;
    expect(isDeviceIdleOutcome(reconcileIdleAtDeadline(record, lastTickBeforeDeadline, () => 0))).toBe(true);
    const lastSeenAnHourBefore = record.deadlineAtMs - HOUR_MS;
    expect(isDeviceIdleOutcome(reconcileIdleAtDeadline(record, lastSeenAnHourBefore, () => 0))).toBe(false);
  });
});
