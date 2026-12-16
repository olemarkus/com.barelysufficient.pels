/**
 * Watches for a car that takes no power after its charger started offering it:
 * the charger was switched on, its current was raised from 0 A, or the car was
 * plugged into a charger that was already on, and no current has flowed since.
 *
 * PELS cannot see why. The car may be asleep, at its own charge limit, or
 * waiting for its own schedule, so the event and the card state only what was
 * observed (`notes/ev-charger-state-copy.md`).
 *
 * The counterpart of the self-stop watcher (`evCarLinkSelfStop.ts`), which
 * covers a car that stopped after current had flowed. This one needs no car
 * link, so it runs on its own tick for every charger.
 *
 * An offer PELS did not see begin proves nothing: after a restart the car may
 * already have charged and finished on it. Such an offer is never reported.
 */
import type { EvCarLinkEvent } from './evCarLinkEvents';
import type { EvCarLinkChargerView } from './evCarLinkChargerView';
import type { UnansweredCarStart } from '../ports/carWake';
import type {
    EvChargingState, ReportedStepObservedProbe, SteppedLoadDescriptorProbe,
} from '../../packages/contracts/src/types';
import { EV_CAR_LINK_IDLE_POWER_W } from './evCarLink';
import { isSteppedLoadOffStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { isEvPlugStateConnected, resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';

/** Longer than the 5 minutes an Easee holds a charger before it offers the car a raised current. */
export const EV_NO_DRAW_AFTER_MS = 10 * 60 * 1000;

/** A charger as this watch reads it. */
export type NoDrawCharger = Pick<
    EvCarLinkChargerView, 'id' | 'name' | 'evChargingState' | 'measuredPowerW' | 'controlOn'
> & {
    /** Whether the charger's own current or power setting lets a car charge (`isChargingLevelSet`). */
    chargingLevelSet: boolean;
};

/**
 * A charger's switch can read on while its current is 0 A, which is how PELS
 * pauses some chargers; nothing is on offer then. A charger with levels that has
 * not reported which one it is at offers nothing PELS can vouch for.
 */
export const isChargingLevelSet = (charger: SteppedLoadDescriptorProbe & ReportedStepObservedProbe): boolean => (
    charger.steppedLoadProfile === undefined
    || (charger.reportedStepId !== undefined
        && !isSteppedLoadOffStep(charger.steppedLoadProfile, charger.reportedStepId))
);

/** The car linked to a charger, as this watch needs it. */
export type NoDrawLinkedCar = {
    carId: string;
    carName: string;
    chargingState: EvChargingState;
    atChargeLimit: boolean;
};

type EvNoDrawEndReason = Extract<EvCarLinkEvent, { event: 'ev_no_draw_ended' }>['reason'];

type WaitingOffer = { kind: 'waiting'; sinceMs: number; reported: boolean };

type Offer =
    /** Already running when PELS first read the charger. */
    | { kind: 'begun_unseen' }
    /** The car drew power on it, or ended the session. */
    | { kind: 'answered' }
    | WaitingOffer;

type Connection = {
    sinceMs: number;
    /** When the car last drew power in this connection; absent when it never did. */
    lastDrawAtMs?: number;
    /** Whether PELS's latest command in this connection was to charge. */
    startedByPels: boolean;
    /** Absent while the charger offers the car nothing. */
    offer?: Offer;
};

type ChargerRecord = { kind: 'unplugged' } | ({ kind: 'connected' } & Connection);

export type EvNoDrawWatchDeps = {
    emit: (event: EvCarLinkEvent) => void;
    getChargers: () => readonly NoDrawCharger[];
    getLinkedCar: (chargerId: string) => NoDrawLinkedCar | undefined;
    /** The Homey driver of a device, which tells its integration and model family. */
    getDriverId: (deviceId: string) => string | undefined;
};

const isDrawing = (charger: NoDrawCharger): boolean => (
    charger.evChargingState === 'plugged_in_charging'
    || (charger.measuredPowerW !== undefined && charger.measuredPowerW > EV_CAR_LINK_IDLE_POWER_W)
);

/** Whether the charger holds current out to the car: on, at a charging level, and not waiting on its own account. */
const isOffering = (charger: NoDrawCharger): boolean => (
    charger.controlOn && charger.chargingLevelSet && charger.evChargingState !== 'plugged_in_waiting_for_charger'
);

/** Whether the car has yet to answer an offer; a finished or car-stopped session is its answer. */
const awaitsCar = (charger: NoDrawCharger): boolean => {
    const action = resolveEvChargeAction(charger.evChargingState);
    return action === 'start' || action === 'resume';
};

export class EvNoDrawWatch {
    private readonly records = new Map<string, ChargerRecord>();

    constructor(private readonly deps: EvNoDrawWatchDeps) {}

    /** Whether the charger's current offer has gone unanswered for {@link EV_NO_DRAW_AFTER_MS}. */
    isUnanswered(chargerId: string): boolean {
        const record = this.records.get(chargerId);
        return record?.kind === 'connected' && record.offer?.kind === 'waiting' && record.offer.reported;
    }

    /** PELS's own charging commands, so a car is woken only for a start PELS sent. */
    noteCommand(chargerId: string, command: 'start' | 'stop'): void {
        const record = this.records.get(chargerId);
        if (record?.kind !== 'connected') return;
        this.records.set(chargerId, { ...record, startedByPels: command === 'start' });
    }

    /** The unanswered offers PELS started, where the linked car may still want to charge. */
    unansweredPelsStarts(): UnansweredCarStart[] {
        return [...this.records].flatMap(([chargerId, record]) => {
            if (record.kind !== 'connected' || !record.startedByPels || !this.isUnanswered(chargerId)) return [];
            const car = this.deps.getLinkedCar(chargerId);
            if (car === undefined || car.atChargeLimit || car.chargingState === 'plugged_in_finished') return [];
            return [{ chargerId, carId: car.carId, idleSinceMs: record.lastDrawAtMs ?? record.sinceMs }];
        });
    }

    tick(nowMs: number): void {
        const chargers = this.deps.getChargers();
        const listed = new Set(chargers.map((charger) => charger.id));
        for (const id of this.records.keys()) if (!listed.has(id)) this.records.delete(id);
        for (const charger of chargers) this.observe(charger, nowMs);
    }

    private observe(charger: NoDrawCharger, nowMs: number): void {
        const previous = this.records.get(charger.id);
        const { offer, ...connection }: Connection = previous?.kind === 'connected'
            ? previous : { sinceMs: nowMs, startedByPels: false };
        const { lastDrawAtMs } = connection;
        const setOffer = (next: Offer): void => {
            this.records.set(charger.id, { ...connection, kind: 'connected', offer: next });
        };
        if (!isEvPlugStateConnected(charger.evChargingState)) {
            this.reportEnd(charger, offer, 'unplugged', nowMs);
            this.records.set(charger.id, { kind: 'unplugged' });
        } else if (isDrawing(charger)) {
            this.reportEnd(charger, offer, 'charging', nowMs);
            this.records.set(charger.id, {
                ...connection, kind: 'connected', lastDrawAtMs: nowMs, offer: { kind: 'answered' },
            });
        } else if (!isOffering(charger)) {
            this.reportEnd(charger, offer, 'offer_withdrawn', nowMs);
            this.records.set(charger.id, { ...connection, kind: 'connected' });
        } else if (!awaitsCar(charger)) {
            this.reportEnd(charger, offer, 'session_ended', nowMs);
            setOffer({ kind: 'answered' });
        } else if (offer === undefined) {
            setOffer(previous === undefined
                ? { kind: 'begun_unseen' } : { kind: 'waiting', sinceMs: nowMs, reported: false });
        } else if (offer.kind === 'waiting' && this.reportIfDue(charger, offer, lastDrawAtMs, nowMs)) {
            setOffer({ ...offer, reported: true });
        }
    }

    /** Says once that the offer went unanswered; true when it did. */
    private reportIfDue(
        charger: NoDrawCharger, offer: WaitingOffer, lastDrawAtMs: number | undefined, nowMs: number,
    ): boolean {
        if (offer.reported || nowMs - offer.sinceMs < EV_NO_DRAW_AFTER_MS) return false;
        // Without a power reading PELS cannot say the car draws nothing.
        if (charger.measuredPowerW === undefined) return false;
        const car = this.deps.getLinkedCar(charger.id);
        if (car?.atChargeLimit) return false;
        const chargerDriverId = this.deps.getDriverId(charger.id);
        const carDriverId = car && this.deps.getDriverId(car.carId);
        this.deps.emit({
            component: 'devices',
            event: 'ev_no_draw_after_start',
            chargerId: charger.id,
            chargerName: charger.name,
            ...(chargerDriverId === undefined ? {} : { chargerDriverId }),
            ...(car === undefined ? {} : { carId: car.carId, carName: car.carName }),
            ...(carDriverId === undefined ? {} : { carDriverId }),
            chargerState: charger.evChargingState,
            chargerPowerW: charger.measuredPowerW,
            offeredForMs: nowMs - offer.sinceMs,
            ...(lastDrawAtMs === undefined ? {} : { idleBeforeOfferMs: offer.sinceMs - lastDrawAtMs }),
        });
        return true;
    }

    private reportEnd(
        charger: NoDrawCharger, offer: Offer | undefined, reason: EvNoDrawEndReason, nowMs: number,
    ): void {
        if (offer?.kind !== 'waiting' || !offer.reported) return;
        this.deps.emit({
            component: 'devices', event: 'ev_no_draw_ended', chargerId: charger.id, chargerName: charger.name,
            reason, offeredForMs: nowMs - offer.sinceMs,
        });
    }
}
