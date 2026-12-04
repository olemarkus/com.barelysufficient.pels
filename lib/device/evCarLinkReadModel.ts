import type { AssociatedCarSnapshot } from '../../packages/contracts/src/types';
import type { CarObservation } from './evCarLinkObservation';
import { isEvPlugStateConnected } from '../../packages/shared-domain/src/evPlugState';

/**
 * Resolves the car-link probe's in-memory session state into the flat,
 * consumer-facing shape. Lives outside `evCarLinkProducer.ts` to keep that file
 * within the 500-LOC budget, and pure so the currency rule below is unit
 * testable without a producer.
 *
 * Design of record: `notes/ev-car-link/README.md`.
 */

/** The producer's per-charger session record, narrowed to what resolution needs. */
export type ActiveLinkView = {
    confirmed?: true;
    carId: string;
    /** When the session was committed. Not used to gate the charge reading — see
     *  the note on `resolveAssociatedCarSnapshot` — but it identifies the session
     *  and is what `emitSelfStop` measures its per-session evidence against. */
    sinceMs: number;
};

/**
 * The car associated with `chargerId` right now, or `undefined` when the charger
 * has no session.
 *
 * The charge percentage is served with its observation time and is NOT gated on
 * the session start. A battery level observed before the car plugged in is still
 * the car's real charge — a parked battery does not move, and cars publish
 * `measure_battery` on change, so most sessions begin with the last pre-plug
 * reading and nothing new arrives until the level actually rises. Suppressing it
 * would blank the level for exactly the cars that report correctly, and it is
 * the same mistake as ageing out a quiet charger's `measure_battery`, which
 * pinned a smart task at `objective_progress_stale` for a night in prod
 * (`lib/device/AGENTS.md`, 2026-07-26).
 *
 * `emitSelfStop` keeps its stricter `socIsCurrent` gate because it asks a
 * different question — "where did the car stop THIS time" is a per-session
 * statistic, and banking a previous session's percentage there publishes a
 * confidently wrong charge limit.
 *
 * Age is therefore the consumer's rendering concern and nothing else. Nothing
 * decays a level: when it is adopted as the charger's state-of-charge, the
 * session decides whether PELS has one (`resolveStateOfChargeSnapshot`,
 * `lib/device/transport/stateOfCharge.ts`), and the
 * car's disconnect transition ends the session. Explicit confirmation may
 * identify a car whose cached plug report has not caught up yet.
 */
export const resolveAssociatedCarSnapshot = (params: {
    cars: ReadonlyMap<string, CarObservation>;
    links: ReadonlyMap<string, ActiveLinkView>;
    chargerId: string;
}): AssociatedCarSnapshot | undefined => {
    const { cars, links, chargerId } = params;
    const link = links.get(chargerId);
    if (!link) return undefined;
    const car = cars.get(link.carId);
    if (!car) return undefined;
    // Automatic links require a connected car report. Explicit confirmation
    // identifies the car despite delayed telemetry; the producer ends it on
    // a subsequent disconnect transition or charger unplug.
    if (!link.confirmed && !isEvPlugStateConnected(car.state)) return undefined;

    return {
        ...(link.confirmed ? { confirmed: true as const } : {}),
        carId: link.carId,
        carName: car.name,
        chargingState: car.state,
        chargingStateObservedAtMs: car.stateAtMs,
        // Absent until the car has reported a valid charge at least once —
        // omitted, never a fabricated zero, which would read as an empty battery.
        ...(car.socPct === undefined ? {} : { socPct: car.socPct, socObservedAtMs: car.socAtMs }),
    };
};

/**
 * The battery level an associated car lends its charger, with the charge limit
 * the car's Homey app reports (`null` when it reports none). A limit inferred
 * from the car's own stops is not lent: a smart task plans to the limit it is
 * given, and only a reported limit follows the owner raising it in the car. The
 * inferred one still explains a stop (`evCarLinkSelfStop.ts`).
 */
export type AssociatedCarLevel = {
    chargerId: string;
    carId: string;
    socPct: number;
    socAtMs: number;
    configuredChargeLimitPct: number | null;
};

/**
 * Every associated charger's current car battery level.
 *
 * The level is a value the probe holds continuously, not an event: a car sitting
 * at 40 % publishes nothing, and one whose level moved while PELS was down has
 * already sent its update. Serving it from the association rather than from a
 * change notification is what lets an associated charger always have a level.
 */
/* eslint-disable functional/immutable-data -- In-place accumulation avoids another state or accumulator copy. */
export const collectAssociatedCarLevels = (
    cars: ReadonlyMap<string, CarObservation>,
    links: ReadonlyMap<string, ActiveLinkView>,
): AssociatedCarLevel[] => {
    const readings: AssociatedCarLevel[] = [];
    for (const [chargerId, link] of links) {
        const car = cars.get(link.carId);
        if (car?.socPct === undefined) continue;
        readings.push({
            chargerId,
            carId: link.carId,
            socPct: car.socPct,
            socAtMs: car.socAtMs,
            configuredChargeLimitPct: car.configuredLimit?.percent ?? null,
        });
    }
    return readings;
};
/* eslint-enable functional/immutable-data */
