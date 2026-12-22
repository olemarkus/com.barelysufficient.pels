/** Maintain cumulative energy credits for each accepted goal window across restarts. */
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeliveredEnergyReader, LegacyEnergyCredit,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import { TaskDeliveryTracker, type TaskDeliveryStore } from './taskDeliveryTracker';
import { goalRunFor } from './goalRun';
import type { StoredObjectiveEntry } from './goalIdentity';
import {
  DeviceDelivery, clipDeviceDelivery, deliveredEnergyKWh, deliveryCreditKey,
  type DeviceDeliveryInterval, type DeviceDeliveryIntervals, type DeviceDraw, type DrawCoverageReader,
  type TaskDeliveryIntervals,
} from './deviceDelivery';

const logger = getLogger('deferred-objectives/energy-delivery');

const PERSIST_INTERVAL_MS = 5 * 60 * 1000;

export type EnergyDeliveryRun = {
  deviceId: string;
  deadlineAtMs: number;
  startedAtMs: number;
  deliveredKWh: number;
  goalId?: string;
  creditedThroughMs?: number;
};

/** The runs' rows in the userdata database. Both calls throw only on I/O. */
export type EnergyDeliveryStore = {
  read(): EnergyDeliveryRun[];
  write(runs: readonly EnergyDeliveryRun[]): void;
};

type GoalWindow = {
  deviceId: string;
  deadlineAtMs: number;
  goalId?: string;
  startedAtMs?: number;
  legacyEnergyCredit?: LegacyEnergyCredit;
};

export function energyDeliveryRunKey(goal: GoalWindow): string {
  return goal.goalId === undefined
    ? `${goal.deviceId}|${goal.deadlineAtMs}`
    : JSON.stringify([goal.deviceId, goal.goalId, goal.startedAtMs, goal.deadlineAtMs]);
}

export type { DeliveredEnergyReader };
type DeliveryIdentity = Parameters<DeliveredEnergyReader>[2];

function goalWindow(deviceId: string, entry: StoredObjectiveEntry): GoalWindow {
  return deliveryWindow(deviceId, entry.deadlineAtMs, entry.goalIdentity);
}

function deliveryWindow(deviceId: string, deadlineAtMs: number, identity: DeliveryIdentity): GoalWindow {
  if (identity === undefined) return { deviceId, deadlineAtMs };
  const { id: goalId, startsAtMs: startedAtMs, legacyEnergyCredit } = identity;
  return { deviceId, deadlineAtMs, goalId, startedAtMs, legacyEnergyCredit };
}

function canImportLegacyRun(goal: GoalWindow, run: EnergyDeliveryRun): boolean {
  if (goal.startedAtMs === undefined || run.startedAtMs >= run.deadlineAtMs) return false;
  if (goal.legacyEnergyCredit === undefined) return goal.startedAtMs <= run.startedAtMs;
  return goal.legacyEnergyCredit.kind === 'verified'
    && run.startedAtMs === goal.legacyEnergyCredit.startedAtMs
    && (run.creditedThroughMs === undefined || run.creditedThroughMs <= goal.startedAtMs);
}

function latestCredit(first: EnergyDeliveryRun | undefined, second: EnergyDeliveryRun | undefined): number | undefined {
  const a = first?.creditedThroughMs;
  const b = second?.creditedThroughMs;
  if (a === undefined || b === undefined) return a ?? b;
  return Math.max(a, b);
}

export class EnergyTaskDeliveryTracker {
  readonly deliveryEvidence: TaskDeliveryTracker;

  private runs = new Map<string, EnergyDeliveryRun>();

  readonly deviceDelivery: DeviceDelivery;

  private loaded = false;

  // One load attempt per lifecycle tick while the store is unreadable, and one
  // warning per outage: readers call `loadIfNeeded` on every plan cycle.
  private loadAttemptedThisTick = false;

  private loadFailureLogged = false;

  // One error per write outage: a failed write is retried every tick.
  private persistFailureLogged = false;

  private dirty = false;

  // A run opened or closed: written on this tick, not on the interval.
  private runsChanged = false;

  private lastPersistAtMs: number | null = null;

  constructor(
    private readonly store: EnergyDeliveryStore,
    coversDrawSince: DrawCoverageReader,
    allowsMeteredDraw?: () => boolean,
    private readonly deliveryStore?: TaskDeliveryStore,
  ) {
    this.deliveryEvidence = new TaskDeliveryTracker(() => this.loadIfNeeded());
    this.deviceDelivery = new DeviceDelivery(coversDrawSince, allowsMeteredDraw);
  }

  /**
   * Energy fed so far. A task with no run yet has fed nothing: it was created
   * after the last tick, and the next tick opens its run at 0.
   *
   * Loads the stored runs first: the plan cycle and the settings UI can read
   * before the lifecycle clock's first tick after a restart, and reading an
   * unloaded tracker as "nothing fed" would re-feed a night's energy.
   */
  readonly getDeliveredKWh: DeliveredEnergyReader = (id, deadline, identity) => (
    this.readRun(id, deadline, identity)?.deliveredKWh ?? 0
  );

  /** Completion at a user write includes the current covered part of the lifecycle span. */
  readEndingEnergy(
    deviceId: string, deadlineAtMs: number, identity: DeliveryIdentity, nowMs: number,
  ): number {
    const run = this.readRun(deviceId, deadlineAtMs, identity);
    if (!run) return 0;
    const credit = this.resolveCredit(run, this.deviceDelivery.heldInterval(deviceId, nowMs), identity?.startsAtMs);
    return run.deliveredKWh + (credit ? deliveredEnergyKWh(credit) : 0);
  }

  /** Close the old goal's covered span and keep its checkpoint through a target edit. */
  closeEnergySpan(deviceId: string, ending: StoredObjectiveEntry, nowMs: number): DeviceDeliveryInterval | undefined {
    const { goalIdentity } = ending;
    const run = this.readRun(deviceId, ending.deadlineAtMs, goalIdentity);
    if (!run) return undefined;
    const credit = this.resolveCredit(run, this.deviceDelivery.heldInterval(deviceId, nowMs), goalIdentity?.startsAtMs);
    if (credit) {
      const endingRun = this.bindLegacyRun(run, goalIdentity);
      this.bookCredit(energyDeliveryRunKey(endingRun), endingRun, credit);
      this.flushIfDirty();
    }
    return credit;
  }

  private bindLegacyRun(run: EnergyDeliveryRun, identity: DeliveryIdentity): EnergyDeliveryRun {
    if (run.goalId !== undefined || identity === undefined) return run;
    this.runs.delete(energyDeliveryRunKey(run));
    this.runsChanged = true;
    return { ...run, goalId: identity.id, startedAtMs: identity.startsAtMs };
  }

  private readRun(deviceId: string, deadlineAtMs: number, identity: DeliveryIdentity): EnergyDeliveryRun | undefined {
    this.loadIfNeeded();
    const legacy = { deviceId, deadlineAtMs };
    const old = this.runs.get(energyDeliveryRunKey(legacy));
    if (identity === undefined) return old;
    const goal = deliveryWindow(deviceId, deadlineAtMs, identity);
    return this.runs.get(energyDeliveryRunKey(goal)) ?? (old && canImportLegacyRun(goal, old) ? old : undefined);
  }

  observe(
    devices: readonly DeviceDraw[],
    settings: DeferredObjectiveRoster,
    nowMs: number,
    preparationGoals?: ReadonlyMap<string, readonly StoredObjectiveEntry[]>,
  ): TaskDeliveryIntervals {
    this.loadAttemptedThisTick = false;
    this.loadIfNeeded();
    const entries: [string, StoredObjectiveEntry][] = Object.entries(settings.objectivesByDeviceId);
    if (preparationGoals) {
      for (const [deviceId, goals] of preparationGoals) {
        for (const goal of goals) entries.push([deviceId, goal]);
      }
    }
    const devicesWithGoals = new Set(entries.filter(([, entry]) => entry.enabled).map(([id]) => id));
    const goals = entries.flatMap(([id, entry]) => (
      entry.enabled && entry.kind === 'energy' ? [goalWindow(id, entry)] : []
    ));
    this.deliveryEvidence.retainGoals(entries.flatMap(([deviceId, entry]: [string, StoredObjectiveEntry]) => (
      entry.enabled ? [{ deviceId, deadlineAtMs: entry.deadlineAtMs, preparation: entry.preparation,
        identity: entry.goalIdentity, run: goalRunFor(entry) }] : []
    )), preparationGoals !== undefined);
    const intervals = this.deviceDelivery.observe(devices.filter(({ id }) => devicesWithGoals.has(id)), nowMs);
    return this.creditIntervals(goals, intervals, nowMs);
  }

  /** Apply each accepted device span independently to every goal it overlaps. */
  creditIntervals(
    goals: readonly GoalWindow[], intervals: DeviceDeliveryIntervals, nowMs: number,
  ): TaskDeliveryIntervals {
    this.loadIfNeeded();
    const activeKeys = this.openRuns(goals, nowMs);
    const credits = this.bookDraw(intervals, activeKeys);
    this.dropEndedRuns(activeKeys, nowMs);
    if (this.runsChanged || this.lastPersistAtMs === null || nowMs - this.lastPersistAtMs >= PERSIST_INTERVAL_MS) {
      if (this.flushIfDirty()) this.lastPersistAtMs = nowMs;
    }
    return new Map([...intervals].map(([deviceId, interval]) => [
      deviceId, { ...interval, credits: credits.get(deviceId) },
    ]));
  }

  flushEvidenceIfChanged(): void {
    if (this.deliveryEvidence.needsCheckpoint) this.flushIfDirty();
  }

  /** Write what changed now. Returns whether the store holds the current runs. */
  flushIfDirty(): boolean {
    // Until the stored runs have been read, a write would replace them with an
    // empty or partial set — the restart that most needs them is the one that
    // would lose them. Persistence stays closed until a read succeeds.
    if (!this.loaded) return false;
    try {
      if (this.dirty) this.store.write([...this.runs.values()]);
      if (this.deliveryStore) this.deliveryStore.write(this.deliveryEvidence.snapshot());
      this.deliveryEvidence.acknowledgeCheckpoint();
      this.dirty = false;
      this.runsChanged = false;
      if (this.persistFailureLogged) {
        logger.info({ event: 'energy_task_delivery_persist_recovered' });
        this.persistFailureLogged = false;
      }
      return true;
    } catch (error) {
      if (!this.persistFailureLogged) {
        logger.error({ event: 'energy_task_delivery_persist_failed', err: normalizeError(error) });
        this.persistFailureLogged = true;
      }
      return false;
    }
  }

  private loadIfNeeded(): void {
    if (this.loaded || this.loadAttemptedThisTick) return;
    this.loadAttemptedThisTick = true;
    let stored: EnergyDeliveryRun[];
    try {
      stored = this.store.read();
      this.deliveryEvidence.restore(this.deliveryStore?.read() ?? []);
    } catch (error) {
      if (!this.loadFailureLogged) {
        logger.warn({ event: 'energy_task_delivery_load_unavailable', err: normalizeError(error) });
        this.loadFailureLogged = true;
      }
      return;
    }
    if (this.loadFailureLogged) {
      logger.info({ event: 'energy_task_delivery_load_recovered' });
      this.loadFailureLogged = false;
    }
    // A run booked in memory while the store was unreadable was opened after
    // this process started, so it counted only energy since then; the stored
    // copy counted only energy before. Both are real and they do not overlap.
    for (const run of stored) {
      const key = energyDeliveryRunKey(run);
      const held = this.runs.get(key);
      this.runs.set(key, held === undefined ? run : {
        deviceId: run.deviceId, deadlineAtMs: run.deadlineAtMs, goalId: run.goalId,
        startedAtMs: Math.min(run.startedAtMs, held.startedAtMs),
        deliveredKWh: run.deliveredKWh + held.deliveredKWh,
        creditedThroughMs: latestCredit(run, held),
      });
      if (held !== undefined) {
        this.dirty = true;
        this.runsChanged = true;
      }
    }
    this.loaded = true;
  }

  private openRuns(goals: readonly GoalWindow[], nowMs: number): Set<string> {
    const activeKeys = new Set<string>();
    const candidates = new Map<string, number>();
    for (const { deviceId, deadlineAtMs } of goals) {
      const key = energyDeliveryRunKey({ deviceId, deadlineAtMs });
      candidates.set(key, (candidates.get(key) ?? 0) + 1);
    }
    for (const goal of goals) {
      const key = energyDeliveryRunKey(goal);
      activeKeys.add(key);
      const { deviceId, deadlineAtMs, goalId, startedAtMs = nowMs } = goal;
      const legacyKey = energyDeliveryRunKey({ deviceId, deadlineAtMs });
      const imported = candidates.get(legacyKey) === 1 ? this.takeCompatibleLegacyRun(goal, legacyKey) : undefined;
      const current = this.runs.get(key);
      if (current && !imported) continue;
      const creditedThroughMs = latestCredit(current, imported);
      this.runs.set(key, {
        deviceId, deadlineAtMs, startedAtMs, goalId,
        deliveredKWh: (current?.deliveredKWh ?? 0) + (imported?.deliveredKWh ?? 0),
        creditedThroughMs: creditedThroughMs === undefined ? undefined : Math.max(startedAtMs, creditedThroughMs),
      });
      this.dirty = true;
      this.runsChanged = true;
      logger.info({ event: 'energy_task_delivery_run_opened', deviceId, deadlineAtMs });
    }
    return activeKeys;
  }

  private takeCompatibleLegacyRun(goal: GoalWindow, key: string): EnergyDeliveryRun | undefined {
    if (goal.goalId === undefined) return undefined;
    const run = this.runs.get(key);
    if (!run || !canImportLegacyRun(goal, run)) return undefined;
    this.runs.delete(key);
    return run;
  }

  // A run ends when its deadline has passed and its task is gone. A task
  // missing from one roster read (a settings read that came back without the
  // objective keys) keeps its run: dropping it would restart the count at 0 on
  // the next good read and re-feed energy already delivered. A task removed
  // for good leaves its run until the deadline, which a task re-created for
  // the same deadline then resumes.
  private dropEndedRuns(activeKeys: ReadonlySet<string>, nowMs: number): void {
    for (const [key, run] of this.runs) {
      if (activeKeys.has(key) || run.deadlineAtMs > nowMs) continue;
      this.runs.delete(key);
      this.dirty = true;
      this.runsChanged = true;
      logger.info({
        event: 'energy_task_delivery_run_closed',
        deviceId: run.deviceId,
        deadlineAtMs: run.deadlineAtMs,
        deliveredKWh: run.deliveredKWh,
      });
    }
  }

  private resolveCredit(
    run: EnergyDeliveryRun, span: DeviceDeliveryInterval | undefined, goalStartMs = run.startedAtMs,
  ) {
    if (!span?.creditable) return undefined;
    return clipDeviceDelivery(span, {
      startsAtMs: Math.max(goalStartMs, run.creditedThroughMs ?? run.startedAtMs), endsAtMs: run.deadlineAtMs,
    });
  }

  private bookCredit(key: string, run: EnergyDeliveryRun, credit: DeviceDeliveryInterval): void {
    this.runs.set(key, {
      ...run,
      deliveredKWh: run.deliveredKWh + deliveredEnergyKWh(credit), creditedThroughMs: credit.endsAtMs,
    });
    this.dirty = true;
  }

  private bookDraw(
    intervals: DeviceDeliveryIntervals, activeKeys: ReadonlySet<string>,
  ): Map<string, Map<string, DeviceDeliveryInterval>> {
    const credits = new Map<string, Map<string, DeviceDeliveryInterval>>();
    for (const [key, run] of this.runs) {
      if (!activeKeys.has(key)) continue;
      const credit = this.resolveCredit(run, intervals.get(run.deviceId));
      if (!credit) continue;
      const forDevice = credits.get(run.deviceId) ?? new Map<string, DeviceDeliveryInterval>();
      forDevice.set(deliveryCreditKey(run.deadlineAtMs, run.goalId), credit);
      credits.set(run.deviceId, forDevice);
      this.bookCredit(key, run, credit);
    }
    return credits;
  }
}
