import { readFlowCapabilityWrites, type FlowApiGet, type FlowReadResult } from '../flowApi/readUserFlows';
import { findStandardFlowWriters, type StandardFlowCapability } from '../flowApi/flowConflict';
import { getLogger } from '../logging/logger';
import type { ControlContestOccurrence } from '../ports/controlContest';
import type { DeviceJournal } from '../ports/deviceJournal';
import { readHomeyInsightsTimeline, READ_DEADLINE_MS, READ_TIMED_OUT, withReadDeadline } from './homeyInsightsTimeline';
import type { ShutdownLatch } from '../utils/shutdownLatch';

/** Let both evidence reads finish before the automatic report takes its snapshot. */
export const CONTROL_CONTEST_REPORT_GRACE_MS = READ_DEADLINE_MS + 5_000;
const BEFORE_FIRST_ROUND_MS = 60_000;
const MAX_TIMELINE_ENTRIES = 16;
const MAX_ACTIVE_DEVICES = 2;
const logger = getLogger('diagnostics/control-contest');
const unavailable = (reason: 'timeout' | 'read_failed') => ({ state: 'unavailable' as const, reason });

const CAPABILITIES = {
  on_off: 'onoff',
  temperature: 'target_temperature',
} as const;

export function hasControlContestEvidence(setting: unknown): setting is keyof typeof CAPABILITIES {
  return setting === 'on_off' || setting === 'temperature';
}

/** Collect historical evidence for a reported contest, independently of device control. */
export class ControlContestEvidence {
  private readonly active = new Set<string>();
  private flowRead: Promise<FlowReadResult | typeof READ_TIMED_OUT> | undefined;

  constructor(
    private readonly get: FlowApiGet,
    private readonly journal: DeviceJournal,
    private readonly shutdown: Pick<ShutdownLatch, 'isStopped'>,
  ) {}

  readonly collect = (contest: ControlContestOccurrence): void => {
    if (this.shutdown.isStopped() || !hasControlContestEvidence(contest.setting)) return;
    if (this.active.has(contest.deviceId) || this.active.size >= MAX_ACTIVE_DEVICES) {
      queueMicrotask(() => this.record(contest, { state: 'skipped', reason: 'busy' }));
      return;
    }

    const capability = CAPABILITIES[contest.setting];
    this.active.add(contest.deviceId);
    void Promise.resolve().then(async () => {
      if (this.shutdown.isStopped()) return;
      const [timeline, candidateFlows] = await Promise.all([
        readHomeyInsightsTimeline(this.get, contest.deviceId, capability, {
          fromMs: contest.firstAtMs - BEFORE_FIRST_ROUND_MS,
          // The last round ends when PELS reasserts the command.
          toMs: contest.lastAtMs,
        }, MAX_TIMELINE_ENTRIES),
        this.readCandidates(contest.deviceId, capability),
      ]);
      this.record(contest, { timeline, candidateFlows });
    }).catch(() => {
      this.record(contest, { state: 'unavailable', reason: 'capture_failed' });
    }).finally(() => { this.active.delete(contest.deviceId); });
  };

  private async readCandidates(deviceId: string, capability: StandardFlowCapability) {
    try {
      this.flowRead ??= withReadDeadline(readFlowCapabilityWrites({ get: this.get }))
        .finally(() => { this.flowRead = undefined; });
      const result = await this.flowRead;
      if (result === READ_TIMED_OUT) return unavailable('timeout');
      if (result.status === 'unknown') return unavailable('read_failed');
      return { state: 'available' as const, ...findStandardFlowWriters(result.facts.writes, deviceId, capability) };
    } catch {
      return unavailable('read_failed');
    }
  }

  private record(contest: ControlContestOccurrence, evidence: Readonly<Record<string, unknown>>): void {
    if (this.shutdown.isStopped()) return;
    const { deviceId, setting, firstAtMs, lastAtMs } = contest;
    const event = {
      component: 'diagnostics', event: 'device_control_contest_evidence',
      deviceId, setting, firstAtMs, lastAtMs, ...evidence,
    };
    logger.info(event);
    this.journal.record([deviceId], event);
  }
}
