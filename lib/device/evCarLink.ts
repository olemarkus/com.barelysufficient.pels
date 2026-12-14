/**
 * Pure correlation domain for the EV car-to-charger link probe.
 *
 * PELS models the charger, never the car. A car has its own charge limit, its
 * own departure schedule, and its own smart-charging logic; when it stops for
 * one of those reasons the charger frequently still reports a live session. This
 * module resolves which car belongs to which charger, and classifies the moments
 * a linked car stops charging of its own accord.
 *
 * Every function here is pure, and nothing it returns reaches planning,
 * admission, or actuation directly: the stops it classifies become a qualified
 * charge limit that the transport lends with the car's level. The persisted-shape half lives in
 * `evCarLinkSnapshot.ts`; the SDK-facing half in `evCarLinkProducer.ts`.
 *
 * ## Why link on plug edges only
 *
 * PELS itself commands chargers on and off, so a charger's charging-state
 * transitions are frequently PELS-caused and correlate with nothing about the
 * car. Connect/disconnect is a physical event both devices observe
 * independently, which makes it the only self-correlation-free signal available.
 * Charging transitions are deliberately NOT used as link evidence.
 *
 * ## Capability contract
 *
 * Official Homey capabilities only. The car side reads `ev_charging_state` and
 * `measure_battery`; the charger side reads PELS's already-resolved
 * `evChargingState` plus measured power. No vendor/driver-specific capability id
 * and no `driverId` branching appears anywhere in this feature.
 */
import type { EvChargingState } from '../../packages/contracts/src/types';
import { isEvPlugStateConnected, isEvPlugStateIdle } from '../../packages/shared-domain/src/evPlugState';

/**
 * A physical plug event. Both sides derive it from the same closed enum, so one
 * derivation serves the car (`ev_charging_state`) and the charger
 * (`evcharger_charging_state`) alike.
 */
export type EvLinkEdgeKind = 'connect' | 'disconnect';

export type EvLinkEdge = {
    deviceId: string;
    kind: EvLinkEdgeKind;
    atMs: number;
    /** Charger-side rejection survives expired or evicted competing observations. */
    ambiguous?: true;
};

/** Fifteen-minute cloud polling plus five minutes of delivery grace. */
export const EV_CAR_LINK_COINCIDENCE_WINDOW_MS = 20 * 60_000;

/** Charger draw at or below this reads as "not delivering" for self-stop detection. */
export const EV_CAR_LINK_IDLE_POWER_W = 200;

/** How long the car must sit not-charging against a live charger before it counts. */
export const EV_CAR_LINK_SELF_STOP_MIN_MS = 120_000;

/** Votes a pair needs before the affinity prior may break a tie on its own. */
export const EV_CAR_LINK_MIN_PRIOR_VOTES = 2;

/**
 * Age at which an unmatched car edge becomes a settled "charged elsewhere"
 * verdict. Two windows, not one: a charger edge that could still explain a car
 * edge at time T lies within [T-W, T+W], and the latest of those does not itself
 * settle until (T+W)+W. Reporting at one window would call an away session on a
 * pair that links moments later purely from event-ordering jitter.
 */
export const EV_CAR_LINK_AWAY_VERDICT_MS = EV_CAR_LINK_COINCIDENCE_WINDOW_MS * 2;

/** Bound on retained edges per side — see the RSS note in `notes/ev-car-link/README.md`. */
export const EV_CAR_LINK_MAX_EDGES_PER_SIDE = 20;

/**
 * Resolve a plug edge from a state transition.
 *
 * Both states are REQUIRED. A device with no readable plug state is never
 * tracked, so "unknown" cannot reach this function; and the caller does not call
 * it at all when there is no previous observation, because a first reading after
 * a boot is not a physical plug event and treating it as one would manufacture a
 * link vote at every restart. The cost is that the first session after boot
 * contributes no connect edge; its disconnect edge still counts.
 */
export const resolveEvLinkEdge = (
    previous: EvChargingState,
    next: EvChargingState,
): EvLinkEdgeKind | null => {
    if (previous === next) return null;
    const wasConnected = isEvPlugStateConnected(previous);
    const isConnected = isEvPlugStateConnected(next);
    if (!wasConnected && isConnected) return 'connect';
    if (wasConnected && !isConnected) return 'disconnect';
    return null;
};

/** Bounded observations and their retained charger-side ambiguity decisions. */
export type EvLinkEdgeHistory = {
    carEdges: readonly EvLinkEdge[];
    chargerEdges: readonly EvLinkEdge[];
};

/** Carry semantic rejection with its edge, independently of log deduplication. */
export const rememberEvLinkAmbiguities = (
    chargerEdges: readonly EvLinkEdge[],
    ambiguous: readonly EvLinkEdge[],
): readonly EvLinkEdge[] => {
    if (ambiguous.length === 0) return chargerEdges;
    const rejected = new Set(ambiguous);
    return chargerEdges.map((edge): EvLinkEdge => (
        rejected.has(edge) && !edge.ambiguous ? { ...edge, ambiguous: true } : edge
    ));
};

/** Record contention before bounded-ring eviction can erase a rival or burst member. */
export const appendEvLinkHistory = (
    history: EvLinkEdgeHistory,
    side: keyof EvLinkEdgeHistory,
    edge: EvLinkEdge,
    /** The same selection and location rules the correlation pass applies (`matchCoincidentEdges`). */
    admits: (carId: string, chargerId: string) => boolean,
): EvLinkEdgeHistory => {
    const next = { ...history, [side]: [...history[side], edge] };
    if (next[side].length <= EV_CAR_LINK_MAX_EDGES_PER_SIDE) return next;
    const match = matchCoincidentEdges({ ...next, nowMs: edge.atMs, admits });
    return {
        carEdges: next.carEdges.slice(-EV_CAR_LINK_MAX_EDGES_PER_SIDE),
        chargerEdges: rememberEvLinkAmbiguities(next.chargerEdges, match.ambiguousChargerEdges)
            .slice(-EV_CAR_LINK_MAX_EDGES_PER_SIDE),
    };
};

/**
 * `history` without `carId`'s edges, remembering first every ambiguity they were
 * evidence for: a car that becomes unavailable or leaves Homey takes its edges
 * with it, and the rival it was must not turn into a lone candidate.
 */
export const dropEvLinkCarEdges = (
    history: EvLinkEdgeHistory,
    carId: string,
    nowMs: number,
    admits: (carId: string, chargerId: string) => boolean,
): EvLinkEdgeHistory => {
    const match = matchCoincidentEdges({ ...history, nowMs, admits });
    const losing = match.ambiguousBursts.filter((burst) => burst.evidence.some((edge) => edge.deviceId === carId));
    return {
        carEdges: history.carEdges.filter((edge) => edge.deviceId !== carId),
        chargerEdges: rememberEvLinkAmbiguities(history.chargerEdges, losing.flatMap((burst) => burst.chargerEdges)),
    };
};

/** Drop edges older than the coincidence window; they can no longer pair. */
export const pruneExpiredEvLinkEdges = (
    edges: readonly EvLinkEdge[],
    nowMs: number,
    windowMs: number = EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
): EvLinkEdge[] => edges.filter((edge) => nowMs - edge.atMs <= windowMs);

/**
 * The history kept while every car is in an outage: no car edges, and the
 * charger edges at or after `cutoffMs`, so a plug-in still ages out when no car
 * is there to match it.
 */
export const outageEdges = (history: EvLinkEdgeHistory, cutoffMs: number): EvLinkEdgeHistory => ({
    carEdges: [],
    chargerEdges: history.chargerEdges.filter((edge) => edge.atMs >= cutoffMs),
});

export type EvLinkCoincidence = {
    carId: string;
    chargerId: string;
    kind: EvLinkEdgeKind;
    deltaMs: number;
    /** Charger-edge timestamp — identifies WHICH session this pairing belongs to. */
    atMs: number;
};

export type EvLinkAmbiguity = {
    chargerId: string;
    carIds: string[];
    kind: EvLinkEdgeKind;
    /** Charger-edge timestamp, for the same per-session identity reason. */
    atMs: number;
};

/**
 * One burst the matcher found ambiguous on this pass, with the evidence that
 * made it so: its candidate car edges and the other chargers' edges that contest
 * them. Remembering it (`rememberEvLinkAmbiguities`) is for when that evidence
 * is about to be lost; while it is live, the next pass recomputes it, so a rival
 * that a selection later sets aside stops counting.
 */
export type EvLinkAmbiguousBurst = {
    chargerEdges: readonly EvLinkEdge[];
    evidence: readonly EvLinkEdge[];
    timingPairs: readonly EvLinkCoincidence[];
};

export type EvLinkMatchResult = {
    windowMs: number;
    /** Every charger edge ambiguous on this pass, live or remembered. */
    ambiguousChargerEdges: EvLinkEdge[];
    /** The bursts found ambiguous from live evidence on this pass. */
    ambiguousBursts: EvLinkAmbiguousBurst[];
    /** Exactly-one-car-to-one-charger pairings; each is worth a vote. */
    coincidences: EvLinkCoincidence[];
    /**
     * Pairings on a resting charger edge that has not settled yet, with exactly
     * one car and no rival so far. Worth a link now, not a vote: a rival can still
     * report inside the window, which makes the edge ambiguous and withdraws it.
     */
    provisionalCoincidences: EvLinkCoincidence[];
    /** A charger edge that several cars could explain — deliberately no vote. */
    ambiguities: EvLinkAmbiguity[];
    /** Car edges that no charger edge explains — a session somewhere else. */
    unmatchedCarEdges: EvLinkEdge[];
    /**
     * Charger edges no car edge could explain at all. Distinct from an AMBIGUOUS
     * edge, which has live candidates the matcher refused to choose between:
     * only a genuinely candidate-free edge may fall back to the persisted prior,
     * or the fallback would quietly overturn the ambiguity rule.
     */
    unmatchedChargerEdges: EvLinkEdge[];
    /**
     * Settled charger edges whose only fitting car edges were set aside for a
     * charger that selected those cars: explained, so no prior runs on them, but
     * this charger still got no car.
     */
    setAsideChargerEdges: EvLinkEdge[];
    setAsideTiming: ReadonlyMap<EvLinkEdge, readonly EvLinkCoincidence[]>;
};

/**
 * Pair car edges against charger edges of the same kind inside the coincidence
 * window.
 *
 * Three outcomes, and the distinction between them is the whole point:
 *   - exactly one car matches a charger edge, and that car matches no OTHER
 *     charger → a coincidence worth voting on;
 *   - two or more cars match a charger, OR the single matching car could equally
 *     be explained by another charger → ambiguous, no vote. One physical car
 *     cannot be on two chargers, so a car edge that fits two of them is evidence
 *     for neither; voting for both would corrupt the affinity map in exactly the
 *     multi-charger home the probe has to survive;
 *   - a car edge matches no charger edge → the car connected somewhere else.
 *     Reported so the caller can log it, but it carries NO vote in either
 *     direction: an away session is silent evidence, not counter-evidence.
 *
 * "Car" and "charger" there mean DEVICES, not edges. A plug that bounces —
 * connected, unplugged, connected again inside one window — gives one charger
 * several edges of the same kind, and each of them fits the same car edge. That
 * is one charger, not two competing for the car, and counting it as a contest
 * marked every edge ambiguous: prod 2026-09-12, a one-car home whose charger was
 * plugged and unplugged several times in quick succession never linked, so the
 * charger had no battery level and the night's smart task could not plan. The
 * same holds on the car side: several edges from one car are one candidate.
 *
 * A bounce is also one physical event, so it earns one decision, not one per
 * bounce. The burst is every edge of one charger joined through shared car
 * edges; only its latest edge decides, because that is the state the plug came
 * to rest in, and it decides on the WHOLE burst's candidates. A rival car that
 * only an earlier edge of the burst could explain is still a rival: judging the
 * latest edge on its own candidates would link a car the burst had already
 * refused. Earlier edges still count as explained, so they are never reported
 * as away sessions.
 */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export const matchCoincidentEdges = (params: {
    carEdges: readonly EvLinkEdge[];
    /** ALL retained charger edges — settled or not. See the contention note. */
    chargerEdges: readonly EvLinkEdge[];
    nowMs: number;
    windowMs?: number;
    settleMs?: number;
    /**
     * The owner's selection for a charger (`admitsCar`). A car edge that fits a
     * charger admitting the car is set aside at chargers that do not: neither a
     * candidate nor a rival there. One that fits no admitting charger is still
     * evidence of a car plugging in wherever it fits, so it stays a candidate
     * everywhere: a car selected nowhere it fits, plugged into a charger that
     * selects another car, must still block that car's link.
     */
    admits?: (carId: string, chargerId: string) => boolean;
}): EvLinkMatchResult => {
    const {
        carEdges,
        chargerEdges,
        nowMs,
        windowMs = EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
        settleMs = EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
        admits = () => true,
    } = params;
    const isSettled = (edge: EvLinkEdge): boolean => nowMs - edge.atMs >= settleMs;
    const scored = scoreChargerEdges(carEdges, chargerEdges, windowMs, admits);
    const withCandidates = scored.flatMap(({ chargerEdge, candidates }): ScoredChargerEdge[] => (
        hasEdges(candidates) ? [{ chargerEdge, candidates }] : []
    ));

    const coincidences: EvLinkCoincidence[] = [];
    const provisionalCoincidences: EvLinkCoincidence[] = [];
    const ambiguities: EvLinkAmbiguity[] = [];
    const ambiguousChargerEdges = new Set(chargerEdges.filter((edge) => edge.ambiguous));
    const ambiguousBursts: EvLinkAmbiguousBurst[] = [];

    for (const entry of withCandidates) {
        const { chargerEdge } = entry;
        const burst = resolveChargerEdgeBurst(entry, withCandidates);
        const carIds = distinctDeviceIds(burst.candidates);
        const ambiguous = carIds.length > 1
            || isContestedByAnotherCharger(burst, withCandidates)
            || burst.chargerEdges.some((edge) => edge.ambiguous);
        // Negative evidence is permanent for the whole burst. Waiting for its
        // resting edge to settle can lose an earlier rival during sustained
        // reconnects, pruning or bounded-ring eviction.
        // Only resting edges decide. An unsettled one with a single car and no
        // rival yet is a provisional pairing; only a settled one earns a vote.
        if (burst.restingEdge !== chargerEdge) continue;
        if (ambiguous) ambiguousBursts.push(toAmbiguousBurst(burst, withCandidates));
        if (!isSettled(chargerEdge)) {
            if (!ambiguous) provisionalCoincidences.push(toCoincidence(chargerEdge, latestEdge(burst.candidates)));
            continue;
        }
        if (ambiguous) {
            ambiguities.push({
                chargerId: chargerEdge.deviceId,
                carIds,
                kind: chargerEdge.kind,
                atMs: chargerEdge.atMs,
            });
            continue;
        }
        // One car, possibly with several edges. The LATEST one stands for it:
        // the caller waits one window past the car edge it is handed before
        // finalising, and only the latest guarantees every charger that could
        // contest any of these edges has been ingested by then.
        coincidences.push(toCoincidence(chargerEdge, latestEdge(burst.candidates)));
    }

    // Every edge of an ambiguous burst is ambiguous; each burst is recorded once,
    // at its resting edge, which is always one of the scored edges.
    for (const burst of ambiguousBursts) {
        for (const edge of burst.chargerEdges) ambiguousChargerEdges.add(edge);
    }

    // Every car edge some charger edge fits, whatever was decided about it:
    // ambiguous and superseded edges are explained, just not attributable.
    const matchedCarKeys = new Set(withCandidates.flatMap((entry) => entry.candidates.map(buildEdgeKey)));
    const setAsideTiming = new Map(scored.filter((entry) => entry.candidates.length === 0 && entry.setAside)
        .map(({ chargerEdge, fitting }) => [chargerEdge, [
            ...fitting.map((carEdge) => toCoincidence(chargerEdge, carEdge)),
            ...scored.flatMap((other) => other.candidates.filter((carEdge) => fitting.includes(carEdge))
                .map((carEdge) => toCoincidence(other.chargerEdge, carEdge))),
        ]]));
    return {
        windowMs,
        ambiguousChargerEdges: [...ambiguousChargerEdges],
        ambiguousBursts,
        coincidences,
        provisionalCoincidences,
        ambiguities,
        unmatchedCarEdges: carEdges.filter((edge) => !matchedCarKeys.has(buildEdgeKey(edge))),
        unmatchedChargerEdges: scored
            .filter((entry) => (
                entry.candidates.length === 0
                && !entry.setAside
                && !entry.chargerEdge.ambiguous
                && isSettled(entry.chargerEdge)
            ))
            .map((entry) => entry.chargerEdge),
        setAsideChargerEdges: scored
            .filter((entry) => (
                entry.candidates.length === 0 && entry.setAside && !entry.chargerEdge.ambiguous
                && isSettled(entry.chargerEdge)
            ))
            .map((entry) => entry.chargerEdge),
        setAsideTiming,
    };
};
/* eslint-enable functional/immutable-data */

const toCoincidence = (chargerEdge: EvLinkEdge, carEdge: EvLinkEdge): EvLinkCoincidence => ({
    carId: carEdge.deviceId,
    chargerId: chargerEdge.deviceId,
    kind: chargerEdge.kind,
    deltaMs: carEdge.atMs - chargerEdge.atMs,
    atMs: chargerEdge.atMs,
});

const buildEdgeKey = (edge: EvLinkEdge): string => `${edge.deviceId}|${edge.kind}|${edge.atMs}`;

/** At least one edge. A charger edge only enters matching with a car edge that fits it. */
type EvLinkEdges = readonly [EvLinkEdge, ...EvLinkEdge[]];

const hasEdges = (edges: readonly EvLinkEdge[]): edges is EvLinkEdges => edges.length > 0;

/** A charger edge together with the car edges that fit it inside the window. */
type ScoredChargerEdge = {
    chargerEdge: EvLinkEdge;
    candidates: EvLinkEdges;
};

/**
 * One charger's edges joined through shared car edges: a bouncing plug, or
 * just a single edge. See "DEVICES, not edges" on `matchCoincidentEdges`.
 */
type ChargerEdgeBurst = {
    chargerEdges: EvLinkEdges;
    /** The burst's latest charger edge, where the plug came to rest. Only it decides. */
    restingEdge: EvLinkEdge;
    /** Every car edge any edge of the burst fits. */
    candidates: EvLinkEdges;
};

/**
 * The burst `entry` belongs to: every edge of the same charger reachable from it
 * through shared car edges, transitively, because a plug bouncing for longer
 * than one window chains edges that share no car edge directly. Candidates
 * always share their charger edge's kind, so a shared car edge implies the same
 * kind too.
 */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
const resolveChargerEdgeBurst = (
    entry: ScoredChargerEdge,
    scored: readonly ScoredChargerEdge[],
): ChargerEdgeBurst => {
    const members: ScoredChargerEdge[] = [entry];
    let grew = true;
    while (grew) {
        grew = false;
        for (const other of scored) {
            if (members.includes(other) || !members.some((member) => sharesCarEdge(member, other))) continue;
            members.push(other);
            grew = true;
        }
    }
    const candidates: [EvLinkEdge, ...EvLinkEdge[]] = [...entry.candidates];
    for (const member of members) {
        if (member !== entry) addEdges(candidates, member.candidates);
    }
    const chargerEdges = chargerEdgesOf(members, entry);
    return { restingEdge: latestEdge(chargerEdges), chargerEdges, candidates };
};
/* eslint-enable functional/immutable-data */

const chargerEdgesOf = (members: readonly ScoredChargerEdge[], entry: ScoredChargerEdge): EvLinkEdges => (
    [entry.chargerEdge, ...members.map((member) => member.chargerEdge)]
);

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
const addEdges = (target: EvLinkEdge[], edges: EvLinkEdges): void => {
    for (const edge of edges) target.push(edge);
};
/* eslint-enable functional/immutable-data */

const sharesCarEdge = (a: ScoredChargerEdge, b: ScoredChargerEdge): boolean => (
    a.chargerEdge.deviceId === b.chargerEdge.deviceId
    && a.candidates.some((candidate) => b.candidates.includes(candidate))
);

/**
 * Whether any car edge of the burst also fits an edge of a DIFFERENT charger,
 * counted over all retained edges rather than only the settled ones. A charger
 * that connects slightly later is still competition: finalising a vote the
 * moment the first charger settles would hand out a persisted vote and an
 * active link that the later edge's ambiguity can no longer retract.
 */
const isContestedByAnotherCharger = (
    burst: ChargerEdgeBurst,
    scored: readonly ScoredChargerEdge[],
): boolean => scored.some((other) => (
    other.chargerEdge.deviceId !== burst.restingEdge.deviceId
    && other.candidates.some((candidate) => burst.candidates.includes(candidate))
));

/**
 * Each charger edge with the car edges that may pair with it: same kind, inside
 * the window, and admitted there, unless the car edge fits no charger that
 * admits it, in which case it stays a candidate wherever it fits (see `admits`).
 */
const scoreChargerEdges = (
    carEdges: readonly EvLinkEdge[],
    chargerEdges: readonly EvLinkEdge[],
    windowMs: number,
    admits: (carId: string, chargerId: string) => boolean,
): Array<{ chargerEdge: EvLinkEdge; candidates: EvLinkEdge[]; fitting: EvLinkEdge[]; setAside: boolean }> => {
    const fits = (carEdge: EvLinkEdge, chargerEdge: EvLinkEdge): boolean => (
        carEdge.kind === chargerEdge.kind && Math.abs(carEdge.atMs - chargerEdge.atMs) <= windowMs
    );
    const fitsAdmittingCharger = new Set(carEdges.filter((carEdge) => chargerEdges.some((chargerEdge) => (
        fits(carEdge, chargerEdge) && admits(carEdge.deviceId, chargerEdge.deviceId)
    ))));
    return chargerEdges.map((chargerEdge) => {
        const fitting = carEdges.filter((carEdge) => fits(carEdge, chargerEdge));
        const candidates = fitting.filter((carEdge) => (
            admits(carEdge.deviceId, chargerEdge.deviceId) || !fitsAdmittingCharger.has(carEdge)
        ));
        // Explained by a car that plugged in at its own charger: not unexplained.
        return { chargerEdge, candidates, fitting, setAside: candidates.length < fitting.length };
    });
};

/** `burst` with its evidence: its candidates and the other chargers' edges that share one. */
const toAmbiguousBurst = (burst: ChargerEdgeBurst, scored: readonly ScoredChargerEdge[]): EvLinkAmbiguousBurst => {
    const rivals = scored.filter((other) => (
        other.chargerEdge.deviceId !== burst.restingEdge.deviceId
        && other.candidates.some((candidate) => burst.candidates.includes(candidate))
    ));
    const own = scored.filter((entry) => burst.chargerEdges.includes(entry.chargerEdge));
    return {
        chargerEdges: burst.chargerEdges,
        evidence: (burst.candidates as readonly EvLinkEdge[]).concat(rivals.map((other) => other.chargerEdge)),
        timingPairs: [...own, ...rivals].flatMap(({ chargerEdge, candidates }) => candidates
            .filter((carEdge) => burst.candidates.includes(carEdge))
            .map((carEdge) => toCoincidence(chargerEdge, carEdge))),
    };
};

/**
 * The charger edges whose ambiguity must be remembered now: those of bursts
 * whose evidence (or own edges) is about to be pruned at `retentionMs`.
 */
export const ambiguitiesToRemember = (
    bursts: readonly EvLinkAmbiguousBurst[],
    nowMs: number,
    retentionMs: number,
): EvLinkEdge[] => {
    const expiring = (edge: EvLinkEdge): boolean => nowMs - edge.atMs > retentionMs;
    return bursts
        .filter((burst) => burst.evidence.some(expiring) || burst.chargerEdges.some(expiring))
        .flatMap((burst) => burst.chargerEdges);
};

const distinctDeviceIds = (edges: EvLinkEdges): string[] => (
    Array.from(new Set(edges.map((edge) => edge.deviceId)))
);

const latestEdge = (edges: EvLinkEdges): EvLinkEdge => {
    const [first] = edges;
    let latest = first;
    for (const edge of edges) {
        if (edge.atMs > latest.atMs) latest = edge;
    }
    return latest;
};

export type EvLinkResolution = {
    carId: string;
    /** `location`: the one plugged-in car at home (`pickCarAtHome`); earns no vote. */
    source: 'coincidence' | 'affinity_prior' | 'location';
    votes: number;
};

type LinkDecisionParams = {
    coincidentCarId?: string;
    candidateCarIds: readonly string[];
    /** A car a final link at another plugged-in charger holds: accounted for there. */
    isHeldElsewhere: (carId: string) => boolean;
    votesFor: (carId: string) => number;
};

/**
 * Why a charger got no car, in the order the rules are checked. The first five
 * come from `decideLinkForCharger`; the producer checks the last two on the car
 * it picked:
 * `no_connected_car` — no candidate car reports plugged in;
 * `car_linked_elsewhere` — every plugged-in car is held by a final link at another
 *   charger that still reports plugged in, so none is weighed here;
 * `not_enough_past_matches` — no plugged-in car has the past matches the prior needs;
 * `several_cars_with_past_matches` — more than one has them;
 * `rival_with_past_matches` — one has them, but another plugged-in car has some;
 * `car_confirmed_elsewhere` — the one car is confirmed on another charger;
 * `car_reported_too_late` — past matches picked it, but it first reported connected
 *   after the window closed;
 * `car_linked_elsewhere` (also) — past matches picked it, but another charger that
 *   still reports plugged in holds it provisionally.
 */
export type EvLinkRefusalReason = 'no_connected_car' | 'not_enough_past_matches'
    | 'several_cars_with_past_matches' | 'rival_with_past_matches' | 'car_confirmed_elsewhere'
    | 'car_reported_too_late' | 'car_linked_elsewhere';

/**
 * Decide which car a charger is serving, with the reason when it links nothing.
 *
 * A live coincidence always wins — it is same-session evidence. The persisted
 * affinity prior only breaks a tie, and only when exactly one candidate has
 * cleared `EV_CAR_LINK_MIN_PRIOR_VOTES` while every other candidate has none. A
 * prior that merely leads is not enough: the point of the threshold is that a
 * second car in the household must never inherit the first car's history.
 */
export type EvLinkDecision =
    | { kind: 'linked'; resolution: EvLinkResolution } | { kind: 'refused'; reason: EvLinkRefusalReason };

export const decideLinkForCharger = (params: LinkDecisionParams): EvLinkDecision => {
    const { coincidentCarId, isHeldElsewhere, votesFor } = params;
    if (coincidentCarId !== undefined) {
        return {
            kind: 'linked',
            resolution: { carId: coincidentCarId, source: 'coincidence', votes: votesFor(coincidentCarId) },
        };
    }
    if (params.candidateCarIds.length === 0) return { kind: 'refused', reason: 'no_connected_car' };
    // A car held at another plugged-in charger is weighed neither as a pick nor as a rival.
    const candidateCarIds = params.candidateCarIds.filter((carId) => !isHeldElsewhere(carId));
    if (candidateCarIds.length === 0) return { kind: 'refused', reason: 'car_linked_elsewhere' };
    const qualified = candidateCarIds.filter((carId) => votesFor(carId) >= EV_CAR_LINK_MIN_PRIOR_VOTES);
    const [carId, ...alsoQualified] = qualified;
    if (carId === undefined) return { kind: 'refused', reason: 'not_enough_past_matches' };
    if (alsoQualified.length > 0) return { kind: 'refused', reason: 'several_cars_with_past_matches' };
    const contested = candidateCarIds.some((other) => other !== carId && votesFor(other) > 0);
    if (contested) return { kind: 'refused', reason: 'rival_with_past_matches' };
    return { kind: 'linked', resolution: { carId, source: 'affinity_prior', votes: votesFor(carId) } };
};

/**
 * Why a linked car is not drawing power while its charger is live.
 *
 * `car_schedule_hold` is the car's own schedule or smart-charging holding the
 * session (`plugged_in_paused`). `car_not_charging` is deliberately vague: it
 * covers every idle plug (`isEvPlugStateIdle`), and most cars publish only
 * `plugged_in`, which collapses "finished at the car's charge limit", "idle",
 * and "charging fault" into one value.
 * Naming it `target_reached` would assert something the data cannot support —
 * the `stopSocPct` cluster is what eventually distinguishes them.
 */
export type EvCarSelfStopReason = 'car_not_charging' | 'car_schedule_hold';

/**
 * How far before the charger's last delivery reading a PELS stop command still
 * explains the stop. A write can take seconds to land (an Easee takes up to ~8 s to accept
 * one) and the charger reports the pause seconds after that, so the command
 * precedes the end of delivery; three minutes covers both with room to spare.
 */
export const EV_CAR_LINK_PELS_STOP_LOOKBACK_MS = 180_000;

/**
 * One pass's view of a linked charger and its car, as far as a stop goes.
 *
 * `lastDeliveryReadingAtMs` is when the charger's last above-idle reading was
 * TAKEN, and is set only if that delivery belongs to this session (the watcher
 * decides that from the pass it was seen on). The reading's own time, not the
 * pass: with a delayed power report (a 5-minute poll with the live feed down, or
 * power reported by an owner's Flow) passes keep seeing the old draw after PELS
 * has paused the charger, and anchoring on the pass would put the pause before
 * the window that is meant to catch it. `lastStopCommandAtMs` is when PELS last
 * told the charger to stop. Both live in memory, so a restart forgets them and
 * no stop counts until delivery is seen again.
 */
export type EvCarStopObservation = {
    carState: EvChargingState;
    chargerState: EvChargingState;
    chargerPowerW: number;
    /** The charger's observed switch, `binaryControl.on`. */
    chargerSwitchOn: boolean;
    lastDeliveryReadingAtMs: number | undefined;
    lastStopCommandAtMs: number | undefined;
};

/**
 * Classify a car that has stopped charging for its own reasons.
 *
 * The stop is the car's only when all of these hold:
 * - the charger delivered in this session and now draws at most the idle
 *   threshold — a charger that never delivered did not stop, it never started
 *   (a charger held off by PELS, or an Easee waiting out its resume hold-off);
 * - PELS did not tell it to stop, from shortly before that delivery was read
 *   until now — a PELS pause reads exactly like a car stop from the car's side,
 *   which reports both as connected-but-not-charging;
 * - nobody else switched it off: a charger that still reads connected but whose
 *   switch reads off was stopped from outside (an owner's "car at 80 % → charger
 *   off" Flow would otherwise bank 80 % every session). A charger that reports
 *   the session finished (`plugged_in_finished`) is exempt, as is a legacy
 *   charger that ends its reported session with `plugged_out`, switch and plug
 *   state together;
 * - the charger is not holding the session paused (`plugged_in_paused`), which
 *   is where PELS's own 0 A pause and a charger-app schedule both land;
 * - the car reports connected-but-not-charging.
 *
 * Every input is REQUIRED and already resolved. An unreadable power measurement
 * is not evidence of idleness, so the caller must not call this at all when it
 * has none.
 *
 * The PELS-stop test runs from shortly before the delivery reading up to now,
 * so the verdict stays sound however late a pass first sees the stop: a pause
 * PELS sent in that gap still rules it out, and a car that is not charging
 * still holds the charge it stopped at.
 *
 * This is the instantaneous verdict. The caller owns the dwell requirement
 * (`EV_CAR_LINK_SELF_STOP_MIN_MS`), because only the caller knows when the
 * episode began; a charger momentarily reading zero mid-ramp satisfies this
 * predicate but must not count as a self-stop.
 */
export const classifyEvCarSelfStop = (observation: EvCarStopObservation): EvCarSelfStopReason | null => {
    const {
        carState, chargerState, chargerPowerW, chargerSwitchOn, lastDeliveryReadingAtMs, lastStopCommandAtMs,
    } = observation;
    if (chargerPowerW > EV_CAR_LINK_IDLE_POWER_W) return null;
    if (lastDeliveryReadingAtMs === undefined) return null;
    const stoppedByPels = lastStopCommandAtMs !== undefined
        && lastStopCommandAtMs >= lastDeliveryReadingAtMs - EV_CAR_LINK_PELS_STOP_LOOKBACK_MS;
    if (stoppedByPels) return null;
    if (!chargerSwitchOn && chargerState !== 'plugged_out' && chargerState !== 'plugged_in_finished') return null;
    if (chargerState === 'plugged_in_paused') return null;
    if (carState === 'plugged_in_paused') return 'car_schedule_hold';
    if (isEvPlugStateIdle(carState)) return 'car_not_charging';
    return null;
};

/**
 * The charge rise, in percentage points, that counts as charging elsewhere. A car
 * that reports tenths drifts by a tenth or two while it sits idle, so a tenth up
 * is no evidence of another plug.
 */
export const EV_CAR_LINK_ELSEWHERE_MIN_RISE_PCT = 1;

/**
 * Whether a car's charge climbed while the linked charger delivered nothing:
 * evidence the car is plugged in somewhere else, independent of any plug-edge
 * evidence.
 *
 * The rise is measured from the lowest charge reading observed since the charger
 * started reading idle, never from a reading taken while it still delivered:
 * that rise may be the charger's own. It must reach
 * `EV_CAR_LINK_ELSEWHERE_MIN_RISE_PCT`, so a car's idle drift is not a verdict.
 *
 * All inputs are required and resolved; the caller skips the check when it has
 * no idle-period reading yet.
 */
export const isChargingElsewhere = (params: {
    lowestIdleSocPct: number;
    currentSocPct: number;
    chargerPowerW: number;
}): boolean => {
    const { lowestIdleSocPct, currentSocPct, chargerPowerW } = params;
    if (chargerPowerW > EV_CAR_LINK_IDLE_POWER_W) return false;
    // Rounded to the tenths cars report, so 63.1 -> 64.1 is a full point rather
    // than binary64's 0.99999.
    const risePct = Math.round((currentSocPct - lowestIdleSocPct) * 10) / 10;
    return risePct >= EV_CAR_LINK_ELSEWHERE_MIN_RISE_PCT;
};
