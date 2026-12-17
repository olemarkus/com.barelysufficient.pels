/** Maintain cumulative energy credits for each accepted goal window across restarts. */
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeliveredEnergyReader } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import { TaskDeliveryTracker } from './taskDeliveryTracker';
import type { StoredObjectiveEntry } from './goalIdentity';
import {
  DeviceDelivery, clipDeviceDelivery, deliveredEnergyKWh,
  type DeviceDeliveryIntervals, type DeviceDraw, type DrawCoverageReader,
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

type GoalWindow = { deviceId: string; deadlineAtMs: number; goalId?: string; startedAtMs?: number };

export function energyDeliveryRunKey(goal: GoalWindow): string {
  return goal.goalId === undefined
    ? `${goal.deviceId}|${goal.deadlineAtMs}`
    : JSON.stringify([goal.deviceId, goal.goalId, goal.startedAtMs, goal.deadlineAtMs]);
}

export type { DeliveredEnergyReader };

function goalWindow(deviceId: string, entry: StoredObjectiveEntry): GoalWindow {
  const { deadlineAtMs, goalIdentity } = entry;
  return goalIdentity === undefined ? { deviceId, deadlineAtMs }
    : { deviceId, deadlineAtMs, goalId: goalIdentity.id, startedAtMs: goalIdentity.startsAtMs };
}

function canImportLegacyRun(goal: GoalWindow, run: EnergyDeliveryRun): boolean {
  return goal.startedAtMs !== undefined && goal.startedAtMs <= run.startedAtMs && run.startedAtMs < run.deadlineAtMs;
}

function latestCredit(first: EnergyDeliveryRun | undefined, second: EnergyDeliveryRun | undefined): number | undefined {
  const a = first?.creditedThroughMs;
  const b = second?.creditedThroughMs;
  if (a === undefined || b === undefined) return a ?? b;
  return Math.max(a, b);
}

export class EnergyTaskDeliveryTracker {
  readonly deliveryEvidence = new TaskDeliveryTracker();

  private runs = new Map<string, EnergyDeliveryRun>();

  private observedGoals?: ReadonlyMap<string, GoalWindow>;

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
  ) {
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
  readonly getDeliveredKWh: DeliveredEnergyReader = (deviceId, deadlineAtMs, identity) => {
    this.loadIfNeeded();
    const legacy = { deviceId, deadlineAtMs };
    if (identity === undefined) return this.runs.get(energyDeliveryRunKey(legacy))?.deliveredKWh ?? 0;
    const goal = { ...legacy, goalId: identity.id, startedAtMs: identity.startsAtMs };
    const current = this.runs.get(energyDeliveryRunKey(goal));
    if (current) return current.deliveredKWh;
    const old = this.runs.get(energyDeliveryRunKey(legacy));
    return old && canImportLegacyRun(goal, old) ? old.deliveredKWh : 0;
  };

  readonly getActivePlanDeliveryKWh: DeliveredEnergyReader = (deviceId, deadlineAtMs) => {
    if (this.observedGoals) {
      const goal = this.observedGoals.get(deviceId);
      if (goal?.deadlineAtMs !== deadlineAtMs) return 0;
      const identity = goal.goalId !== undefined && goal.startedAtMs !== undefined
        ? { id: goal.goalId, startsAtMs: goal.startedAtMs } : undefined;
      return this.getDeliveredKWh(deviceId, deadlineAtMs, identity);
    }
    // Before the first tick, the plan can use a unique restored checkpoint.
    this.loadIfNeeded();
    const matching = [...this.runs.values()].filter((run) => (
      run.deviceId === deviceId && run.deadlineAtMs === deadlineAtMs
    ));
    return matching.length === 1 ? matching[0]?.deliveredKWh ?? 0 : 0;
  };

  observe(
    devices: readonly DeviceDraw[],
    settings: DeferredObjectiveRoster,
    nowMs: number,
  ): DeviceDeliveryIntervals {
    const entries = Object.entries(settings.objectivesByDeviceId);
    const devicesWithGoals = new Set(entries.filter(([, entry]) => entry.enabled).map(([id]) => id));
    const goals = entries.flatMap(([id, entry]) => (
      entry.enabled && entry.kind === 'energy' ? [goalWindow(id, entry)] : []
    ));
    this.observedGoals = new Map(goals.map((goal) => [goal.deviceId, goal]));
    this.deliveryEvidence.retainGoals(entries.flatMap(([deviceId, entry]: [string, StoredObjectiveEntry]) => (
      entry.enabled ? [{ deviceId, deadlineAtMs: entry.deadlineAtMs, preparation: entry.preparation,
        identity: entry.goalIdentity }] : []
    )));
    const intervals = this.deviceDelivery.observe(devices.filter(({ id }) => devicesWithGoals.has(id)), nowMs);
    this.creditIntervals(goals, intervals, nowMs);
    return intervals;
  }

  /** Apply each accepted device span independently to every goal it overlaps. */
  creditIntervals(goals: readonly GoalWindow[], intervals: DeviceDeliveryIntervals, nowMs: number): void {
    this.loadAttemptedThisTick = false;
    this.loadIfNeeded();
    const activeKeys = this.openRuns(goals, nowMs);
    this.bookDraw(intervals, activeKeys);
    this.dropEndedRuns(activeKeys, nowMs);
    if (this.runsChanged || this.lastPersistAtMs === null || nowMs - this.lastPersistAtMs >= PERSIST_INTERVAL_MS) {
      if (this.flushIfDirty()) this.lastPersistAtMs = nowMs;
    }
  }

  /** Write what changed now. Returns whether the store holds the current runs. */
  flushIfDirty(): boolean {
    // Until the stored runs have been read, a write would replace them with an
    // empty or partial set — the restart that most needs them is the one that
    // would lose them. Persistence stays closed until a read succeeds.
    if (!this.loaded) return false;
    if (!this.dirty) return true;
    try {
      this.store.write([...this.runs.values()]);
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
      this.runs.set(key, {
        deviceId, deadlineAtMs, startedAtMs, goalId,
        deliveredKWh: (current?.deliveredKWh ?? 0) + (imported?.deliveredKWh ?? 0),
        creditedThroughMs: latestCredit(current, imported),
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

  private bookDraw(intervals: DeviceDeliveryIntervals, activeKeys: ReadonlySet<string>): void {
    for (const [key, run] of this.runs) {
      if (!activeKeys.has(key)) continue;
      const span = intervals.get(run.deviceId);
      if (!span?.creditable) continue;
      const clipped = clipDeviceDelivery(span, {
        startsAtMs: run.creditedThroughMs ?? run.startedAtMs, endsAtMs: run.deadlineAtMs,
      });
      if (!clipped || clipped.drawKw <= 0) continue;
      this.runs.set(key, {
        deviceId: run.deviceId, deadlineAtMs: run.deadlineAtMs, startedAtMs: run.startedAtMs, goalId: run.goalId,
        deliveredKWh: run.deliveredKWh + deliveredEnergyKWh(clipped), creditedThroughMs: clipped.endsAtMs,
      });
      this.dirty = true;
    }
  }
}
