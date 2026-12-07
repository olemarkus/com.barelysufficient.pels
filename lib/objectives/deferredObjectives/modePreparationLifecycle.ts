import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveRescuePermissions, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isSmartTaskOpen } from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { getLogger } from '../../logging/logger';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink, type ModePreparationChainRead,
  type ModePreparationDevicePlan, type ModePreparationOccurrence, type ModePreparationOccurrenceState,
  type ModePreparationPreviewParticipant, type ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import { sameJson } from '../../store/jsonRowTable';
import { normalizeError } from '../../utils/errorUtils';
import { samePreparationOrigin } from './activePlanSignature';
import type {
  ModePreparationChainState, ModePreparationLifecycleStore, ModePreparationParticipant,
} from './modePreparationLifecycleStore';
import { isUserObjective, readDeferredObjectiveRoster, readObjectiveForDeviceState } from './objectiveStore';
import { reconcilePreparationObjective, type DeferredObjectiveDeviceWriteDeps } from './objectiveWrite';

export type ModePreparationLifecycleDeps = {
  store: ModePreparationLifecycleStore;
  readChain: () => ModePreparationChainRead;
  readOccurrence: (link: ModePreparationChainLink) => ModePreparationOccurrenceState;
  plan: (
    links: readonly ModePreparationChainLink[], nowMs: number,
  ) => readonly ModePreparationDevicePlan[] | 'unavailable';
  objectiveWrites: (nowMs: number) => DeferredObjectiveDeviceWriteDeps;
};

const logger = getLogger('deferred_objectives');

const originOf = (link: ModePreparationChainLink): DeferredObjectivePreparationOrigin => ({
  scheduleId: link.scheduleId, occurrenceKey: link.occurrenceKey, atMs: link.atMs, mode: link.mode,
});

const sameOccurrence = (
  left: ModePreparationOccurrence, right: Pick<ModePreparationOccurrence, 'scheduleId' | 'atMs' | 'mode'>,
): boolean => (
  left.scheduleId === right.scheduleId && left.atMs === right.atMs && left.mode === right.mode
);

const linkOf = (preparation: DeferredObjectivePreparationOrigin): ModePreparationChainLink => ({
  ...preparation, at: preparation.occurrenceKey.slice(11), prepare: true,
});

const canonicalLink = (link: ModePreparationChainLink): ModePreparationChainLink => ({
  ...originOf(link), at: link.at, prepare: link.prepare,
});

const makeEntry = (participant: ModePreparationParticipant): DeferredObjectiveSettingsEntry => ({
  kind: 'temperature',
  enforcement: 'soft',
  enabled: true,
  targetTemperatureC: participant.leg.targetC,
  deadlineAtMs: participant.leg.link.atMs,
  preparation: originOf(participant.leg.link),
});

const retainAnchor = (
  accepted: ModePreparationChainState,
  links: readonly ModePreparationChainLink[],
): boolean => links.some((link) => accepted.links.some((earlier) => sameOccurrence(link, earlier)));

/** Owns preparation objective writes. The ordinary lifecycle and planner own allocation and actuation. */
export class ModePreparationLifecycle {
  private activeLinks: readonly ModePreparationChainLink[] = [];
  private failedTakeovers: { anchor: ModePreparationChainLink; devices: Set<string> } | undefined;
  private nextTakeoverPruneAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ModePreparationLifecycleDeps) {}

  isCurrent = (origin: DeferredObjectivePreparationOrigin): boolean => this.activeLinks.some((link) => (
    link.occurrenceKey === origin.occurrenceKey && sameOccurrence(link, origin)
  ));

  recordUserTakeover = (
    deviceId: string, nowMs: number, previousEntry: DeferredObjectiveSettingsEntry | undefined,
  ): DeferredObjectiveRescuePermissions | undefined => {
    const chain = this.deps.store.read();
    if (!chain || nowMs >= chain.endsAtMs) return undefined;
    const participant = chain.participants.find((entry) => entry.deviceId === deviceId);
    if (participant === undefined) return undefined;
    try {
      this.markTakeover(chain, deviceId);
    } catch (error) {
      logger.error({ event: 'mode_preparation_takeover_record_failed', deviceId, err: normalizeError(error) });
    }
    return previousEntry?.preparation === undefined ? undefined : participant.displacedUser?.rescue;
  };

  readReadinessTargets(occurrence: ModePreparationOccurrence): readonly ModePreparationReadinessTarget[] {
    return this.readAcceptedParticipants(occurrence).map(({ deviceId, leg }) => ({
      deviceId, targetC: leg.milestoneTargetC,
    }));
  }

  readPreviewParticipants(occurrence: ModePreparationOccurrence): readonly ModePreparationPreviewParticipant[] {
    return this.readAcceptedParticipants(occurrence).map(({ deviceId, deviceName, leg }) => ({
      deviceId, deviceName, targetC: leg.milestoneTargetC, atRisk: leg.atRisk === true,
    }));
  }

  private readAcceptedParticipants(occurrence: ModePreparationOccurrence): readonly ModePreparationParticipant[] {
    try {
      const chain = this.deps.store.read();
      if (!chain) return [];
      const takeovers = this.takeovers(chain.anchor);
      const { store } = this.deps.objectiveWrites(occurrence.atMs);
      return chain.participants.filter(({ deviceId, leg }) => {
        if (takeovers.has(deviceId) || !sameOccurrence(occurrence, leg.link)) return false;
        const current = readObjectiveForDeviceState(store, deviceId);
        return current.state === 'present' && current.entry.enabled
          && samePreparationOrigin(current.entry.preparation, originOf(leg.link));
      });
    } catch (error) {
      logger.error({ event: 'mode_preparation_participants_unavailable', err: normalizeError(error) });
      return [];
    }
  }

  tick(nowMs: number): boolean {
    try {
      return this.reconcile(nowMs);
    } catch (error) {
      logger.error({ event: 'mode_preparation_reconcile_failed', err: normalizeError(error) });
      return false;
    }
  }

  private reconcile(nowMs: number): boolean {
    if (nowMs >= this.nextTakeoverPruneAtMs) {
      this.nextTakeoverPruneAtMs = this.deps.store.pruneTakeovers(nowMs) ?? Number.POSITIVE_INFINITY;
    }
    const projected = this.deps.readChain();
    if (projected === 'unavailable') return false;
    const previous = this.deps.store.read();
    if (!previous && projected.length === 0) return false;
    const writes = this.deps.objectiveWrites(nowMs);
    const roster = readDeferredObjectiveRoster(writes.store);
    if (roster.status !== 'resolved') return false;
    const objectives = roster.settings.objectivesByDeviceId;
    if (this.waitingForOccurrence(previous, objectives, nowMs)) return false;
    const upcoming = projected.filter((link) => link.atMs > nowMs).map(canonicalLink);
    this.activeLinks = upcoming;
    if (previous && (nowMs >= previous.endsAtMs || !retainAnchor(previous, upcoming))) {
      return this.retireChain(previous, writes, objectives);
    }
    const chain = previous ?? this.startChain(upcoming);
    if (!chain) return this.retireObjectives(writes, objectives);
    const links = upcoming.filter((link) => link.atMs <= chain.endsAtMs - SCHEDULE_CATCH_UP_MS);
    const plans = this.deps.plan(links, nowMs);
    if (plans === 'unavailable') return false;
    const next = { ...chain, links };
    return this.updateParticipants(next, previous, writes, objectives, plans);
  }

  private startChain(links: readonly ModePreparationChainLink[]): ModePreparationChainState | undefined {
    const anchor = links[0];
    if (!anchor || !links.some((link) => link.prepare)) return undefined;
    return {
      anchor, links, endsAtMs: anchor.atMs + MAX_MODE_PREPARATION_LEAD_MS + SCHEDULE_CATCH_UP_MS, participants: [],
    };
  }

  private waitingForOccurrence(
    chain: ModePreparationChainState | undefined,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
    nowMs: number,
  ): boolean {
    const stored = chain?.links ?? [];
    const active = Object.values(objectives).flatMap(({ preparation }) => preparation ? [linkOf(preparation)] : []);
    return [...stored, ...active].some((link) => {
      if (link.atMs > nowMs) return false;
      const state = this.deps.readOccurrence(link);
      return state === 'pending' || state === 'unavailable';
    });
  }

  private updateParticipants(
    chain: ModePreparationChainState,
    previous: ModePreparationChainState | undefined,
    writes: DeferredObjectiveDeviceWriteDeps,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
    plans: readonly ModePreparationDevicePlan[],
  ): boolean {
    const takeovers = this.takeovers(chain.anchor);
    const participants = this.participatingDevices(chain, objectives, plans, takeovers, writes.nowMs);
    const keep = new Set(participants.map((participant) => participant.deviceId));
    const retiring = chain.participants.filter(({ deviceId }) => (
      !keep.has(deviceId) && objectives[deviceId]?.preparation
    ));
    // Keep the displaced user entry durable until its preparation slot has
    // actually been restored or replaced by the user.
    const next = { ...chain, participants: [...participants, ...retiring] };
    if (!sameJson(next, previous)) this.deps.store.save(next);
    let changed = this.retireObjectives(writes, objectives, chain.participants, keep);
    for (const participant of participants) {
      changed = this.writeLeg(writes, participant, objectives[participant.deviceId]) || changed;
    }
    return changed;
  }

  private participatingDevices(
    chain: ModePreparationChainState,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
    plans: readonly ModePreparationDevicePlan[],
    takeovers: ReadonlySet<string>,
    nowMs: number,
  ): ModePreparationParticipant[] {
    const existing = new Map(chain.participants.map((participant) => [participant.deviceId, participant]));
    return plans.flatMap(({ deviceId, deviceName, legs }) => {
      if (takeovers.has(deviceId)) return [];
      const entry = objectives[deviceId];
      const previous = existing.get(deviceId);
      if (isUserObjective(entry) && isSmartTaskOpen(entry, nowMs)) {
        if (previous) this.markTakeover(chain, deviceId);
        return [];
      }
      const selected = legs.find((candidate) => chain.links.some((link) => sameOccurrence(link, candidate.link)));
      if (!selected) return [];
      const { atRisk, targetC, milestoneTargetC } = selected;
      const displacedUser = previous?.displacedUser ?? (isUserObjective(entry) ? entry : undefined);
      return [{
        deviceId, deviceName,
        leg: { link: canonicalLink(selected.link), targetC, milestoneTargetC, ...(atRisk ? { atRisk } : {}) },
        ...(displacedUser === undefined ? {} : { displacedUser }),
      }];
    });
  }

  private writeLeg(
    writes: DeferredObjectiveDeviceWriteDeps,
    participant: ModePreparationParticipant,
    entry: DeferredObjectiveSettingsEntry | undefined,
  ): boolean {
    return reconcilePreparationObjective(writes, {
      deviceId: participant.deviceId,
      deviceName: participant.deviceName,
      expected: entry === undefined ? { state: 'none' } : { state: 'present', entry },
      nextEntry: makeEntry(participant),
    }) === 'written';
  }

  private retireObjectives(
    writes: DeferredObjectiveDeviceWriteDeps,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
    participants: readonly ModePreparationParticipant[] = [],
    keep: ReadonlySet<string> = new Set(),
  ): boolean {
    let changed = false;
    const archived = new Map(participants.map((participant) => [participant.deviceId, participant]));
    for (const [deviceId, entry] of Object.entries(objectives)) {
      if (!entry.preparation || keep.has(deviceId)) continue;
      const participant = archived.get(deviceId);
      const result = reconcilePreparationObjective(writes, {
        deviceId, deviceName: participant?.deviceName ?? null, expected: { state: 'present', entry },
        nextEntry: participant?.displacedUser,
      });
      if (result === 'written') changed = true;
    }
    return changed;
  }

  private retireChain(
    chain: ModePreparationChainState,
    writes: DeferredObjectiveDeviceWriteDeps,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
  ): boolean {
    const changed = this.retireObjectives(writes, objectives, chain.participants);
    // A refused slot can be unreadable, not empty. Keep the displaced task
    // snapshot until the prep slot has actually been retired.
    const after = readDeferredObjectiveRoster(writes.store);
    if (after.status === 'resolved' && Object.values(after.settings.objectivesByDeviceId).every(
      (entry) => entry.preparation === undefined,
    )) this.deps.store.clear();
    return changed;
  }

  private takeovers(anchor: ModePreparationChainLink): ReadonlySet<string> {
    const durable = this.deps.store.readTakeovers(anchor);
    const failed = this.failedTakeovers;
    return failed && sameOccurrence(anchor, failed.anchor) ? new Set([...durable, ...failed.devices]) : durable;
  }

  private markTakeover(chain: ModePreparationChainState, deviceId: string): void {
    const failed = this.failedTakeovers;
    try {
      this.deps.store.recordTakeover(chain.anchor, deviceId, chain.endsAtMs);
      this.nextTakeoverPruneAtMs = Math.min(this.nextTakeoverPruneAtMs, chain.endsAtMs);
      failed?.devices.delete(deviceId);
    } catch (error) {
      if (!failed || !sameOccurrence(chain.anchor, failed.anchor)) {
        this.failedTakeovers = { anchor: chain.anchor, devices: new Set([deviceId]) };
      } else {
        failed.devices.add(deviceId);
      }
      throw error;
    }
  }
}
