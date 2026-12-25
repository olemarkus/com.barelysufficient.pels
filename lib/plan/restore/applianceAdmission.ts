import { compareTextByCodeUnits } from '../../../packages/shared-domain/src/textOrder';
import type { ApplianceAdmissionRequest, ApplianceAdmissionVerdict } from '../../ports/appliance';
import type { ApplianceAdmissionEntry } from '../applianceAdmissionInbox';
import type { RestoreHeadroomLedger } from './headroomLedger';
import { APPLIANCE_LEDGER_FOOTPRINT, decideLastResortStart } from './lastResort';
import type { RestoreCycle } from './types';

/**
 * The order appliance requests are tried in, stated here and nowhere else.
 * Every request is tried first in a pass that may restore at all, ahead of
 * the last-resort relay target, an above-limit relay and ordinary restores
 * (`applyRestorePlan` calls `tryFirst` before the pass's own lane). Among
 * them a resume goes before a start, then the earlier session, then the
 * appliance id, so two builds order the same requests alike. Waiting holds
 * nothing and never swaps: only an admitted request holds other restores, as
 * a last-resort start does.
 */
const APPLIANCE_ACTION_ORDER: Readonly<Record<ApplianceAdmissionRequest['action'], number>> = { resume: 0, start: 1 };

const inTurn = (left: ApplianceAdmissionEntry, right: ApplianceAdmissionEntry): number => (
  APPLIANCE_ACTION_ORDER[left.request.action] - APPLIANCE_ACTION_ORDER[right.request.action]
  || left.request.sinceMs - right.request.sinceMs
  || compareTextByCodeUnits(left.request.deviceId, right.request.deviceId)
);

/**
 * One restore pass's appliance requests: at most one is admitted per build,
 * by the last-resort rule (`decideLastResortStart`) against the pass's own
 * ledger. Every request the pass saw gets a verdict.
 */
export class ApplianceRestoreTurns {
  private admittedRequest: ApplianceAdmissionRequest | null = null;

  constructor(private readonly entries: readonly ApplianceAdmissionEntry[]) {}

  /** The request this pass admitted, or `null`. */
  get admitted(): ApplianceAdmissionRequest | null {
    return this.admittedRequest;
  }

  /** Try the requests in turn; the first that fits is admitted and spends the ledger. */
  tryFirst(cycle: RestoreCycle, ledger: RestoreHeadroomLedger): ApplianceAdmissionRequest | null {
    if (this.admittedRequest !== null) return null;
    const due = this.entries.filter(({ admissible }) => admissible).sort(inTurn);
    for (const { request } of due) {
      const availableKw = ledger.availableFor(APPLIANCE_LEDGER_FOOTPRINT);
      const decision = decideLastResortStart(cycle, { kind: 'appliance', request }, availableKw);
      if (decision.kind !== 'admitted') continue;
      if (availableKw !== null) ledger.commit(APPLIANCE_LEDGER_FOOTPRINT, decision.neededKw);
      this.admittedRequest = request;
      return request;
    }
    return null;
  }

  verdicts(): ApplianceAdmissionVerdict[] {
    return this.entries.map(({ request }) => ({ request, admitted: request === this.admittedRequest }));
  }
}
