import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import type { RecordedDevicePlans } from './deviceCommitment';

type LivePlanProjection = {
  view: ResolvedDeferredObjectiveActivePlansV2;
  roster: DeferredObjectiveRoster;
};

export type ActivePlanLiveReportPorts = {
  project: (plans: RecordedDevicePlans) => LivePlanProjection | null;
  publish: (view: ResolvedDeferredObjectiveActivePlansV2) => Promise<unknown> | undefined;
};

const log = getLogger('deferred_objectives');
const OBSERVATION_REPORT_INTERVAL_MS = 1000;

/** One session's ordered projection of accepted goal, observation and plan state. */
export class ActivePlanLiveReports {
  private readonly sessionId = randomUUID();
  private projection: LivePlanProjection | null | undefined;
  private sequence = 0;
  private publishedSequence = 0;
  private readonly pending = new Set<number>();
  private queued = false;
  private observationTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly readPlans: () => RecordedDevicePlans,
    private readonly ports: ActivePlanLiveReportPorts,
  ) {}

  read(): ResolvedDeferredObjectiveActivePlansV2 {
    const next = this.ports.project(this.readPlans());
    if (!isDeepStrictEqual(this.projection, next)) {
      this.projection = next;
      this.sequence += 1;
    }
    return {
      version: 2,
      plansByDeviceId: next?.view.plansByDeviceId ?? {},
      liveUpdate: { sessionId: this.sessionId, sequence: this.sequence, roster: next?.roster ?? null },
    };
  }

  requestForObservation(): void {
    if (this.closed || this.queued || this.observationTimer) return;
    this.observationTimer = setTimeout(() => this.request(), OBSERVATION_REPORT_INTERVAL_MS);
    this.observationTimer.unref();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.observationTimer);
  }

  request(): void {
    if (this.closed || this.queued) return;
    clearTimeout(this.observationTimer);
    this.observationTimer = undefined;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.closed) void this.publishLatest();
    });
  }

  private async publishLatest(): Promise<void> {
    try {
      const payload = this.read();
      const sequence = this.sequence;
      if (sequence === this.publishedSequence || this.pending.has(sequence)) return;
      const sent = this.ports.publish(payload);
      if (!sent) return;
      this.pending.add(sequence);
      try {
        await sent;
        this.publishedSequence = Math.max(this.publishedSequence, sequence);
      } finally {
        this.pending.delete(sequence);
      }
    } catch (error) {
      log.error({ event: 'deferred_objective_live_report_failed', err: normalizeError(error) });
    }
  }
}
