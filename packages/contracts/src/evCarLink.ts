/**
 * Persisted shape for the EV car-to-charger link probe.
 *
 * TYPES ONLY — `packages/contracts` is stripped from the runtime bundle, so a
 * value export here crashes boot. The version constant and every normaliser
 * live in `lib/device/evCarLink.ts` (same split as
 * `powerCalibration.ts` ↔ `lib/device/devicePowerCalibration.ts`).
 *
 * The probe learns which car device belongs to which charger from coincident
 * plug/unplug transitions, and records the state-of-charge values at which a
 * car stops charging of its own accord. Nothing in this shape feeds planning,
 * admission, or actuation directly; the device layer resolves the stops into a
 * qualified charge limit and lends it with the car's battery level for reporting.
 * Device-owned delivery evidence can explain that limit without lowering a
 * smart task's requested target or declaring the task complete.
 */

/** 2 since stop samples must be the car's own (`classifyEvCarSelfStop`). */
export type EvCarLinkVersion = 2;

/**
 * Accumulated evidence that one car belongs to one charger. Votes only ever
 * increase: an "away" session (car charged somewhere else) is silent evidence,
 * not counter-evidence, so it must never decrement this.
 */
export type EvCarLinkAffinity = {
    /** Coincident connect/disconnect edges observed for this pair. */
    votes: number;
    /** When this pair last earned a vote — drives pruning. */
    lastVotedAtMs: number;
};

/**
 * Per-car record of where the car stopped charging on its own. Repeated stops
 * clustering at one value are the car's charge limit; no Homey capability
 * carries an EV target SoC, so this inference is the only sanctioned route to
 * it. Newest sample last, bounded by `EV_CAR_LINK_MAX_STOP_SAMPLES`.
 */
export type EvCarObservedStops = {
    stopSocPct: number[];
    lastObservedAtMs: number;
};

/**
 * The session a charger was in when PELS last stopped.
 *
 * Persisted so a restart mid-charge can pick the session back up: a restart
 * observes no plug-in, because the plug-in already happened, so without this the
 * charger has no car until the next physical unplug/replug. Restored only as a
 * CANDIDATE — both the charger and that car must independently report connected
 * before it becomes an association again.
 *
 * Cleared when the session ends, so a stale pair can only survive an outage, not
 * a normal unplug.
 */
export type EvCarLinkSession = {
    /** Explicit identification for this physical connection, without a correlation vote. */
    confirmed?: true;
    carId: string;
    /** When the session was first committed, carried across the restart. */
    sinceMs: number;
};

/** A charger the probe matched a car to, with the latest vote for that pair. */
export type EvCarChargerMatch = {
    chargerId: string;
    lastMatchedAtMs: number;
};

/**
 * Which chargers a car has been matched to. Matching runs whether or not the
 * user selected the car, so this shows a match before the owner relies on it.
 * No count: a session usually casts one vote on plug-in and another on unplug.
 */
export type EvCarChargerMatchHistory =
    /** Newest match first; empty when no match falls inside the prune window. */
    | { state: 'resolved'; chargerMatches: EvCarChargerMatch[] }
    | { state: 'unavailable' };

export type EvCarLinkSnapshot = {
    version: EvCarLinkVersion;
    /** Keyed `${carId}|${chargerId}` — see `buildEvCarLinkPairKey`. */
    pairs: Record<string, EvCarLinkAffinity>;
    /** Keyed by car device id. */
    cars: Record<string, EvCarObservedStops>;
    /** Keyed by charger device id. */
    sessions: Record<string, EvCarLinkSession>;
};
/**
 * The device owner's current identification wait, for card and Activity copy.
 * `selected_cars_unplugged`: still inside the matching window, but every
 * selected car reports unplugged, so no match comes until one reports a
 * plug-in. `timed_out`: the window from the plug-in has closed.
 * Both ask the owner to confirm the car.
 */
export type CarIdentificationState = 'not_waiting' | 'waiting' | 'selected_cars_unplugged' | 'timed_out';

/**
 * What a charger's car has shown this plug session, folded by the device layer
 * (`StateOfChargeSessionHighs`). There is none until the car has a known level.
 */
export type ChargeSessionEvidence = {
  /** The highest known level since the car was plugged in. */
  highPercent: number;
  /** The reported limit the car itself stopped at, when it stopped a little short of it. */
  carStoppedAtLimitPercent?: number;
};
