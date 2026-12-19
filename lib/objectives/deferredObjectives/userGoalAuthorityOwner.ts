import { getLogger } from '../../logging/logger';
import { PAUSED_MODE_PREPARATION, type ModePreparationPreview } from '../../ports/modePreparation';
import { normalizeError } from '../../utils/errorUtils';
import type { ModePreparationGoalProducer } from './modePreparationGoalProducer';
import { UNAVAILABLE_USER_OBJECTIVES, type UserObjectiveRepository } from './objectiveStore';
import type { UserGoalAuthority, UserGoalImportPendingReason } from './shadowUserGoalImport';
import type { CanonicalUserGoals } from './userGoalStore';

const logger = getLogger('deferred_objectives');

/**
 * Lifecycle ticks between import attempts while Smart tasks are paused. The
 * wait doubles after each failed attempt up to the cap: with the 30-second
 * lifecycle clock the first retry comes on the next tick and a cause that
 * persists is retried every five minutes. The tick count, not the clock, paces
 * the retries, so an unusable clock cannot make them run on every tick.
 */
export const USER_GOAL_IMPORT_MAX_RETRY_TICKS = 10;

export type UserGoalAuthorityOwnerDeps = {
  /** One import attempt; it writes nothing unless it completes. */
  resolve(nowMs: number): UserGoalAuthority;
  bindCanonical(goals: CanonicalUserGoals): UserObjectiveRepository;
  /** Tell readers the Smart task roster now comes from the canonical store. */
  publish(): void;
};

type AuthorityState =
  | { kind: 'canonical'; store: UserObjectiveRepository }
  | { kind: 'unavailable'; reason: UserGoalImportPendingReason; waitTicks: number; ticksLeft: number };

type PausedState = Extract<AuthorityState, { kind: 'unavailable' }>;

type PreparationBinding = { create: () => ModePreparationGoalProducer; producer?: ModePreparationGoalProducer };

/**
 * Owns which store answers for user goals while the app runs. Boot makes the
 * first import attempt. While that cannot finish, Smart tasks and mode
 * preparation are paused and each attempt is repeated on the lifecycle tick;
 * once one completes, the canonical store and the preparation goal producer
 * take over without a restart, exactly as after an import at boot. The paused
 * state is logged once and again only when its cause changes.
 */
export class UserGoalAuthorityOwner {
  private state: AuthorityState;
  private preparation?: PreparationBinding;

  constructor(private readonly deps: UserGoalAuthorityOwnerDeps, nowMs: number) {
    this.state = this.attempt(nowMs, undefined);
    if (this.state.kind === 'canonical') deps.publish();
  }

  get kind(): AuthorityState['kind'] {
    return this.state.kind;
  }

  readStore(): UserObjectiveRepository {
    return this.state.kind === 'canonical' ? this.state.store : UNAVAILABLE_USER_OBJECTIVES;
  }

  /** The preparation goal producer, while schedules run and user goals are canonical. */
  readPreparationGoals(): ModePreparationGoalProducer | undefined {
    return this.preparation?.producer;
  }

  /** Preview a mode change from the preparation goals; mode preparation is paused until user goals are canonical. */
  previewPreparation(
    preview: (goals: ModePreparationGoalProducer) => ModePreparationPreview,
  ): ModePreparationPreview {
    const goals = this.preparation?.producer;
    return goals ? preview(goals) : PAUSED_MODE_PREPARATION;
  }

  /** Schedules started: build the producer now, or once the import completes. */
  attachPreparation(create: () => ModePreparationGoalProducer): void {
    this.preparation = { create, producer: this.state.kind === 'canonical' ? create() : undefined };
  }

  detachPreparation(): void {
    this.preparation = undefined;
  }

  /** One lifecycle tick: retry a due import, then reconcile preparation. Reports whether goals changed. */
  tick(nowMs: number): boolean {
    const established = this.retryWhenDue(nowMs);
    const preparationChanged = this.preparation?.producer?.tick(nowMs) ?? false;
    return established || preparationChanged;
  }

  private retryWhenDue(nowMs: number): boolean {
    const current = this.state;
    if (current.kind === 'canonical') return false;
    if (current.ticksLeft > 1) {
      this.state = { ...current, ticksLeft: current.ticksLeft - 1 };
      return false;
    }
    this.state = this.attempt(nowMs, current);
    if (this.state.kind !== 'canonical') return false;
    this.deps.publish();
    if (this.preparation) this.preparation.producer = this.preparation.create();
    return true;
  }

  private attempt(nowMs: number, previous: PausedState | undefined): AuthorityState {
    const authority = this.deps.resolve(nowMs);
    if (authority.kind === 'canonical') {
      if (previous) logger.info({ event: 'user_goal_import_completed' });
      return { kind: 'canonical', store: this.deps.bindCanonical(authority.goals) };
    }
    if (previous?.reason !== authority.reason) {
      logger.warn({
        event: 'user_goal_import_pending',
        reason: authority.reason,
        ...(authority.error === undefined ? {} : { err: normalizeError(authority.error) }),
      });
    }
    const waitTicks = previous ? Math.min(previous.waitTicks * 2, USER_GOAL_IMPORT_MAX_RETRY_TICKS) : 1;
    return { kind: 'unavailable', reason: authority.reason, waitTicks, ticksLeft: waitTicks };
  }
}
