import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { PreparedModeTarget, TemperatureHoldsByDevice }
  from '../../../packages/planner-types/src/temperatureSetpoints';
import { getLogger } from '../../logging/logger';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink,
  type ModePreparationChainRead, type ModePreparationLeg, type ModePreparationOccurrence,
  type ModePreparationOccurrenceState,
  type ModePreparationPreviewParticipant, type ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import { sameJson } from '../../store/jsonRowTable';
import { planningGoalKey } from './deviceCommitment';
import { normalizeError } from '../../utils/errorUtils';
import { samePreparationOrigin } from './activePlanSignature';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import {
  preparationGoalId, type AcceptedPreparationGoalChain, type AcceptedPreparationLeg,
  type PreparationChainWindow, type PreparationGoalStore,
} from './modePreparationGoalStore';

type PreparationHold = 'override' | 'manual_temperature_hold';

export type PreparationGoalCandidate = Omit<AcceptedPreparationLeg, 'identity' | 'participating'> & {
  startsAtMs: number;
};

export type AcceptedPreparationGoal = Omit<AcceptedPreparationLeg, 'identity' | 'participating'> & {
  entry: StoredObjectiveEntry & { goalIdentity: GoalIdentity; preparation: DeferredObjectivePreparationOrigin };
  state: 'dormant' | 'ready';
};

export type PreparationGoalsRead =
  | { kind: 'available'; goals: readonly AcceptedPreparationGoal[] }
  | { kind: 'unavailable' };

export type PreparationGoalProducerDeps = {
  store: PreparationGoalStore;
  readChain: () => ModePreparationChainRead;
  readOccurrence: (link: ModePreparationChainLink) => ModePreparationOccurrenceState;
  awaitsHandoff: (link: ModePreparationChainLink) => boolean;
  readAcceptedFixedTargets: () => ReadonlyMap<string, PreparedModeTarget>;
  project: (
    links: readonly ModePreparationChainLink[], nowMs: number,
  ) => readonly PreparationGoalCandidate[] | 'unavailable';
  readHold: (deviceId: string) => PreparationHold | undefined;
};

const logger = getLogger('deferred_objectives');

const occurrenceKey = (link: ModePreparationChainLink): string => preparationGoalId('', link);

function matchesOccurrence(link: ModePreparationChainLink, occurrence: ModePreparationOccurrence): boolean {
  return link.scheduleId === occurrence.scheduleId && link.mode === occurrence.mode && link.atMs === occurrence.atMs;
}

function matchesAcceptedFixedTarget(leg: ModePreparationLeg, target: PreparedModeTarget | undefined): boolean {
  return target?.standing === true && target.targetC === leg.targetC && matchesOccurrence(leg.link, target);
}

function windowContains(
  window: PreparationChainWindow, links: readonly ModePreparationChainLink[], nowMs: number,
): boolean {
  return nowMs < window.endsAtMs && links.some((link) => (
    window.links.some((prior) => samePreparationOrigin(prior, link))
  ));
}

function startWindow(links: readonly ModePreparationChainLink[]): PreparationChainWindow | undefined {
  const anchor = links[0];
  return anchor && links.some((link) => link.prepare) ? {
    anchor, links, endsAtMs: anchor.atMs + MAX_MODE_PREPARATION_LEAD_MS + SCHEDULE_CATCH_UP_MS,
  } : undefined;
}

function acceptLeg(
  candidate: PreparationGoalCandidate, previous: AcceptedPreparationLeg | undefined,
): AcceptedPreparationLeg {
  const { startsAtMs, ...participation } = candidate;
  const { deviceId, strategy, leg } = participation;
  const prior = previous?.identity;
  const strategyChanged = previous?.strategy !== strategy;
  const changed = strategyChanged || previous.leg.targetC !== leg.targetC
    || previous.leg.milestoneTargetC !== leg.milestoneTargetC;
  const identity: GoalIdentity = prior ? {
    ...prior,
    revision: prior.revision + Number(changed),
    startsAtMs: strategyChanged && strategy === 'fixed_start'
      ? Math.max(prior.startsAtMs, startsAtMs) : prior.startsAtMs,
  } : {
    version: 1, id: preparationGoalId(deviceId, leg.link), revision: 1, startsAtMs,
  };
  return { ...participation, identity, participating: true };
}

function exposeGoal(goal: AcceptedPreparationLeg, nowMs: number): AcceptedPreparationGoal {
  const { identity, participating: _eligible, ...participation } = goal;
  const { scheduleId, occurrenceKey: key, atMs, mode } = participation.leg.link;
  return {
    ...participation,
    entry: {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: participation.leg.targetC,
      deadlineAtMs: atMs, preparation: { scheduleId, occurrenceKey: key, atMs, mode }, goalIdentity: identity,
    },
    state: identity.startsAtMs <= nowMs ? 'ready' : 'dormant',
  };
}

/** Reconciles derived preparation goals without writing user objectives or schedule receipts. */
export class ModePreparationGoalProducer {
  private active: { goals: readonly AcceptedPreparationLeg[]; atMs: number } | 'unavailable' = 'unavailable';

  constructor(private readonly deps: PreparationGoalProducerDeps) {}

  tick(nowMs: number): boolean {
    try {
      return this.reconcile(nowMs);
    } catch (error) {
      logger.error({ event: 'mode_preparation_goal_reconciliation_failed', err: normalizeError(error) });
      return this.unavailable();
    }
  }

  private readPendingLinks(): readonly ModePreparationChainLink[] | 'unavailable' {
    const links = this.deps.readChain();
    if (links === 'unavailable') return links;
    const inspected = links.map((link) => ({ link, state: this.deps.readOccurrence(link) }));
    return inspected.some(({ state }) => state === 'unavailable') ? 'unavailable'
      : inspected.flatMap(({ link, state }) => state === 'pending' ? [link] : []);
  }

  private reconcile(nowMs: number): boolean {
    const stored = this.deps.store.read();
    const pending = this.readPendingLinks();
    if (stored === 'unavailable' || pending === 'unavailable') return this.unavailable();
    const upcoming = pending.filter((link) => link.atMs > nowMs);
    const completing = stored?.links.filter((link) => this.awaitingReceipt(link, nowMs)) ?? [];
    const scope = this.selectWindow(stored, upcoming, completing, nowMs);
    if (scope === 'unavailable') return this.unavailable();
    if (!scope) return this.withdraw(stored, nowMs);
    const waitingForOldWindow = scope === stored && completing.length > 0 && !windowContains(scope, upcoming, nowMs);
    const links = waitingForOldWindow ? [] : upcoming.filter((link) => (
      link.atMs <= scope.endsAtMs - SCHEDULE_CATCH_UP_MS
    ));
    return this.updateWindow(scope, stored, links, completing, nowMs);
  }

  private withdraw(stored: AcceptedPreparationGoalChain | undefined, nowMs: number): boolean {
    if (stored) {
      // A paused or replaced occurrence confers no control. Keep its identity
      // while the same occurrence can still be re-enabled.
      const goals = stored.goals.filter(({ leg }) => leg.link.atMs > nowMs)
        .map((goal) => goal.participating ? { ...goal, participating: false } : goal);
      if (goals.length === 0 || nowMs >= stored.endsAtMs) this.deps.store.clear();
      else if (!sameJson(stored.goals, goals)) this.deps.store.save({ ...stored, goals });
    }
    return this.setActive([], nowMs);
  }

  private updateWindow(
    scope: PreparationChainWindow, stored: AcceptedPreparationGoalChain | undefined,
    links: readonly ModePreparationChainLink[], completing: readonly ModePreparationChainLink[], nowMs: number,
  ): boolean {
    const projected = links.some(({ prepare }) => prepare) ? this.deps.project(links, nowMs) : [];
    if (projected === 'unavailable') return this.unavailable();
    const exclusions = this.deps.store.readLegacyExclusions(scope.anchor);
    const previous = new Map(stored?.goals.map((goal) => [goal.identity.id, goal]));
    const active = projected.filter(({ deviceId }) => !exclusions.has(deviceId)).map((candidate) => (
      acceptLeg(candidate, previous.get(preparationGoalId(candidate.deviceId, candidate.leg.link)))
    ));
    const persistedLinks = [...completing, ...links];
    const validLinks = new Set(persistedLinks.filter(({ prepare }) => prepare).map(occurrenceKey));
    const completingKeys = new Set(completing.map(occurrenceKey));
    const retained = new Map([...previous].flatMap(([id, goal]) => {
      const key = occurrenceKey(goal.leg.link);
      if (!validLinks.has(key) || exclusions.has(goal.deviceId)) return [];
      return [[id, { ...goal, participating: completingKeys.has(key) && goal.participating }] as const];
    }));
    for (const goal of active) retained.set(goal.identity.id, goal);
    const next = {
      anchor: scope.anchor, endsAtMs: scope.endsAtMs, links: persistedLinks, goals: [...retained.values()],
    };
    if (!sameJson(stored, next)) this.deps.store.save(next);
    const participating = next.goals.filter((goal) => (
      goal.participating && (goal.leg.link.atMs > nowMs || goal.strategy === 'fixed_start')
    ));
    return this.setActive(participating, nowMs);
  }

  private selectWindow(
    previous: AcceptedPreparationGoalChain | undefined, upcoming: readonly ModePreparationChainLink[],
    completing: readonly ModePreparationChainLink[], nowMs: number,
  ): PreparationChainWindow | 'unavailable' | undefined {
    if (previous && windowContains(previous, [...completing, ...upcoming], nowMs)) return previous;
    const next = startWindow(upcoming);
    if (!next) return undefined;
    const legacy = this.deps.store.readLegacyChain();
    if (legacy === 'unavailable') return legacy;
    return legacy && windowContains(legacy, upcoming, nowMs) ? legacy : next;
  }

  private awaitingReceipt(link: ModePreparationChainLink, nowMs: number): boolean {
    if (link.atMs > nowMs || nowMs >= link.atMs + SCHEDULE_CATCH_UP_MS) return false;
    const state = this.deps.readOccurrence(link);
    return state === 'pending' || state === 'unavailable';
  }

  private unavailable(): boolean {
    const changed = this.active !== 'unavailable' && this.active.goals.length > 0;
    this.active = 'unavailable';
    return changed;
  }

  private setActive(goals: readonly AcceptedPreparationLeg[], nowMs: number): boolean {
    const previous = this.active;
    this.active = { goals, atMs: nowMs };
    if (previous === 'unavailable') return goals.length > 0;
    return !sameJson(goals, previous.goals) || goals.some(({ identity, leg }) => (
      (previous.atMs < identity.startsAtMs && identity.startsAtMs <= nowMs)
      || (previous.atMs < leg.link.atMs && leg.link.atMs <= nowMs)
    ));
  }

  /** Recheck receipt/schedule eligibility without projecting targets or reading userdata on a plan build. */
  readGoals(nowMs: number): PreparationGoalsRead {
    if (this.active === 'unavailable') return { kind: 'unavailable' };
    const pending = this.readPendingLinks();
    if (pending === 'unavailable') return { kind: 'unavailable' };
    const live = new Set(pending.filter(({ atMs, prepare }) => atMs > nowMs && prepare).map(occurrenceKey));
    return {
      kind: 'available',
      goals: this.active.goals.filter(({ leg }) => live.has(occurrenceKey(leg.link)))
        .map((goal) => exposeGoal(goal, nowMs)),
    };
  }

  isCurrent(origin: DeferredObjectivePreparationOrigin, nowMs: number): boolean {
    const read = this.readGoals(nowMs);
    return read.kind === 'available' && read.goals.some(({ leg }) => samePreparationOrigin(leg.link, origin));
  }

  readContinuation(deviceId: string, nowMs: number): 'continues' | 'none' | 'unavailable' {
    const read = this.readGoals(nowMs);
    if (read.kind === 'unavailable') return 'unavailable';
    return read.goals.some((goal) => goal.deviceId === deviceId && goal.state === 'ready') ? 'continues' : 'none';
  }

  readSmartGoalsByDevice(nowMs: number): ReadonlyMap<string, readonly AcceptedPreparationGoal['entry'][]> | undefined {
    const read = this.readGoals(nowMs);
    if (read.kind === 'unavailable') return undefined;
    const byDeviceId = new Map<string, AcceptedPreparationGoal['entry'][]>();
    for (const { deviceId, strategy, entry } of read.goals) {
      if (strategy !== 'smart') continue;
      const peerGoals = byDeviceId.get(deviceId);
      if (peerGoals) peerGoals.push(entry);
      else byDeviceId.set(deviceId, [entry]);
    }
    return byDeviceId;
  }

  readFixedStartTargets(nowMs: number, holds?: TemperatureHoldsByDevice): ReadonlyMap<string, PreparedModeTarget> {
    const read = this.readGoals(nowMs);
    const targets = new Map<string, PreparedModeTarget>();
    if (read.kind === 'unavailable') return targets;
    const goals = [...read.goals, ...this.readFixedHandoffGoals(nowMs)];
    for (const { deviceId, leg, state, strategy } of goals) {
      const held = holds ? holds.has(deviceId) : this.deps.readHold(deviceId) !== undefined;
      if (state !== 'ready' || strategy !== 'fixed_start' || held) continue;
      const current = targets.get(deviceId);
      if (current === undefined || leg.targetC > current.targetC) {
        targets.set(deviceId, Object.assign({}, leg.link, { targetC: leg.targetC }));
      }
    }
    return targets;
  }

  private readFixedHandoffGoals(nowMs: number): readonly AcceptedPreparationGoal[] {
    if (this.active === 'unavailable') return [];
    const due = this.active.goals.filter(({ strategy, leg: { link } }) => (
      strategy === 'fixed_start' && link.atMs <= nowMs && nowMs < link.atMs + SCHEDULE_CATCH_UP_MS
    ));
    if (due.length === 0) return [];
    const accepted = this.deps.readAcceptedFixedTargets();
    return due.filter(({ deviceId, leg }) => (
      matchesAcceptedFixedTarget(leg, accepted.get(deviceId)) && this.deps.awaitsHandoff(leg.link)
    )).map((goal) => exposeGoal(goal, nowMs));
  }

  readReadinessTargets(occurrence: ModePreparationOccurrence): readonly ModePreparationReadinessTarget[] {
    try {
      const stored = this.deps.store.read();
      if (!stored || stored === 'unavailable') return [];
      const participants = stored.goals.filter((goal) => (
        goal.participating && matchesOccurrence(goal.leg.link, occurrence)
      ));
      const first = participants[0];
      if (!first || this.deps.readOccurrence(first.leg.link) !== 'pending') return [];
      return participants.flatMap<ModePreparationReadinessTarget>((goal) => (
        goal.strategy === 'fixed_start' && this.deps.readHold(goal.deviceId) ? []
          : [{ deviceId: goal.deviceId, targetC: goal.leg.milestoneTargetC }]
      ));
    } catch (error) {
      logger.error({ event: 'mode_preparation_goal_readiness_unavailable', err: normalizeError(error) });
      return [];
    }
  }

  readPreviewParticipants(
    occurrence: ModePreparationOccurrence, nowMs: number,
  ): readonly ModePreparationPreviewParticipant[] {
    return this.goalsForPreview(occurrence, nowMs).filter(({ strategy }) => strategy === 'smart')
      .map(({ deviceId, deviceName, leg, entry }) => ({
        deviceId, deviceName, targetC: leg.milestoneTargetC, atRisk: leg.atRisk === true,
        goalKey: planningGoalKey(entry),
      }));
  }

  readFixedStartPreview(occurrence: ModePreparationOccurrence, nowMs: number): readonly ModePreparationPlanDevice[] {
    const accepted = this.deps.readAcceptedFixedTargets();
    return this.goalsForPreview(occurrence, nowMs).filter(({ strategy }) => strategy === 'fixed_start')
      .map<ModePreparationPlanDevice>(({ deviceId, deviceName, fromC, leg, state, entry }) => {
        const row = { deviceId, name: deviceName, fromC, targetC: leg.milestoneTargetC };
        const hold = this.deps.readHold(deviceId);
        if (hold) return { ...row, state: hold };
        if (state === 'dormant') return { ...row, state: 'estimated', startAtMs: entry.goalIdentity.startsAtMs };
        const active = matchesAcceptedFixedTarget(leg, accepted.get(deviceId));
        return { ...row, state: active ? 'preparing' : 'waiting_to_start' };
      });
  }

  private goalsForPreview(occurrence: ModePreparationOccurrence, nowMs: number): readonly AcceptedPreparationGoal[] {
    const read = this.readGoals(nowMs);
    return read.kind === 'available' ? read.goals.filter(({ leg }) => matchesOccurrence(leg.link, occurrence)) : [];
  }
}
