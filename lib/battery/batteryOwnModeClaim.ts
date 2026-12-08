import type { BatteryControlRead, BatteryLeverRead, BatteryOwnModeOutcome } from '../ports/batteryControlOwner';
import type { StorageControlBinding } from '../ports/storageCommand';
import type { BatteryClaimRecord, BatteryClaimStore } from './batteryClaimStore';
import type { WriteAdmission } from './batteryClaimStanding';
import type { SentSetpoints } from './sentSetpoints';

type NativeBalanceRead = Extract<BatteryControlRead, { kind: 'app_actions' }>;
type OwnModeFacts = Pick<Extract<BatteryLeverRead, { kind: 'setpoint' }>, 'sent' | 'ownModeBalancesMeter' | 'ownMode'>;

export type OwnModeWrite = (
  control: Extract<StorageControlBinding, { kind: 'app_actions' }>,
) => Promise<'sent' | 'skipped'>;

function supportsNativeBalancing(battery: BatteryControlRead): battery is NativeBalanceRead {
  return battery.kind === 'app_actions' && battery.ownModeBalancesMeter;
}

export function reportedOwnMode(battery: BatteryControlRead): string | undefined {
  if (!supportsNativeBalancing(battery)) return undefined;
  const mode = battery.controlMode;
  if (mode.kind === 'own') return mode.mode;
  return mode.kind === 'homey' ? 'passive' : 'unknown';
}

function readModeObservation(battery: NativeBalanceRead): OwnModeFacts['ownMode'] {
  const mode = battery.controlMode;
  if (mode.kind === 'unreported' || mode.observedAtMs === undefined) return undefined;
  return { mode: mode.kind === 'homey' ? 'passive' : mode.mode, observedAtMs: mode.observedAtMs };
}

/** The claimed battery's native balancing command, dispatched inside the owner's write queue. */
export class BatteryOwnModeClaim {
  constructor(private readonly store: BatteryClaimStore, private readonly sent: SentSetpoints) {}

  readClaimedDeviceIds(): readonly string[] {
    const claims = this.store.load();
    if (claims.status !== 'loaded') return [];
    return [...claims.records].flatMap(([id, record]) => (
      record.kind === 'app_actions' && record.ownModeSinceMs !== undefined ? [id] : []
    ));
  }

  readFacts(deviceId: string, battery: BatteryControlRead, record: BatteryClaimRecord | undefined): OwnModeFacts {
    const sent = this.sent.read(deviceId);
    if (!supportsNativeBalancing(battery)) return { ownModeBalancesMeter: false, sent };
    const ownMode = readModeObservation(battery);
    const restored = record?.kind === 'app_actions' ? record.ownModeSinceMs : undefined;
    return {
      ownModeBalancesMeter: true,
      ...(ownMode === undefined ? {} : { ownMode }),
      sent: sent.kind === 'none' && restored !== undefined ? { kind: 'own_mode', sentAtMs: restored } : sent,
    };
  }

  async dispatch(
    deviceId: string, battery: BatteryControlRead, afterMs: number,
    admit: () => WriteAdmission, write: OwnModeWrite,
  ): Promise<BatteryOwnModeOutcome> {
    if (!supportsNativeBalancing(battery)) return { status: 'refused', reason: 'not_drivable' };
    const claims = this.store.load();
    const record = claims.status === 'loaded' ? claims.records.get(deviceId) : undefined;
    const mayAdopt = this.mayAdopt(deviceId, record);
    const admission = admit();
    if (admission.status === 'refused') return admission;
    if (admission.control.kind !== 'app_actions') return { status: 'refused', reason: 'not_drivable' };
    const mode = readModeObservation(battery);
    if (mayAdopt && mode?.mode === 'auto' && mode.observedAtMs > afterMs) {
      this.note(deviceId, mode.observedAtMs);
      return { status: 'dispatched', result: 'already_auto', observedAtMs: mode.observedAtMs };
    }
    const sentAtMs = Date.now();
    const result = await write(admission.control);
    if (result === 'sent') this.note(deviceId, sentAtMs);
    return { status: 'dispatched', result };
  }

  private mayAdopt(deviceId: string, record: BatteryClaimRecord | undefined): boolean {
    // A restarted Passive claim could still show the Auto report that preceded its last command.
    return this.sent.read(deviceId).kind !== 'none' || record === undefined
      || (record.kind === 'app_actions' && record.ownModeSinceMs !== undefined);
  }

  private note(deviceId: string, sentAtMs: number): void {
    this.sent.noteOwnMode(deviceId, sentAtMs);
    this.store.noteOwnMode(deviceId, sentAtMs);
  }
}
