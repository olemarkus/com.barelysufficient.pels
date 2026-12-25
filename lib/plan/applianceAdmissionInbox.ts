import {
  APPLIANCE_TICK_INTERVAL_MS, type ApplianceAdmissionRequest, type ApplianceAdmissionVerdict,
} from '../ports/appliance';

/**
 * How long an appliance's request may hold the home's other restores, stated
 * here and nowhere else: two appliance ticks, so the tick after the build
 * that admitted a request reads the verdict with a tick to spare.
 *
 * - A submission counts for this long after it arrived. An appliance owner
 *   that stops ticking leaves nothing standing.
 * - A request is admitted for at most this long in one unbroken run of
 *   builds that admit it. A build that does not admit it ends the run, so a
 *   request that waits again for room can be admitted afresh. Past the
 *   bound the same request reads not admitted until the owner has left it
 *   out for this long and submits it afresh, so a start that was admitted and
 *   never went out cannot hold the home again and again.
 */
export const APPLIANCE_ADMISSION_GRANT_MS = 2 * APPLIANCE_TICK_INTERVAL_MS;

/** One request as a build may judge it: `admissible` is false once its grant has run out. */
export type ApplianceAdmissionEntry = { request: ApplianceAdmissionRequest; admissible: boolean };

type RequestRecord = { firstAdmittedAtMs: number | null; lastSubmittedAtMs: number };

const withinGrant = ({ firstAdmittedAtMs }: RequestRecord, nowMs: number): boolean => (
  firstAdmittedAtMs === null || nowMs - firstAdmittedAtMs <= APPLIANCE_ADMISSION_GRANT_MS
);

const requestKey = (request: ApplianceAdmissionRequest): string => JSON.stringify([
  request.deviceId, request.action, request.sinceMs, request.maximumW, request.limitedAtMs,
]);

/**
 * The start and resume requests the appliance owner stands on, as the planner
 * judges them (`notes/appliance-programs.md`). The owner replaces the whole
 * set after every tick; the planner reads it once per build and notes the
 * request it admitted. Held in memory only: after a restart nothing stands
 * until the owner's first tick.
 */
export class ApplianceAdmissionInbox {
  private latest: { requests: readonly ApplianceAdmissionRequest[]; atMs: number } | null = null;
  private readonly records = new Map<string, RequestRecord>();

  submit(requests: readonly ApplianceAdmissionRequest[], nowMs: number): void {
    this.latest = { requests, atMs: nowMs };
    for (const request of requests) {
      const key = requestKey(request);
      const firstAdmittedAtMs = this.records.get(key)?.firstAdmittedAtMs ?? null;
      this.records.set(key, { firstAdmittedAtMs, lastSubmittedAtMs: nowMs });
    }
    for (const [key, record] of this.records) {
      if (nowMs - record.lastSubmittedAtMs > APPLIANCE_ADMISSION_GRANT_MS) this.records.delete(key);
    }
  }

  /** The requests a build at `nowMs` judges: none once the latest submission is older than the grant. */
  read(nowMs: number): readonly ApplianceAdmissionEntry[] {
    const { latest } = this;
    if (latest === null || nowMs - latest.atMs > APPLIANCE_ADMISSION_GRANT_MS) return [];
    return latest.requests.map((request) => {
      const record = this.records.get(requestKey(request));
      return { request, admissible: record === undefined || withinGrant(record, nowMs) };
    });
  }

  /**
   * What a build decided on the requests it read: an admitted one's grant runs
   * from the first build of its unbroken run; one it did not admit while its
   * grant still held starts no run. A request past its grant stays there.
   */
  noteVerdicts(verdicts: readonly ApplianceAdmissionVerdict[], nowMs: number): void {
    for (const { request, admitted } of verdicts) {
      const record = this.records.get(requestKey(request));
      if (record === undefined) continue;
      if (admitted) record.firstAdmittedAtMs ??= nowMs;
      else if (withinGrant(record, nowMs)) record.firstAdmittedAtMs = null;
    }
  }
}
