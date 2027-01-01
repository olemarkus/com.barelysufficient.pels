/**
 * A charger's offer and its car's draw, as one reading of the charger, and the
 * shares a car's answer is judged by (`evCarOfferJudgement.ts`).
 *
 * A car drawing well under its offer is either limiting itself, and gains
 * nothing from a higher offer, or it always takes a fixed share or a fixed
 * amount less than it is offered, and does. One reading cannot tell them apart;
 * the draw at two different offers in the same connection can.
 */
import type {
    DeviceControlAdapterSnapshot, EvObservedProbe, ReportedStepObservedProbe, SteppedLoadDescriptorProbe,
} from '../../packages/contracts/src/types';
import { resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';

/** An offer shorter than this may end before the car has answered it (14-30 s on an Easee). */
export const EV_OFFER_SETTLE_MS = 60 * 1000;

/** The share of a change in offer the draw has to move by: a car set to 60 % follows, meter noise does not. */
const FOLLOWING_SHARE = 1 / 3;

/** A car drawing this share of its offer takes it. */
const FULL_DRAW_SHARE = 0.85;

/**
 * A car drawing no more than this under its offer takes it too. Many cars stay
 * about 1 A under any offer, which is a large share of a low one: 5 A of 6 A.
 * A car that limits itself to 4.6 A still takes less than a 6 A offer.
 */
const FULL_DRAW_GAP_A = 1.3;

/** A charger's offered current and the current its car draws on the highest phase. */
export type EvOfferDraw = { offeredA: number; drawA: number };

export type OfferResponseCharger = { id: string } & Partial<EvObservedProbe>
    & SteppedLoadDescriptorProbe & ReportedStepObservedProbe & {
        chargerPhaseCurrentsA?: readonly number[];
        controlAdapter?: Pick<DeviceControlAdapterSnapshot, 'chargingInstallation'>;
    };

/** The lowest draw that takes an offer in full: 1.3 A under an offer up to 8 A, 85 % of a higher one. */
export const resolveFullDrawA = (offeredA: number): number => (
    Math.min(offeredA * FULL_DRAW_SHARE, offeredA - FULL_DRAW_GAP_A)
);

/** Whether the car leaves a clear part of its offer untaken. */
export const isDrawBelowOffer = (offer: EvOfferDraw): boolean => offer.drawA < resolveFullDrawA(offer.offeredA);

/** Whether the draw moved with the change from `previous` to `now`. */
export const followsChange = (previous: EvOfferDraw, now: EvOfferDraw): boolean => {
    const offerChangeA = now.offeredA - previous.offeredA;
    return offerChangeA !== 0 && (now.drawA - previous.drawA) / offerChangeA >= FOLLOWING_SHARE;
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
