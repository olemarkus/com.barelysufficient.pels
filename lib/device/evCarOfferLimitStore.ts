import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getComponentLogger } from '../logging/logger';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { withoutEntries } from '../utils/settingsHolder';
import { isAbsentSetting } from '../utils/settingsKeyList';
import { EV_CAR_OFFER_LIMITS } from '../utils/settingsKeys';
import type { SetupSettingsPort } from './deviceSetupSettings';

/**
 * A car's own charging limit, current per phase on its highest phase, and when
 * an offer above it is tried again. `retryCount` counts the tries it kept.
 */
export type CarOfferLimit = { limitA: number; retryCount: number; nextRetryAtMs: number };

/** Whose limit it is: the car matched on the charger, or the charger's own entry for any other car. */
export type CarOfferSubject = { kind: 'car'; carId: string } | { kind: 'charger'; chargerId: string };

type SavedLimits = { cars: Record<string, CarOfferLimit>; chargers: Record<string, CarOfferLimit> };

const logger = getComponentLogger('devices');

const readLimit = (value: unknown): CarOfferLimit | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  const { limitA, retryCount, nextRetryAtMs } = value;
  if (typeof limitA !== 'number' || !Number.isFinite(limitA) || limitA <= 0) return undefined;
  if (typeof retryCount !== 'number' || !Number.isInteger(retryCount) || retryCount < 0) return undefined;
  if (typeof nextRetryAtMs !== 'number' || !Number.isFinite(nextRetryAtMs) || nextRetryAtMs < 0) return undefined;
  return { limitA, retryCount, nextRetryAtMs };
};

/** A malformed entry is withheld; the others stay usable. */
const readEntries = (value: unknown): Record<string, CarOfferLimit> => (isUnknownRecord(value)
  ? Object.fromEntries(Object.entries(value).flatMap(([id, raw]) => {
    const limit = readLimit(raw);
    return id.length > 0 && limit ? [[id, limit]] : [];
  }))
  : {});

const groupOf = (subject: CarOfferSubject): { group: keyof SavedLimits; id: string } => (
  subject.kind === 'car' ? { group: 'cars', id: subject.carId } : { group: 'chargers', id: subject.chargerId });

/**
 * The runtime-owned `ev_car_offer_limits` map: the limit each car keeps to
 * whatever it is offered, learnt by `EvCarOfferLimits`, and each charger's own
 * entry for a car PELS has not matched. This store is the key's only reader and
 * writer. It reads the key once and holds it; a key listed but unreadable is
 * read again on the next use and never overwritten meanwhile.
 */
export class EvCarOfferLimitStore {
  private saved: SavedLimits | undefined;
  /** The limits as clearable per-device data, by car and by charger. */
  readonly dataHolder: DeviceDataHolder = {
    name: EV_CAR_OFFER_LIMITS,
    deviceIds: () => {
      const saved = this.load();
      return saved ? [...Object.keys(saved.cars), ...Object.keys(saved.chargers)] : null;
    },
    clear: (ids) => this.forgetDevices(ids),
  };

  constructor(private readonly settings: SetupSettingsPort) {}

  read(subject: CarOfferSubject): CarOfferLimit | undefined {
    const { group, id } = groupOf(subject);
    const entries = this.load()?.[group];
    return entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
  }

  /** Saves the subject's limit; `undefined` removes it. */
  write(subject: CarOfferSubject, limit: CarOfferLimit | undefined): void {
    const saved = this.load();
    if (!saved) return;
    const { group, id } = groupOf(subject);
    const { [id]: _replaced, ...others } = saved[group];
    this.persist({ ...saved, [group]: limit ? { ...others, [id]: limit } : others });
  }

  private forgetDevices(ids: ReadonlySet<string>): boolean {
    const saved = this.load();
    if (!saved || !this.settings.set) return false;
    const held = (id: string): boolean => ids.has(id);
    const cars = withoutEntries(saved.cars, held);
    const chargers = withoutEntries(saved.chargers, held);
    if (cars === saved.cars && chargers === saved.chargers) return true;
    const next = { cars: { ...cars }, chargers: { ...chargers } };
    this.settings.set(EV_CAR_OFFER_LIMITS, next);
    this.saved = next;
    return true;
  }

  private persist(next: SavedLimits): void {
    this.saved = next;
    try {
      this.settings.set?.(EV_CAR_OFFER_LIMITS, next);
    } catch (error) {
      logger.error({ event: 'ev_car_offer_limits_write_failed', err: error });
    }
  }

  private load(): SavedLimits | undefined {
    if (this.saved) return this.saved;
    let raw: unknown;
    try {
      raw = this.settings.get(EV_CAR_OFFER_LIMITS);
    } catch {
      return undefined;
    }
    if (isUnknownRecord(raw)) {
      this.saved = { cars: readEntries(raw.cars), chargers: readEntries(raw.chargers) };
    } else if (isAbsentSetting(this.settings, EV_CAR_OFFER_LIMITS, raw)) {
      this.saved = { cars: {}, chargers: {} };
    }
    return this.saved;
  }
}
