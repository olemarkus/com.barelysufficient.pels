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
import {
  resolveChargingCarId, resolveChosenRange, type ChargingCarIdentity, type ChargingCurrentRanges,
} from './evChargingCurrentLimitPolicy';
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
  /** The lowest limit an offer lifted in this connection: the levels above it stay trials. */
  liftedLimitA?: number;
};

/**
 * Step-ups above `aboveA` are trials, offered on spare power only; `levelA` is
 * the level tried now, when one is due. Absent when the car's step-ups are
 * ordinary.
 */
export type CarOfferTrial = { aboveA: number; levelA?: number };

type CarOffer = { capA?: number; trial?: CarOfferTrial };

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
    private readonly ranges: ChargingCurrentRanges,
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
   * lowering waits on, the lowest level for a car that takes no level in full
   * or the level above it while that is tried, else the saved limit, or the
   * level above it when its retry is due. Absent when nothing limits the car.
   */
  readCarOfferCapA(chargerId: string, nowMs: number): number | undefined {
    return this.resolveOffer(chargerId, nowMs).capA;
  }

  /**
   * Where the car's step-ups become trials: above its hold at the lowest level,
   * above its saved limit, or above a limit lifted in this connection.
   */
  readCarOfferTrial(chargerId: string, nowMs: number): CarOfferTrial | undefined {
    return this.resolveOffer(chargerId, nowMs).trial;
  }

  /** Whether the charger's car followed a change of its offer in this connection: it takes a share of any offer. */
  followsOffer(chargerId: string): boolean {
    const connection = this.liveConnection(chargerId);
    return connection !== undefined && resolveCarOfferHold(connection.judgement).kind === 'takes_share';
  }

  /** Whether the charger's car charged on clearly less than its offer at the charger's last read. */
  drawsBelowOffer(chargerId: string): boolean {
    const charging = this.liveConnection(chargerId)?.charging;
    return charging !== undefined && isDrawBelowOffer(charging);
  }

  /** Each charging car's next try above its hold or its saved limit, for the probe scheduler. */
  dueRetries(): DueTargetPowerProbe[] {
    return [...this.connections.entries()].flatMap(([deviceId, connection]) => {
      if (connection === 'unplugged' || connection.charging === undefined) return [];
      const hold = resolveCarOfferHold(connection.judgement);
      if (hold.kind === 'held_at_lowest') {
        return connection.charging.offeredA > hold.levelA ? [] : [{ deviceId, dueAtMs: hold.nextTrialAtMs }];
      }
      if (connection.retryOffered || hold.kind !== 'saved') return [];
      const saved = this.store.read(this.subjectOf(deviceId));
      if (!saved) return [];
      return [{ deviceId, dueAtMs: isPlugInRetryDue(connection) ? connection.startedAtMs : saved.nextRetryAtMs }];
    });
  }

  private resolveOffer(chargerId: string, nowMs: number): CarOffer {
    const connection = this.liveConnection(chargerId);
    const hold = connection && resolveCarOfferHold(connection.judgement);
    if (hold?.kind === 'lowering') return { capA: hold.levelA };
    if (hold?.kind === 'held_at_lowest') {
      return this.resolveTrial(chargerId, hold.levelA, nowMs >= hold.nextTrialAtMs);
    }
    if (hold?.kind === 'takes_share') return {};
    const saved = this.store.read(this.subjectOf(chargerId));
    if (!saved) return connection?.liftedLimitA === undefined ? {} : { trial: { aboveA: connection.liftedLimitA } };
    return this.resolveTrial(chargerId, saved.limitA, connection !== undefined && isRetryDue(connection, saved, nowMs));
  }

  /** The car held to `heldA`, or offered the level above it as a trial while one is `due`. */
  private resolveTrial(chargerId: string, heldA: number, due: boolean): CarOffer {
    const charger = this.getChargers().find(({ id }) => id === chargerId);
    const above = charger ? this.ladderOf(charger).filter((levelA) => levelA > heldA) : [];
    if (!due || above.length === 0) return { capA: heldA, trial: { aboveA: heldA } };
    const levelA = Math.min(...above);
    return { capA: levelA, trial: { aboveA: heldA, levelA } };
  }

  /** The levels PELS may offer the charger's car: its ladder within the range the owner chose. */
  private ladderOf(charger: OfferResponseCharger): number[] {
    const { policy } = resolveChosenRange(this.ranges, this.cars, charger.id);
    if (policy.kind === 'hold') return [];
    const { minA, maxA } = policy.kind === 'limited' ? policy.limits : { minA: 0, maxA: Infinity };
    return (charger.steppedLoadProfile?.steps ?? []).flatMap(({ planningCurrentA: levelA }) => (
      levelA !== undefined && levelA > 0 && levelA >= minA && levelA <= maxA ? [levelA] : []));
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
    // Its level is the whole circuit's offer, which its car's own draw says nothing about.
    if (charger.controlAdapter?.chargingInstallation) {
      this.connections.delete(charger.id);
      return;
    }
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
    const step = judgeCarOffer(connection.judgement, reading, this.ladderOf(charger), saved?.limitA);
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
      const liftedA = saved?.limitA;
      return {
        ...connection, liftedRetryCount: saved?.retryCount ?? connection.liftedRetryCount,
        ...(liftedA === undefined ? {} : { liftedLimitA: Math.min(liftedA, connection.liftedLimitA ?? liftedA) }),
      };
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
