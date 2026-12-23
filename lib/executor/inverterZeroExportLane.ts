import type {
  InverterControlSurface, ZeroExportRestore, ZeroExportSetting,
} from '../../packages/contracts/src/inverterControl';
import type { InverterDecision } from '../planContract/inverterDecision';
import type {
  InverterActuation, InverterZeroExportClaim, InverterZeroExportCommand,
} from '../ports/inverterControl';
import type { InverterClaims } from './inverterClaims';
import type { InverterExecutionSource } from './inverterExecutor';
import { getLogger } from '../logging/logger';
import { withDeviceWriteFence } from '../utils/deviceWriteFence';

const logger = getLogger('executor/inverter');
/** An accepted hand-back must stand this long before the reported setting confirms it. */
const RELEASE_SETTLE_MS = 30_000;
const RETRY_BASE_MS = 2 * 60_000;
/** An accepted command reaches the inverter and its next report through its app's own polling. */
const REPORT_WAIT_MS = 10 * 60_000;
const RETRY_MAX_MS = 128 * 60_000;
/** Some inverters keep the setting in memory that takes a limited number of writes. */
const MAX_START_ATTEMPTS = 3;
/** Tries after which a meter outage stops waiting for a hand-back that keeps failing. */
const MAX_AWAITED_STOP_ATTEMPTS = 3;

type Attempts = {
  command: InverterZeroExportCommand['kind'];
  count: number;
  lastAtMs: number;
  /** When the app last accepted this command. */
  acceptedAtMs: number | null;
};

/** When an unconfirmed or failed command may go out again: doubling, so a broken inverter costs few writes. */
function retryAtMs({ count, lastAtMs, acceptedAtMs }: Attempts): number {
  const accepted = acceptedAtMs !== null && acceptedAtMs >= lastAtMs;
  const waitMs = (accepted ? REPORT_WAIT_MS : RETRY_BASE_MS) * 2 ** Math.max(0, count - 1);
  return lastAtMs + Math.min(waitMs, RETRY_MAX_MS);
}

type Step = { kind: 'wait' | 'forget' | 'outside_change' | 'engaged' }
  | { kind: 'start'; claim: InverterZeroExportClaim }
  | { kind: 'stop'; claim: InverterZeroExportClaim };

const WAIT: Step = { kind: 'wait' };

const sameRestore = (left: ZeroExportRestore, right: ZeroExportRestore): boolean => (
  left.kind === 'export_limit' ? right.kind === 'export_limit' && left.limitW === right.limitW
    : right.kind === left.kind
);

/** The setting is no longer the one PELS set, nor the one PELS will restore. */
function changedOutside(claim: InverterZeroExportClaim, setting: ZeroExportSetting): boolean {
  if (setting.kind === 'zero_export') return false;
  return claim.phase === 'engaged' || setting.kind === 'other_limit' || !sameRestore(setting.restore, claim.restore);
}

/**
 * Convergence of the inverters whose own app holds export at zero: one start
 * and one stop per costly stretch. The claim's phase is durable, so a restart
 * neither repeats a command that landed nor reads PELS's own change as the owner's.
 */
export class InverterZeroExportLane {
  private readonly attempts = new Map<string, Attempts>();

  constructor(
    private readonly claims: InverterClaims,
    private readonly actuator: InverterActuation,
    private readonly source: InverterExecutionSource,
  ) {}

  owns(decision: InverterDecision): boolean {
    return decision.kind === 'zero_export'
      || (decision.kind === 'release' && this.claims.zeroExport(decision.deviceId) !== undefined);
  }

  hasWork(decision: InverterDecision): boolean {
    return this.nextStep(decision, Date.now()).kind !== 'wait';
  }

  /** Whether a meter outage still waits for this hand-back. One PELS cannot run now is not awaited. */
  awaitsRelease(deviceId: string): boolean {
    const attempts = this.attempts.get(deviceId);
    return this.claims.zeroExport(deviceId) !== undefined && this.source.exists(deviceId)
      && this.canRun(deviceId, 'zero_export_stop')
      && (attempts?.command !== 'zero_export_stop' || attempts.count < MAX_AWAITED_STOP_ATTEMPTS);
  }

  /** Whether a command was requested. */
  async apply(decision: InverterDecision, isCurrent?: () => boolean): Promise<boolean> {
    const { deviceId } = decision;
    const step = this.nextStep(decision, Date.now());
    switch (step.kind) {
      case 'wait': return false;
      case 'outside_change':
        this.source.onExternalControl(deviceId);
        this.forget(deviceId);
        return false;
      case 'forget':
        this.forget(deviceId);
        return false;
      case 'engaged':
        this.setPhase(deviceId, 'engaged');
        this.attempts.delete(deviceId);
        return false;
      case 'start': return this.start(deviceId, step.claim, isCurrent);
      default: return this.stop(deviceId, step.claim);
    }
  }

  private nextStep(decision: InverterDecision, nowMs: number): Step {
    const { deviceId } = decision;
    const claim = this.claims.zeroExport(deviceId);
    if (!this.source.exists(deviceId)) {
      return claim && this.source.confirmedRemoved(deviceId) ? { kind: 'forget' } : WAIT;
    }
    const observed = this.source.observation(deviceId);
    const setting = observed?.kind === 'zero_export' ? observed.setting : undefined;
    return claim ? this.heldStep(decision, claim, setting, nowMs) : this.firstStep(decision, setting, nowMs);
  }

  private heldStep(
    decision: InverterDecision, claim: InverterZeroExportClaim, setting: ZeroExportSetting | undefined, nowMs: number,
  ): Step {
    const { deviceId } = decision;
    const control = this.source.control(deviceId);
    // Without its control the inverter can neither take nor confirm a command.
    if (control === undefined) return WAIT;
    // A hand-back under way finishes first, whatever the plan now wants.
    const releasing = decision.kind === 'release' || claim.phase === 'releasing';
    if (this.confirmsByAcceptance(deviceId)) {
      return releasing ? this.releaseStep(deviceId, claim, undefined, nowMs)
        : this.acceptedHoldStep(control, deviceId, claim, setting, nowMs);
    }
    if (setting === undefined) return WAIT;
    if (changedOutside(claim, setting)) return { kind: 'outside_change' };
    return releasing ? this.releaseStep(deviceId, claim, setting, nowMs)
      : this.reportedHoldStep(deviceId, claim, setting, nowMs);
  }

  private acceptedHoldStep(
    control: InverterControlSurface, deviceId: string, claim: InverterZeroExportClaim,
    setting: ZeroExportSetting | undefined, nowMs: number,
  ): Step {
    // One that now takes a watt limit instead is only handed back.
    if (control.kind !== 'zero_export' || control.confirmation.kind !== 'accepted_command') return WAIT;
    const due = claim.phase === 'engaged' ? this.renewDue(deviceId, nowMs, control.confirmation.renewEveryMs)
      // Another limit is either the mode running or one the owner set meanwhile: do not start over it.
      : setting?.kind === 'restorable' && this.startDue(deviceId, nowMs);
    return due ? { kind: 'start', claim } : WAIT;
  }

  private reportedHoldStep(
    deviceId: string, claim: InverterZeroExportClaim, setting: ZeroExportSetting, nowMs: number,
  ): Step {
    if (claim.phase === 'engaged') return WAIT;
    if (setting.kind === 'zero_export') return { kind: 'engaged' };
    return this.startDue(deviceId, nowMs) ? { kind: 'start', claim } : WAIT;
  }

  private firstStep(decision: InverterDecision, setting: ZeroExportSetting | undefined, nowMs: number): Step {
    if (decision.kind !== 'zero_export' || setting?.kind !== 'restorable' || this.claims.has(decision.deviceId)
      || !this.startDue(decision.deviceId, nowMs)) return WAIT;
    return { kind: 'start', claim: {
      kind: 'zero_export', restore: setting.restore, phase: 'engaging', claimedAtMs: nowMs,
    } };
  }

  private releaseStep(
    deviceId: string, claim: InverterZeroExportClaim, reported: ZeroExportSetting | undefined, nowMs: number,
  ): Step {
    const attempts = this.attempts.get(deviceId);
    const stopping = attempts?.command === 'zero_export_stop' ? attempts : undefined;
    if (reported?.kind === 'restorable' && stopping?.acceptedAtMs != null) {
      return { kind: nowMs - stopping.acceptedAtMs >= RELEASE_SETTLE_MS ? 'forget' : 'wait' };
    }
    if (stopping && nowMs < retryAtMs(stopping)) return WAIT;
    return this.canRun(deviceId, 'zero_export_stop') ? { kind: 'stop', claim } : WAIT;
  }

  private startDue(deviceId: string, nowMs: number): boolean {
    const attempts = this.attempts.get(deviceId);
    if (attempts?.command === 'zero_export_start'
      && (attempts.count >= MAX_START_ATTEMPTS || nowMs < retryAtMs(attempts))) return false;
    return this.canStart(deviceId);
  }

  private renewDue(deviceId: string, nowMs: number, renewEveryMs: number): boolean {
    const attempts = this.attempts.get(deviceId);
    // A restart cannot tell when the mode was last started, so it starts it again.
    if (attempts?.command !== 'zero_export_start') return this.canStart(deviceId);
    const dueAtMs = attempts.count === 0 ? attempts.lastAtMs + renewEveryMs : retryAtMs(attempts);
    return nowMs >= dueAtMs && this.canStart(deviceId);
  }

  private canStart(deviceId: string): boolean {
    return !this.source.simulation() && this.source.canLimit(deviceId) && this.canRun(deviceId, 'zero_export_start');
  }

  private canRun(deviceId: string, command: InverterZeroExportCommand['kind']): boolean {
    return this.source.available(deviceId) && this.source.zeroExportRunnable(deviceId, command);
  }

  private async start(
    deviceId: string, claim: InverterZeroExportClaim, isCurrent?: () => boolean,
  ): Promise<boolean> {
    if (isCurrent?.() === false) return false;
    const isNew = !this.claims.has(deviceId);
    if (isNew) this.claims.save(deviceId, claim);
    const send = () => this.send({ kind: 'zero_export_start', deviceId });
    const requested = isCurrent ? await withDeviceWriteFence(() => !isCurrent(), send) : await send();
    if (!requested) {
      if (isNew) this.forget(deviceId);
      return false;
    }
    if (this.confirmsByAcceptance(deviceId)) {
      if (claim.phase !== 'engaged') this.setPhase(deviceId, 'engaged');
      // Accepted: the next start is the renewal, not a retry.
      this.attempts.set(deviceId, {
        command: 'zero_export_start', count: 0, lastAtMs: Date.now(), acceptedAtMs: Date.now(),
      });
    }
    return true;
  }

  private async stop(deviceId: string, claim: InverterZeroExportClaim): Promise<boolean> {
    if (claim.phase !== 'releasing') this.setPhase(deviceId, 'releasing');
    const requested = await this.send({ kind: 'zero_export_stop', deviceId, restore: claim.restore });
    if (requested && this.confirmsByAcceptance(deviceId)) this.forget(deviceId);
    return requested;
  }

  /** Counts the attempt before it goes out: a run that times out may still land. */
  private async send(command: InverterZeroExportCommand): Promise<boolean> {
    const { deviceId, kind } = command;
    const before = this.attempts.get(deviceId);
    const same = before?.command === kind ? before : undefined;
    const attempt: Attempts = {
      command: kind, count: (same?.count ?? 0) + 1, lastAtMs: Date.now(), acceptedAtMs: same?.acceptedAtMs ?? null,
    };
    this.attempts.set(deviceId, attempt);
    const outcome = await this.actuator.apply(command);
    if (!outcome.requested) {
      if (before) this.attempts.set(deviceId, before);
      else this.attempts.delete(deviceId);
      return false;
    }
    this.attempts.set(deviceId, { ...attempt, acceptedAtMs: Date.now() });
    logger.info({ event: 'inverter_command_requested', deviceId, decision: kind, attempt: attempt.count });
    return true;
  }

  private confirmsByAcceptance(deviceId: string): boolean {
    const control = this.source.control(deviceId);
    return control?.kind !== 'zero_export' || control.confirmation.kind === 'accepted_command';
  }

  private setPhase(deviceId: string, phase: InverterZeroExportClaim['phase']): void {
    const claim = this.claims.zeroExport(deviceId);
    if (claim) this.claims.save(deviceId, { ...claim, phase });
  }

  private forget(deviceId: string): void {
    this.claims.forget(deviceId);
    this.attempts.delete(deviceId);
  }
}
