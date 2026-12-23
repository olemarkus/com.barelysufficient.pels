/**
 * Watches whether a car's draw follows the current its charger offers.
 *
 * A car drawing well under its offer is either limiting itself, and gains
 * nothing from a higher offer, or it always takes a fixed share or a fixed
 * amount less than it is offered, and does. One reading cannot tell them apart;
 * the draw at two different offers in the same connection can.
 */
import type {
    EvObservedProbe, ReportedStepObservedProbe, SteppedLoadDescriptorProbe,
} from '../../packages/contracts/src/types';
import { isEvPlugStateConnected, resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';

/** An offer shorter than this may end before the car has answered it (14-30 s on an Easee). */
export const EV_OFFER_SETTLE_MS = 60 * 1000;

/** The share of a change in offer the draw has to move by: a car set to 60 % follows, meter noise does not. */
const FOLLOWING_SHARE = 1 / 3;

/** A car drawing under this share of its offer takes less than it is offered. */
const FULL_DRAW_SHARE = 0.85;

/** A charger's offered current and the current its car draws on the highest phase. */
export type EvOfferDraw = { offeredA: number; drawA: number };

export type OfferResponseCharger = { id: string } & Partial<EvObservedProbe>
    & SteppedLoadDescriptorProbe & ReportedStepObservedProbe & { chargerPhaseCurrentsA?: readonly number[] };

/** Whether the car leaves a clear part of its offer untaken; the plan and the card share this answer. */
export const isDrawBelowOffer = (offer: EvOfferDraw): boolean => offer.drawA < offer.offeredA * FULL_DRAW_SHARE;

type OfferRecord = EvOfferDraw & {
    /** When the offer began; absent when it already ran as PELS first read the charger. */
    sinceMs?: number;
    /** The last settled offer before this one; absent when this connection has had only one. */
    previous?: EvOfferDraw;
};

/** What the charger offers and its car takes; absent while it does not charge or does not report both. */
export const readEvOfferDraw = (charger: OfferResponseCharger): EvOfferDraw | undefined => {
    const { evChargingState } = charger;
    if (evChargingState === undefined || resolveEvChargeAction(evChargingState) !== 'keep') return undefined;
    const currents = charger.chargerPhaseCurrentsA;
    const offeredA = charger.steppedLoadProfile?.steps
        .find((step) => step.id === charger.reportedStepId)?.planningCurrentA;
    if (!currents || offeredA === undefined || offeredA <= 0) return undefined;
    return { offeredA, drawA: Math.max(...currents) };
};

export class EvOfferResponseWatch {
    /** `idle` is a charger seen connected or unplugged, with no offer taken since. */
    private readonly records = new Map<string, OfferRecord | 'idle'>();

    constructor(private readonly getChargers: () => readonly OfferResponseCharger[]) {}

    /**
     * Whether the car moved its draw with the last change of offer. `now` is the
     * reader's own reading: an offer this watch has not seen yet is unproven.
     */
    followsOffer(chargerId: string, now: EvOfferDraw): boolean {
        const record = this.records.get(chargerId);
        if (record === undefined || record === 'idle' || record.offeredA !== now.offeredA) return false;
        const { previous } = record;
        if (previous === undefined) return false;
        const offerChangeA = now.offeredA - previous.offeredA;
        return offerChangeA !== 0 && (now.drawA - previous.drawA) / offerChangeA >= FOLLOWING_SHARE;
    }

    /** Whether the charger's car, while it charges, takes clearly less than it is offered. */
    drawsBelowOffer(chargerId: string): boolean {
        const charger = this.getChargers().find(({ id }) => id === chargerId);
        const offer = charger && readEvOfferDraw(charger);
        return offer !== undefined && isDrawBelowOffer(offer);
    }

    /** Reads the chargers as last committed: after every device read, and between reads on the EV tick. */
    observe(nowMs: number): void {
        const chargers = this.getChargers();
        const listed = new Set(chargers.map(({ id }) => id));
        for (const id of this.records.keys()) if (!listed.has(id)) this.records.delete(id);
        for (const charger of chargers) this.observeCharger(charger, nowMs);
    }

    private observeCharger(charger: OfferResponseCharger, nowMs: number): void {
        const { evChargingState } = charger;
        if (evChargingState === undefined) return;
        const record = this.records.get(charger.id);
        const connected = isEvPlugStateConnected(evChargingState);
        if (!connected || (record === undefined && resolveEvChargeAction(evChargingState) !== 'keep')) {
            this.records.set(charger.id, 'idle');
            return;
        }
        const now = readEvOfferDraw(charger);
        if (!now) return;
        if (record === undefined) this.records.set(charger.id, now);
        else if (record === 'idle') this.records.set(charger.id, { ...now, sinceMs: nowMs });
        else if (record.offeredA === now.offeredA) this.records.set(charger.id, { ...record, drawA: now.drawA });
        else {
            const settled = record.sinceMs === undefined || nowMs - record.sinceMs >= EV_OFFER_SETTLE_MS;
            const previous = settled ? { offeredA: record.offeredA, drawA: record.drawA } : record.previous;
            this.records.set(charger.id, { ...now, sinceMs: nowMs, ...(previous ? { previous } : {}) });
        }
    }
}
