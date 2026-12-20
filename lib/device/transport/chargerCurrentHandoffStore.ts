import type { SteppedLoadStep } from '../../../packages/contracts/src/types';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { getLogger } from '../../logging/logger';
import type { SettingsPort } from '../../ports/homeyRuntime';
import { readSettingsKeyList } from '../../utils/settingsKeyList';

export const CHARGER_HANDOFF_SETTLE_MS = 120_000;
export const CHARGER_HANDOFF_RECORD_PREFIX = 'charger_current_handoff.';

export type ChargerCurrentHandoffReservation = { carId: string; step: SteppedLoadStep };
type SettlingHandoff = ChargerCurrentHandoffReservation & { kind: 'settling'; untilMs: number };
type HandoffRecord = (ChargerCurrentHandoffReservation & { kind: 'in_flight' }) | SettlingHandoff;
type ReservationRead =
  | { kind: 'clear' }
  | { kind: 'unavailable' }
  | { kind: 'pending'; reservation: ChargerCurrentHandoffReservation };

const logger = getLogger('device/charger-handoff-store');
const keyFor = (chargerId: string): string => `${CHARGER_HANDOFF_RECORD_PREFIX}${chargerId}`;

function parseRecord(value: unknown): HandoffRecord | undefined {
  if (!isUnknownRecord(value) || typeof value.carId !== 'string' || value.carId.length === 0) return undefined;
  const { step } = value;
  if (!isUnknownRecord(step) || typeof step.id !== 'string' || step.id.length === 0
    || !isFiniteNumber(step.planningPowerW) || step.planningPowerW <= 0
    || !isFiniteNumber(step.planningCurrentA) || step.planningCurrentA <= 0) return undefined;
  const reservation = { carId: value.carId, step: {
    id: step.id, planningPowerW: step.planningPowerW, planningCurrentA: step.planningCurrentA,
  } };
  if (value.kind === 'in_flight') return { ...reservation, kind: 'in_flight' };
  if (value.kind === 'settling' && isFiniteNumber(value.untilMs) && value.untilMs > 0) {
    return { ...reservation, kind: 'settling', untilMs: value.untilMs };
  }
  return undefined;
}

/** Reserve the charger's offered power before sending a vehicle-side current increase. */
export class ChargerCurrentHandoffStore {
  private keys: Set<string> | undefined;
  private readonly records = new Map<string, HandoffRecord>();
  private readonly pendingSaves = new Map<string, SettlingHandoff>();

  constructor(private readonly settings: SettingsPort) {}

  read(chargerId: string, nowMs: number): ReservationRead {
    const held = this.records.get(chargerId);
    if (!held) {
      const loaded = this.load(chargerId);
      if (loaded.kind !== 'loaded') return loaded;
      this.records.set(chargerId, loaded.record);
      // The process may have stopped before or after Homey accepted the write.
      if (loaded.record.kind === 'in_flight') this.settle(chargerId, nowMs);
    } else {
      const pendingSave = this.pendingSaves.get(chargerId);
      if (pendingSave) this.saveSettling(chargerId, pendingSave);
    }

    const record = this.records.get(chargerId);
    if (!record) return { kind: 'unavailable' };
    if (record.kind === 'settling' && nowMs >= record.untilMs) {
      this.removeExpired(chargerId);
      return { kind: 'clear' };
    }
    return { kind: 'pending', reservation: { carId: record.carId, step: record.step } };
  }

  private load(chargerId: string): Exclude<ReservationRead, { kind: 'pending' }> | {
    kind: 'loaded'; record: HandoffRecord;
  } {
    if (!this.keys) {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status !== 'resolved') return { kind: 'unavailable' };
      this.keys = new Set(keys.keys);
    }
    const key = keyFor(chargerId);
    if (!this.keys.has(key)) return { kind: 'clear' };
    try {
      const record = parseRecord(this.settings.get(key));
      return record ? { kind: 'loaded', record } : { kind: 'unavailable' };
    } catch { return { kind: 'unavailable' }; }
  }

  begin(chargerId: string, reservation: ChargerCurrentHandoffReservation, nowMs: number): boolean {
    if (this.read(chargerId, nowMs).kind !== 'clear') return false;
    const record = { ...reservation, kind: 'in_flight' } as const;
    try {
      this.settings.set(keyFor(chargerId), record);
    } catch (error) {
      logger.error({ event: 'charger_current_handoff_reservation_write_failed', chargerId, err: error });
      return false;
    }
    this.records.set(chargerId, record);
    return true;
  }

  settle(chargerId: string, nowMs: number): void {
    const record = this.records.get(chargerId);
    if (record?.kind !== 'in_flight') return;
    const settling = { ...record, kind: 'settling', untilMs: nowMs + CHARGER_HANDOFF_SETTLE_MS } as const;
    this.pendingSaves.set(chargerId, settling);
    this.saveSettling(chargerId, settling);
    if (this.pendingSaves.has(chargerId)) {
      logger.error({ event: 'charger_current_handoff_reservation_settlement_failed', chargerId });
    }
  }

  private saveSettling(chargerId: string, record: SettlingHandoff): void {
    try { this.settings.set(keyFor(chargerId), record); } catch { return; }
    this.records.set(chargerId, record);
    this.pendingSaves.delete(chargerId);
  }

  private removeExpired(chargerId: string): void {
    const key = keyFor(chargerId);
    try { this.settings.unset(key); } catch { return; }
    this.records.delete(chargerId);
    this.keys?.delete(key);
  }
}
