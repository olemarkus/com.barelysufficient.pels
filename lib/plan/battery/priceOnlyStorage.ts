import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type { BatteryPriceScheduleRead } from '../../../packages/contracts/src/batteryPriceSchedule';
import type { StorageDecision } from '../../planContract/storageDecision';
import type { PlanEngineState } from '../planState';
import type { DevicePlan, DevicePlanDevice, StorageHold } from '../planTypes';
import { hasStorageLeverInput } from './storageLadder';

type PriceOnlyDecision = Extract<StorageDecision, { kind: 'setpoint' | 'release' }>;

function decide(input: PlanInputDevice, nowMs: number, direction: number): PriceOnlyDecision | undefined {
  if (!hasStorageLeverInput(input)) return undefined;
  const { storage } = input;
  if (storage.handBackDeferred) return undefined;
  const release = (reason: Extract<PriceOnlyDecision, { kind: 'release' }>['reason']): PriceOnlyDecision | undefined =>
    storage.claimHeld ? { kind: 'release', reason } : undefined;
  if (storage.reading === 'missing') return release('input_missing');
  if (storage.verdict === 'sign_inverted' || storage.verdict === 'not_responding') return release(storage.verdict);
  if (!storage.admissible) return release('not_admissible');
  const schedule = storage.priceOnlySchedule;
  if (!schedule?.command || schedule.command.validUntilMs <= nowMs) return release('idle');
  const { command } = schedule;
  const setpointW = direction * command.setpointW < 0 ? 0 : command.setpointW;
  const force = setpointW !== 0 && schedule.state !== 'following_home';
  return { kind: 'setpoint', setpointW, stepW: storage.range.stepW, scheduleAuthority: schedule.authority,
    ...(force ? { validUntilMs: command.validUntilMs, trade: command.trade, bound: command.bound } : {}) };
}

function rank(state: BatteryPriceScheduleRead['state']): number {
  if (state === 'charging_for_target') return 0;
  if (state === 'discharging_for_trade') return 1;
  if (state === 'charging_for_trade') return 2;
  return 3;
}

function priceHold(input: PlanInputDevice, decision: PriceOnlyDecision | undefined): StorageHold | undefined {
  if (!hasStorageLeverInput(input) || input.storage.reading !== 'observed') return undefined;
  const schedule = input.storage.priceOnlySchedule;
  if (!schedule) return undefined;
  const controlled = decision?.kind === 'setpoint';
  const suppressed = controlled && decision.setpointW === 0 && Boolean(schedule.command?.setpointW);
  const state = suppressed ? 'holding' : schedule.state;
  return { kind: 'price_schedule', state, controlled };
}

export function buildPriceOnlyStoragePlan(devices: DevicePlanDevice[], inputs: PlanInputDevice[],
  state: PlanEngineState, nowMs: number): Pick<DevicePlan, 'devices' | 'storageReleases'> {
  let highest = { rank: Infinity, direction: 0 };
  for (const input of inputs) {
    if (!hasStorageLeverInput(input) || input.storage.reading !== 'observed') continue;
    const schedule = input.storage.priceOnlySchedule;
    if (!schedule?.command?.setpointW || rank(schedule.state) >= highest.rank) continue;
    highest = { rank: rank(schedule.state), direction: Math.sign(schedule.command.setpointW) };
  }
  const decisions = new Map<string, PriceOnlyDecision>();
  const holds = new Map<string, StorageHold>();
  for (const input of inputs) {
    const decision = decide(input, nowMs, highest.direction);
    if (decision) decisions.set(input.id, decision);
    const hold = priceHold(input, decision);
    if (hold) holds.set(input.id, hold);
  }
  for (const id of state.priceOnlyBatteryIds) {
    if (!inputs.some(input => input.id === id)) decisions.set(id, { kind: 'release', reason: 'input_missing' });
  }
  state.rememberPriceOnlyBatteries([...decisions].flatMap(([id, d]) => d.kind === 'setpoint' ? [id] : []));
  const displayed = new Set(devices.map(d => d.id));
  return {
    devices: devices.map(device => {
      const storageDecision = decisions.get(device.id);
      const storageHold = holds.get(device.id) ?? device.storageHold;
      return { ...device, storageHold, ...(storageDecision && { storageDecision }) };
    }),
    storageReleases: [...decisions].flatMap(([deviceId,d]) => d.kind === 'release' && !displayed.has(deviceId)
      ? [{ deviceId, reason: d.reason }] : []),
  };
}
