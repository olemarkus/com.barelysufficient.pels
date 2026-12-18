import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isSmartTaskOpen } from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { getLogger } from '../../logging/logger';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink, type ModePreparationChainRead,
  type ModePreparationDevicePlan, type ModePreparationLeg, type ModePreparationOccurrence,
  type ModePreparationOccurrenceState, type ModePreparationPreviewParticipant, type ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import { sameJson } from '../../store/jsonRowTable';
import { normalizeError } from '../../utils/errorUtils';
import { samePreparationOrigin } from './activePlanSignature';
import type {
  ModePreparationChainState, ModePreparationLifecycleStore, ModePreparationParticipant, ModePreparationRecoveredTask,
} from './modePreparationLifecycleStore';
import {
  isUserObjective, readDeferredObjectiveRoster, readObjectiveForDeviceState, type ObjectiveForDeviceRead,
  type PreparedObjectiveTakeover,
} from './objectiveStore';
import {
  reconcilePreparationObjective, type DeferredObjectiveDeviceWriteDeps,
} from './objectiveWrite';

export type ModePreparationLifecycleDeps = {
  store: ModePreparationLifecycleStore;
  readChain: () => ModePreparationChainRead;
  readOccurrence: (link: ModePreparationChainLink) => ModePreparationOccurrenceState;
  plan: (
    links: readonly ModePreparationChainLink[], nowMs: number, acceptedLegs?: ReadonlyMap<string, ModePreparationLeg>,
  ) => readonly ModePreparationDevicePlan[] | 'unavailable';
  objectiveWrites: (nowMs: number) => DeferredObjectiveDeviceWriteDeps;
};

const logger = getLogger('deferred_objectives');

type ArchivedParticipant = Pick<ModePreparationParticipant, 'deviceId' | 'deviceName' | 'displacedUser'>;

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
  private uncertainTakeovers: { anchor: ModePreparationChainLink; devices: Set<string> } | undefined;
  private nextTakeoverPruneAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ModePreparationLifecycleDeps) {}

  isCurrent = (origin: DeferredObjectivePreparationOrigin): boolean => this.activeLinks.some((link) => (
    link.prepare && link.occurrenceKey === origin.occurrenceKey && sameOccurrence(link, origin)
  ));

  prepareUserTakeover = (
    deviceId: string, nowMs: number, previousEntry: DeferredObjectiveSettingsEntry | undefined,
  ): PreparedObjectiveTakeover | undefined => {
    const read = this.deps.store.read();
    if (read.kind !== 'accepted' || nowMs >= read.chain.endsAtMs) return undefined;
    const { chain } = read;
    const participant = chain.participants.find((entry) => entry.deviceId === deviceId);
    if (participant === undefined) return undefined;
    const rescue = samePreparationOrigin(previousEntry?.preparation, originOf(participant.leg.link))
      ? participant.displacedUser?.rescue : undefined;
    return {
      ...(rescue ? { rescue } : {}),
      commit: () => this.commitUserTakeover(chain, deviceId),
      rememberUncertain: () => this.rememberUncertainTakeover(chain.anchor, deviceId),
    };
  };

  clearDisplacedUser = (deviceId: string, slot: ObjectiveForDeviceRead): 'cleared' | 'none' | 'unavailable' => {
    try {
      const read = this.deps.store.read();
      if (read.kind === 'damaged') return 'unavailable';
      if (read.kind === 'empty') return 'none';
      const { chain } = read;
      const participant = chain.participants.find((entry) => entry.deviceId === deviceId);
      if (!participant) return 'none';
      if (slot.state === 'unavailable') return 'unavailable';
      if (slot.state !== 'present' || !participant.displacedUser
        || !samePreparationOrigin(slot.entry.preparation, originOf(participant.leg.link))) return 'none';
      const { displacedUser: _cleared, ...retained } = participant;
      this.deps.store.save({
        ...chain, participants: chain.participants.map((entry) => entry === participant ? retained : entry),
      });
      return 'cleared';
    } catch (error) {
      logger.error({ event: 'mode_preparation_displaced_clear_failed', deviceId, err: normalizeError(error) });
      return 'unavailable';
    }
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

  readBlockedPreviewDevices(occurrence: ModePreparationOccurrence, nowMs: number): ReadonlySet<string> | 'unavailable' {
    try {
      const projected = this.deps.readChain();
      const stored = this.deps.store.read();
      if (projected === 'unavailable' || stored.kind === 'damaged') return 'unavailable';
      if (stored.kind === 'empty' || nowMs >= stored.chain.endsAtMs) return new Set();
      const { chain } = stored;
      const links = projected.filter((link) => link.atMs > nowMs && link.atMs <= chain.endsAtMs - SCHEDULE_CATCH_UP_MS);
      return retainAnchor(chain, links) && links.some((link) => link.prepare && sameOccurrence(link, occurrence))
        ? this.takeovers(chain.anchor) : new Set();
    } catch (error) {
      logger.error({ event: 'mode_preparation_preview_takeovers_unavailable', err: normalizeError(error) });
      return 'unavailable';
    }
  }

  private readAcceptedParticipants(occurrence: ModePreparationOccurrence): readonly ModePreparationParticipant[] {
    try {
      const stored = this.deps.store.read();
      if (stored.kind !== 'accepted') return [];
      const { chain } = stored;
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
    const stored = this.deps.store.read();
    if (stored.kind === 'damaged') {
      return this.recoverDamagedChain(stored.recoverableParticipants, nowMs);
    }
    const projected = this.deps.readChain();
    if (projected === 'unavailable') return false;
    const previous = stored.kind === 'accepted' ? stored.chain : undefined;
    if (!previous && projected.length === 0) return false;
    return this.reconcileSchedule(projected, previous, nowMs);
  }

  private recoverDamagedChain(
    participants: readonly ModePreparationRecoveredTask[], nowMs: number,
  ): boolean {
    this.activeLinks = [];
    const writes = this.deps.objectiveWrites(nowMs);
    const roster = readDeferredObjectiveRoster(writes.store);
    if (roster.status !== 'resolved') return false;
    const objectives = roster.settings.objectivesByDeviceId;
    const recovered = participants.filter(({ deviceId, origin }) => (
      samePreparationOrigin(objectives[deviceId]?.preparation, origin)
    ));
    return this.retireChain(recovered, writes, objectives);
  }

  private reconcileSchedule(
    projected: readonly ModePreparationChainLink[], previous: ModePreparationChainState | undefined, nowMs: number,
  ): boolean {
    const writes = this.deps.objectiveWrites(nowMs);
    const roster = readDeferredObjectiveRoster(writes.store);
    if (roster.status !== 'resolved') return false;
    const objectives = roster.settings.objectivesByDeviceId;
    if (previous) {
      this.retryUserTakeovers(previous);
      this.recordObservedTakeovers(previous, objectives);
    }
    if (this.waitingForOccurrence(previous, objectives, nowMs)) return false;
    const upcoming = projected.filter((link) => link.atMs > nowMs).map(canonicalLink);
    if (previous && (nowMs >= previous.endsAtMs || !retainAnchor(previous, upcoming))) {
      this.activeLinks = [];
      return this.retireChain(previous.participants, writes, objectives);
    }
    const chain = previous ?? this.startChain(upcoming);
    if (!chain) {
      this.activeLinks = [];
      return this.retireObjectives(writes, objectives);
    }
    const links = upcoming.filter((link) => link.atMs <= chain.endsAtMs - SCHEDULE_CATCH_UP_MS);
    // Retain previously accepted legs on an allocation read gap, while
    // honoring a confirmed schedule removal independently of price data.
    this.activeLinks = this.activeLinks.filter((active) => (
      links.some((link) => link.prepare && sameOccurrence(link, active))
    ));
    const acceptedLegs = previous && new Map(previous.participants.map(({ deviceId, leg }) => [deviceId, leg]));
    const plans = this.deps.plan(links, nowMs, acceptedLegs);
    if (plans === 'unavailable') return false;
    const next = { ...chain, links };
    const changed = this.updateParticipants(next, previous, writes, objectives, plans);
    this.activeLinks = links;
    return changed;
  }

  private recordObservedTakeovers(
    chain: ModePreparationChainState, objectives: Record<string, DeferredObjectiveSettingsEntry>,
  ): void {
    const marked = this.takeovers(chain.anchor);
    for (const { deviceId, displacedUser } of chain.participants) {
      const current = objectives[deviceId];
      if (isUserObjective(current) && !sameJson(current, displacedUser) && !marked.has(deviceId)) {
        this.markTakeover(chain, deviceId);
      }
    }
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
    participants: readonly ArchivedParticipant[] = [],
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
    participants: readonly ArchivedParticipant[],
    writes: DeferredObjectiveDeviceWriteDeps,
    objectives: Record<string, DeferredObjectiveSettingsEntry>,
  ): boolean {
    const changed = this.retireObjectives(writes, objectives, participants);
    // A refused slot can be unreadable, not empty. Keep the displaced task
    // snapshot until the prep slot has actually been retired.
    const after = readDeferredObjectiveRoster(writes.store);
    if (after.status === 'resolved' && Object.values(after.settings.objectivesByDeviceId).every(
      (entry) => entry.preparation === undefined,
    )) {
      try {
        this.deps.store.clear();
      } catch (error) {
        logger.error({ event: 'mode_preparation_chain_clear_failed', err: normalizeError(error) });
      }
    }
    return changed;
  }

  private takeovers(anchor: ModePreparationChainLink): ReadonlySet<string> {
    const durable = this.deps.store.readTakeovers(anchor);
    const failed = this.failedTakeovers;
    const uncertain = this.uncertainTakeovers;
    return new Set([
      ...durable,
      ...(failed && sameOccurrence(anchor, failed.anchor) ? failed.devices : []),
      ...(uncertain && sameOccurrence(anchor, uncertain.anchor) ? uncertain.devices : []),
    ]);
  }

  private commitUserTakeover(chain: ModePreparationChainState, deviceId: string): void {
    try {
      this.markTakeover(chain, deviceId);
    } catch (error) {
      logger.error({ event: 'mode_preparation_takeover_record_failed', deviceId, err: normalizeError(error) });
    }
  }

  private rememberUncertainTakeover(anchor: ModePreparationChainLink, deviceId: string): void {
    const prior = this.uncertainTakeovers;
    if (prior && sameOccurrence(anchor, prior.anchor)) prior.devices.add(deviceId);
    else this.uncertainTakeovers = { anchor, devices: new Set([deviceId]) };
  }

  /** Called with a trusted roster, before any durable participant can be retired. */
  private retryUserTakeovers(chain: ModePreparationChainState): void {
    this.uncertainTakeovers = undefined;
    const failed = this.failedTakeovers;
    if (!failed || !sameOccurrence(chain.anchor, failed.anchor)) return;
    for (const deviceId of failed.devices) this.markTakeover(chain, deviceId);
  }

  private markTakeover(chain: ModePreparationChainState, deviceId: string): void {
    const failed = this.failedTakeovers;
    try {
      this.deps.store.recordTakeover(chain.anchor, deviceId, chain.endsAtMs);
      this.nextTakeoverPruneAtMs = Math.min(this.nextTakeoverPruneAtMs, chain.endsAtMs);
      if (failed && sameOccurrence(chain.anchor, failed.anchor)) failed.devices.delete(deviceId);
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
