/**
 * The one owner of whether the car on a charger takes the current it is
 * offered. Each connection is judged on the charger's readings
 * (`evCarOfferJudgement.ts`); a limit the car keeps is saved for the car
 * matched on the charger, or for the charger itself when none is
 * (`evCarOfferLimitStore.ts`), and an offer above it is tried again on the
 * probe back-off and at once at every plug-in.
 */
import { isEvPlugStateConnected, resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import { getComponentLogger } from '../logging/logger';
import { resolveTargetPowerProbeRetryAtMs } from '../ports/targetPowerReachabilityOwner';
import {
  judgeCarOffer, resolveCarOfferHold, startCarOfferJudgement, type CarOfferHold, type CarOfferJudgement,
  type CarOfferReading, type CarOfferStep,
} from './evCarOfferJudgement';
import type { CarOfferLimit, CarOfferSubject, EvCarOfferLimitStore } from './evCarOfferLimitStore';
import { resolveChargingCarId, type ChargingCarIdentity } from './evChargingCurrentLimitPolicy';
import { isDrawBelowOffer, readEvOfferDraw, type EvOfferDraw, type OfferResponseCharger } from './evOfferReading';
import type { DueTargetPowerProbe } from './targetPowerProbeScheduler';

const logger = getComponentLogger('devices');

type Connection = {
  judgement: CarOfferJudgement;
  startedAtMs: number;
  /** PELS saw the car plug in; a car already plugged in when PELS started was not. */
  pluggedIn: boolean;
  /** The offer and draw of the last reading, absent when it was not of a car charging. */
  charging?: EvOfferDraw;
  /** An offer above the saved limit was made since this connection last confirmed one. */
  retryOffered: boolean;
  /** This connection confirmed a limit. */
  confirmed: boolean;
  /** The tries kept by the limit an offer lifted in this connection, for the limit learnt after it. */
  liftedRetryCount?: number;
};

const ladderOf = (charger: OfferResponseCharger): number[] => (charger.steppedLoadProfile?.steps ?? [])
  .flatMap((step) => (step.planningCurrentA !== undefined && step.planningCurrentA > 0 ? [step.planningCurrentA] : []));

const readCarOfferReading = (charger: OfferResponseCharger, atMs: number): CarOfferReading | undefined => {
  if (!charger.chargerPhaseCurrentsA) return { kind: 'no_phase_currents', atMs };
  if (charger.evChargingState === undefined || resolveEvChargeAction(charger.evChargingState) !== 'keep') {
    return { kind: 'not_charging', atMs };
  }
  const offer = readEvOfferDraw(charger);
  return offer && { kind: 'charging', atMs, ...offer };
};

const subjectFields = (subject: CarOfferSubject) => (subject.kind === 'car' ? { carId: subject.carId } : {});

export class EvCarOfferLimits {
  /** `unplugged` is a charger seen with no car connected; a connection after it began with a plug-in. */
  private readonly connections = new Map<string, Connection | 'unplugged'>();

  constructor(
    private readonly getChargers: () => readonly OfferResponseCharger[],
    private readonly store: Pick<EvCarOfferLimitStore, 'read' | 'write' | 'prune'>,
    private readonly cars: ChargingCarIdentity,
  ) {}

  /**
   * Takes the chargers a device read just committed. Only a read is a new
   * observation of the car's draw: between reads the last answer holds, so
   * nothing is judged on a clock.
   */
  observeRead(readDeviceIds: readonly string[], nowMs: number): void {
    const chargers = this.getChargers();
    const listed = new Set(chargers.map(({ id }) => id));
    for (const id of this.connections.keys()) if (!listed.has(id)) this.connections.delete(id);
    const read = new Set(readDeviceIds);
    for (const charger of chargers) if (read.has(charger.id)) this.observeCharger(charger, nowMs);
  }

  /** Drops the limits of cars and chargers Homey no longer lists. */
  prune(homeyDeviceIds: ReadonlySet<string>): void { this.store.prune(homeyDeviceIds); }

  /**
   * The highest current per phase to offer the car on the charger: the level a
   * lowering waits on, the lowest level for a car that takes no level in full,
   * else the saved limit, or the level above it when its retry is due. Absent
   * when nothing limits the car.
   */
  readCarOfferCapA(chargerId: string, nowMs: number): number | undefined {
    return this.resolveOffer(chargerId, nowMs)?.capA;
  }

  /**
   * The level above the car's saved limit while its retry is open: a trial,
   * offered on spare power only. Absent while no retry is open.
   */
  readCarOfferRetryA(chargerId: string, nowMs: number): number | undefined {
    const offer = this.resolveOffer(chargerId, nowMs);
    return offer?.retry ? offer.capA : undefined;
  }

  /** Whether the charger's car charged on clearly less than its offer at the charger's last read. */
  drawsBelowOffer(chargerId: string): boolean {
    const charging = this.liveConnection(chargerId)?.charging;
    return charging !== undefined && isDrawBelowOffer(charging);
  }

  /** Each charging car's next try above its saved limit, for the probe scheduler. */
  dueRetries(): DueTargetPowerProbe[] {
    return [...this.connections.entries()].flatMap(([deviceId, connection]) => {
      if (connection === 'unplugged' || connection.charging === undefined || connection.retryOffered) return [];
      if (resolveCarOfferHold(connection.judgement).kind !== 'saved') return [];
      const saved = this.store.read(this.subjectOf(deviceId));
      if (!saved) return [];
      return [{ deviceId, dueAtMs: isPlugInRetryDue(connection) ? connection.startedAtMs : saved.nextRetryAtMs }];
    });
  }

  private resolveOffer(chargerId: string, nowMs: number): { capA: number; retry: boolean } | undefined {
    const connection = this.liveConnection(chargerId);
    const hold = connection && resolveCarOfferHold(connection.judgement);
    if (hold?.kind === 'lowering' || hold?.kind === 'held_at_lowest') return { capA: hold.levelA, retry: false };
    if (hold?.kind === 'takes_share') return undefined;
    const saved = this.store.read(this.subjectOf(chargerId));
    if (!saved) return undefined;
    if (!connection || !isRetryDue(connection, saved, nowMs)) return { capA: saved.limitA, retry: false };
    const charger = this.getChargers().find(({ id }) => id === chargerId);
    const above = charger ? ladderOf(charger).filter((levelA) => levelA > saved.limitA) : [];
    return above.length > 0 ? { capA: Math.min(...above), retry: true } : { capA: saved.limitA, retry: false };
  }

  private liveConnection(chargerId: string): Connection | undefined {
    const connection = this.connections.get(chargerId);
    return connection === 'unplugged' ? undefined : connection;
  }

  private subjectOf(chargerId: string): CarOfferSubject {
    const carId = resolveChargingCarId(this.cars, chargerId);
    return carId === undefined ? { kind: 'charger', chargerId } : { kind: 'car', carId };
  }

  private observeCharger(charger: OfferResponseCharger, nowMs: number): void {
    const { evChargingState } = charger;
    if (evChargingState === undefined) return;
    const known = this.connections.get(charger.id);
    if (!isEvPlugStateConnected(evChargingState)) {
      this.connections.set(charger.id, 'unplugged');
      return;
    }
    const connection: Connection = known === undefined || known === 'unplugged' ? {
      judgement: startCarOfferJudgement(), startedAtMs: nowMs, pluggedIn: known === 'unplugged',
      retryOffered: false, confirmed: false,
    } : known;
    const reading = readCarOfferReading(charger, nowMs);
    if (!reading) {
      this.connections.set(charger.id, connection);
      return;
    }
    const subject = this.subjectOf(charger.id);
    const saved = this.store.read(subject);
    const step = judgeCarOffer(connection.judgement, reading, ladderOf(charger), saved?.limitA);
    const { charging: _last, ...rest } = connection;
    const observed: Connection = {
      ...rest,
      judgement: step.judgement,
      ...(reading.kind === 'charging' ? { charging: { offeredA: reading.offeredA, drawA: reading.drawA } } : {}),
      retryOffered: connection.retryOffered
        || (reading.kind === 'charging' && saved !== undefined && reading.offeredA > saved.limitA),
    };
    this.connections.set(charger.id, this.settle(charger.id, observed, step, subject, saved, nowMs));
    logHoldChange(charger.id, resolveCarOfferHold(connection.judgement), step, reading);
  }

  /** Saves what the step settled for the subject's limit, and what the connection keeps of it. */
  private settle(
    deviceId: string,
    connection: Connection,
    { verdict, change }: CarOfferStep,
    subject: CarOfferSubject,
    saved: CarOfferLimit | undefined,
    nowMs: number,
  ): Connection {
    if (change === 'follows_offer') {
      logger.info({ event: 'ev_car_offer_followed', deviceId, ...subjectFields(subject) });
      return connection;
    }
    if (change === 'limit_lifted') {
      this.store.write(subject, undefined);
      logger.info({ event: 'ev_car_offer_limit_lifted', deviceId, ...subjectFields(subject), limitA: saved?.limitA });
      return { ...connection, liftedRetryCount: saved?.retryCount ?? connection.liftedRetryCount };
    }
    if (change !== 'limit_confirmed' || verdict.kind !== 'limited') return connection;
    const retryCount = resolveRetryCount(connection, saved);
    const limit = {
      limitA: verdict.levelA, retryCount, nextRetryAtMs: resolveTargetPowerProbeRetryAtMs(nowMs, retryCount + 1),
    };
    this.store.write(subject, limit);
    logger.info({ event: 'ev_car_offer_limit_confirmed', deviceId, ...subjectFields(subject), ...limit });
    const { liftedRetryCount: _used, ...kept } = connection;
    return { ...kept, retryOffered: false, confirmed: true };
  }
}

/** Logs a lowering or a hold at the lowest level as it begins, and a hold as it ends. */
const logHoldChange = (
  deviceId: string, before: CarOfferHold, { judgement, verdict }: CarOfferStep, reading: CarOfferReading,
): void => {
  const after = resolveCarOfferHold(judgement);
  const offer = reading.kind === 'charging' ? { offeredA: reading.offeredA, drawA: reading.drawA } : {};
  if (verdict.kind === 'limited' && !verdict.confirmed && before.kind !== 'lowering') {
    logger.info({ event: 'ev_car_offer_limited', deviceId, levelA: verdict.levelA, ...offer });
  } else if (after.kind === 'held_at_lowest' && before.kind !== 'held_at_lowest') {
    logger.info({ event: 'ev_car_offer_held_at_lowest', deviceId, levelA: after.levelA, ...offer });
  } else if (before.kind === 'held_at_lowest' && after.kind !== 'held_at_lowest') {
    logger.info({ event: 'ev_car_offer_hold_released', deviceId, ...offer });
  }
};

/** A plug-in clears the count: the first limit a plugged-in connection confirms starts the back-off afresh. */
const isPlugInRetryDue = (connection: Connection): boolean => connection.pluggedIn && !connection.confirmed;

const isRetryDue = (connection: Connection, saved: CarOfferLimit, nowMs: number): boolean => (
  isPlugInRetryDue(connection) || saved.nextRetryAtMs <= nowMs);

/**
 * A limit kept through a try above it counts one more try than the limit it
 * replaces, including one lifted earlier in the same connection; any other
 * limit starts at none.
 */
const resolveRetryCount = (connection: Connection, saved: CarOfferLimit | undefined): number => {
  if (isPlugInRetryDue(connection)) return 0;
  const tried = connection.liftedRetryCount ?? saved?.retryCount;
  return tried !== undefined && connection.retryOffered ? tried + 1 : 0;
};
