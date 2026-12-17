import type { TemperatureHoldsByDevice } from '../../packages/planner-types/src/temperatureSetpoints';
import type { ModePreparationPlanDevice } from '../../packages/contracts/src/schedules';
import type { PlanInputDevice, TemperaturePlanInputKind } from '../../packages/planner-types/src/planInputDevice';
import type { PreparedModeTarget } from '../../packages/planner-types/src/temperatureSetpoints';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import { isTemperatureControlDevice } from '../../packages/shared-domain/src/temperatureDeviceKind';
import {
  getPrimaryTargetCapability, normalizeTargetCapabilityValue,
} from '../../packages/shared-domain/src/targetCapabilities';
import { setpointAddsDemand } from './setpointDemand';

import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationOccurrence, type ModePreparationRead,
  type ModePreparationChainRead, type ModePreparationReadiness,
} from '../ports/modePreparation';

const isTemperatureDevice = (device: PlanInputDevice): device is PlanInputDevice & TemperaturePlanInputKind => (
  isTemperatureControlDevice(device)
);

type PreparationLeadDevice = Omit<PlanInputDevice, 'priority'>;

export type ModePreparationReads = {
  occurrence(): ModePreparationRead;
  readChain?(): ModePreparationChainRead;
  readDevice(deviceId: string): PreparationLeadDevice | undefined;
  readPreviewDevices(): readonly PreparationLeadDevice[];
  usesFixedStart(device: PreparationLeadDevice): boolean;
  nowMs(): number;
  currentMode(): string;
  modeTargets(): Readonly<Record<string, Readonly<Record<string, number>>>>;
  thermalDirection(deviceId: string): ThermalDirection;
  canSetTemperature(deviceId: string): boolean;
  temporaryTemperatureC(deviceId: string): number | null;
  hasManualTemperatureHold(deviceId: string): boolean;
  smartTaskState(deviceId: string): 'open' | 'none' | 'unavailable';
  leadMs(device: PreparationLeadDevice, fromC: number, targetC: number, nowMs: number): number;
};

type PreparationLink = ModePreparationOccurrence & { prepare: boolean };
type PreparationCandidate = {
  occurrence: ModePreparationOccurrence;
  currentMode: string;
  fromC: number;
  milestoneC: number;
  carryC: number;
};
type StartedPreparation = PreparationCandidate & { smartTaskState: 'open' | 'none' };

const sameOccurrence = (a: ModePreparationOccurrence, b: ModePreparationOccurrence): boolean => (
  a.scheduleId === b.scheduleId && a.atMs === b.atMs && a.mode === b.mode
);

const asPreparationTarget = ({ occurrence, carryC }: PreparationCandidate): PreparedModeTarget => (
  { ...occurrence, targetC: carryC }
);

export class ModePreparationResolver {
  private readonly started = new Map<string, StartedPreparation>();
  constructor(private readonly reads: ModePreparationReads) {}

  getPreparedModeTargets = (
    devices: readonly PlanInputDevice[], holds: TemperatureHoldsByDevice,
  ): ReadonlyMap<string, PreparedModeTarget> => {
    const links = this.readLinks();
    const currentMode = this.reads.currentMode();
    const now = this.reads.nowMs();
    const targets = this.reads.modeTargets();
    this.pruneStarted(links, currentMode, now);
    const prepared = new Map<string, PreparedModeTarget>();
    for (const device of devices) {
      const candidate = this.candidate(device, currentMode, targets, links);
      if (!candidate) continue;
      const started = this.startedFor(device.id, candidate);
      const hold = holds.get(device.id)?.kind;
      if (this.preparationBlocker(device.id, started, hold) !== 'none') continue;
      // Keep the accepted standing target through the scheduler's handoff.
      if (!started && (now >= candidate.occurrence.atMs || now < this.startAt(device, candidate))) continue;
      this.started.set(device.id, { ...candidate, smartTaskState: 'none' });
      prepared.set(device.id, asPreparationTarget(candidate));
    }
    return prepared;
  };

  readPreparedTemperatureC = (deviceId: string): number | null => {
    if (!this.started.has(deviceId)) return null;
    const device = this.reads.readDevice(deviceId);
    if (!device) return null;
    const candidate = this.candidate(device, this.reads.currentMode(), this.reads.modeTargets(), this.readLinks());
    if (!candidate) return null;
    const started = this.startedFor(deviceId, candidate);
    if (!started || this.preparationBlocker(deviceId, started, this.readTemperatureHold(deviceId)) !== 'none') {
      return null;
    }
    return candidate.carryC;
  };

  /** Estimate the next occurrence without marking a device as having started. */
  preview = (occurrence: ModePreparationOccurrence): ModePreparationPlanDevice[] => {
    const currentMode = this.reads.currentMode();
    const targets = this.reads.modeTargets();
    const read = this.readLinks();
    const links = read !== 'unavailable' && read.some((link) => sameOccurrence(link, occurrence))
      ? read : [{ ...occurrence, prepare: true }];
    const now = this.reads.nowMs();
    return this.reads.readPreviewDevices().flatMap((device): ModePreparationPlanDevice[] => {
      const candidate = this.candidate(device, currentMode, targets, links);
      if (!candidate || !sameOccurrence(candidate.occurrence, occurrence)) return [];
      const row = { deviceId: device.id, name: device.name, fromC: candidate.fromC, targetC: candidate.milestoneC };
      const started = this.startedFor(device.id, candidate);
      const blocker = this.preparationBlocker(device.id, started, this.readTemperatureHold(device.id));
      if (blocker !== 'none') return [{ ...row, state: blocker }];
      if (started) return [{ ...row, state: 'preparing' }];
      const startAtMs = this.startAt(device, candidate);
      return startAtMs <= now ? [{ ...row, state: 'waiting_to_start' }] : [{ ...row, state: 'estimated', startAtMs }];
    });
  };

  private readLinks(): readonly PreparationLink[] | 'unavailable' {
    if (this.reads.readChain) return this.reads.readChain();
    const occurrence = this.reads.occurrence();
    if (occurrence === 'unavailable') return occurrence;
    return occurrence ? [{ ...occurrence, prepare: true }] : [];
  }

  private startedFor(deviceId: string, candidate: PreparationCandidate): StartedPreparation | undefined {
    const started = this.started.get(deviceId);
    return started?.currentMode === candidate.currentMode && sameOccurrence(started.occurrence, candidate.occurrence)
      ? started : undefined;
  }

  private pruneStarted(links: readonly PreparationLink[] | 'unavailable', currentMode: string, now: number): void {
    for (const [deviceId, started] of this.started) {
      const valid = links === 'unavailable'
        ? this.canRetainStarted(started, currentMode, now)
        : started.currentMode === currentMode && links.some((link) => sameOccurrence(link, started.occurrence));
      if (!valid) this.started.delete(deviceId);
    }
  }

  private canRetainStarted(started: StartedPreparation, currentMode: string, now: number): boolean {
    const remainingMs = started.occurrence.atMs - now;
    return started.currentMode === currentMode && remainingMs <= MAX_MODE_PREPARATION_LEAD_MS
      && remainingMs > -SCHEDULE_CATCH_UP_MS;
  }

  private canPrepare(device: PreparationLeadDevice): boolean {
    return isTemperatureControlDevice(device) && device.control.commandAuthority && device.control.managed
      && !device.externalOffHoldActive && this.reads.thermalDirection(device.id) === 'heating'
      && this.reads.usesFixedStart(device) && this.reads.canSetTemperature(device.id);
  }

  private candidate(
    device: PreparationLeadDevice,
    currentMode: string,
    targets: ReturnType<ModePreparationReads['modeTargets']>,
    links: readonly PreparationLink[] | 'unavailable',
  ): PreparationCandidate | undefined {
    const currentC = targets[currentMode]?.[device.id];
    if (currentC === undefined || !this.canPrepare(device)) return undefined;
    if (links === 'unavailable') {
      const prior = this.started.get(device.id);
      return prior && this.canRetainStarted(prior, currentMode, this.reads.nowMs()) ? prior : undefined;
    }
    const target = getPrimaryTargetCapability(device.targets);
    const fromC = normalizeTargetCapabilityValue({ target, value: currentC });
    let minimumC = fromC;
    let first: { occurrence: ModePreparationOccurrence; milestoneC: number } | undefined;
    let carryC = fromC;
    for (const link of links) {
      const saved = targets[link.mode]?.[device.id];
      if (saved === undefined) break;
      const nextC = normalizeTargetCapabilityValue({ target, value: saved });
      if (link.prepare && setpointAddsDemand('heating', minimumC, nextC)) {
        first ??= { occurrence: link, milestoneC: nextC };
        carryC = Math.max(carryC, nextC);
      }
      minimumC = Math.min(minimumC, nextC);
    }
    return first && setpointAddsDemand('heating', fromC, carryC) ? { ...first, currentMode, fromC, carryC } : undefined;
  }

  private startAt(device: PreparationLeadDevice, candidate: PreparationCandidate): number {
    return candidate.occurrence.atMs - this.reads.leadMs(device, candidate.fromC, candidate.carryC, this.reads.nowMs());
  }

  readTemperatureHold = (deviceId: string): 'override' | 'manual_temperature_hold' | undefined => {
    if (this.reads.temporaryTemperatureC(deviceId) !== null) return 'override';
    return this.reads.hasManualTemperatureHold(deviceId) ? 'manual_temperature_hold' : undefined;
  };

  private preparationBlocker(
    deviceId: string, started: StartedPreparation | undefined,
    hold: ReturnType<ModePreparationResolver['readTemperatureHold']>,
  ): 'override' | 'manual_temperature_hold' | 'smart_task' | 'unavailable' | 'none' {
    if (hold !== undefined) return hold;
    const task = this.reads.smartTaskState(deviceId);
    // A failed read preserves a started device's last accepted state for this window.
    const state = task === 'unavailable' ? started?.smartTaskState ?? task : task;
    if (task !== 'unavailable' && started) this.started.set(deviceId, { ...started, smartTaskState: task });
    return state === 'open' ? 'smart_task' : state;
  }

  readiness(devices: readonly PlanInputDevice[], occurrence: ModePreparationOccurrence): ModePreparationReadiness {
    const currentMode = this.reads.currentMode();
    const targets = this.reads.modeTargets();
    const links = this.readLinks();
    let ready = 0;
    let total = 0;
    for (const device of devices) {
      const started = this.started.get(device.id);
      if (!started || started.currentMode !== currentMode || !sameOccurrence(started.occurrence, occurrence)) continue;
      const candidate = this.candidate(device, currentMode, targets, links);
      if (!candidate || !sameOccurrence(candidate.occurrence, occurrence)
        || this.preparationBlocker(device.id, started, this.readTemperatureHold(device.id)) !== 'none') continue;
      total += 1;
      if (isTemperatureDevice(device) && device.currentTemperature >= candidate.milestoneC - 0.5) ready += 1;
    }
    return { ready, total };
  }

  result(devices: readonly PlanInputDevice[], occurrence: ModePreparationOccurrence): string {
    const { ready, total } = this.readiness(devices, occurrence);
    if (total === 0) return '';
    if (total === 1) return ready ? 'The device was ready.' : 'The device was below its target.';
    return `${ready} of ${total} devices were ready.`;
  }
}
