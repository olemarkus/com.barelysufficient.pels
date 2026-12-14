import {
    EV_CAR_LINK_AWAY_VERDICT_MS, type EvLinkCoincidence, type EvLinkEdge, type EvLinkMatchResult,
} from './evCarLink';
import type { EvCarLinkWaitReporter } from './evCarLinkWaitReports';
import type { EvCarLinkChargerView } from './evCarLinkChargerView';
import type { EvCarLinkEvent, EvLinkTimingEvidence } from './evCarLinkEvents';
import { findUnsupportedProvisionalLinks, holdsCar } from './evCarLinkProvisional';

/** Bound on the one-shot report-dedupe ring (see `EvCarLinkReportKeys.claim`). */
const MAX_REPORTED_KEYS = 200;

/**
 * One-shot dedupe for events derived from retained edges, which are re-matched
 * on every correlation pass. Bounded by `MAX_REPORTED_KEYS`: edges expire long
 * before the cap, so eviction only ever discards keys whose edges are gone —
 * it cannot resurrect a duplicate for a live edge.
 */
export class EvCarLinkReportKeys {
    private reportedKeys: string[] = [];
    private readonly reportedKeySet = new Set<string>();

    reportAmbiguities(
        match: EvLinkMatchResult,
        chargers: readonly EvCarLinkChargerView[],
        emit: (event: EvCarLinkEvent) => void,
    ): void {
        for (const ambiguity of match.ambiguities) {
            const key = `ambiguous|${ambiguity.chargerId}|${ambiguity.kind}|${ambiguity.atMs}`;
            if (!this.claim(key)) continue;
            const pairs = match.ambiguousBursts.find((burst) => burst.chargerEdges.some((edge) => (
                edge.deviceId === ambiguity.chargerId && edge.atMs === ambiguity.atMs && edge.kind === ambiguity.kind
            )))?.timingPairs ?? [];
            emit({
                component: 'devices',
                event: 'ev_car_link_ambiguous',
                chargerId: ambiguity.chargerId,
                chargerName: chargers.find((entry) => entry.id === ambiguity.chargerId)?.name ?? ambiguity.chargerId,
                carIds: ambiguity.carIds,
                kind: ambiguity.kind,
                reason: ambiguity.carIds.length > 1 || pairs.some((pair) => pair.chargerId !== ambiguity.chargerId)
                    ? 'rival' : 'remembered_ambiguity',
                timing: timingEvidence(match.windowMs, prioritizeOtherChargers(pairs, ambiguity.chargerId)),
            });
        }
    }

    /** A plug-in whose only fitting cars belong to another charger: no car here, said once. */
    reportSetAsideSessions(
        match: EvLinkMatchResult,
        chargers: readonly EvCarLinkChargerView[],
        activeLinks: ReadonlyMap<string, { carId: string }>,
        chargerConnectedAtMs: ReadonlyMap<string, number>,
        waitReports: EvCarLinkWaitReporter,
    ): void {
        for (const edge of match.setAsideChargerEdges) {
            const charger = chargers.find((entry) => entry.id === edge.deviceId);
            if (edge.kind !== 'connect' || !charger || activeLinks.has(edge.deviceId)) continue;
            if (chargerConnectedAtMs.get(edge.deviceId) !== edge.atMs) continue;
            if (!this.claim(`unmatched|${edge.deviceId}|${edge.atMs}`)) continue;
            const pairs = match.setAsideTiming.get(edge) ?? [];
            waitReports.unmatched(charger, 'explained_at_another_charger', pairs.map((pair) => pair.carId),
                timingEvidence(match.windowMs, pairs));
        }
    }

    /**
     * A car edge older than the coincidence window that never paired means the
     * car connected somewhere other than a PELS-known charger. Reported once per
     * edge; it carries NO vote in either direction. Not for a car a charger here
     * holds: a car confirmed on a charger whose own plug-in report came after
     * the window is at that charger, not elsewhere. Its key is still claimed, so
     * the edge is not called an away session once that link ends.
     */
    reportSessionsElsewhere(
        unmatched: readonly EvLinkEdge[], nowMs: number,
        carName: (carId: string) => string, emit: (event: EvCarLinkEvent) => void,
        /** The chargers' current links, by charger id. */
        links: ReadonlyMap<string, { carId: string }>,
    ): void {
        for (const edge of unmatched) {
            if (edge.kind !== 'connect') continue;
            if (nowMs - edge.atMs <= EV_CAR_LINK_AWAY_VERDICT_MS) continue;
            const key = `elsewhere|${edge.deviceId}|${edge.atMs}`;
            if (!this.claim(key) || holdsCar(links, edge.deviceId)) continue;
            emit({
                component: 'devices',
                event: 'ev_car_session_elsewhere',
                carId: edge.deviceId,
                carName: carName(edge.deviceId),
                reason: 'no_charger_edge',
            });
        }
    }

    /** Returns `false` when this key was already reported; records it otherwise. */
    claim(key: string): boolean {
        if (this.reportedKeySet.has(key)) return false;
        this.reportedKeySet.add(key);
        this.reportedKeys = [...this.reportedKeys, key];
        if (this.reportedKeys.length > MAX_REPORTED_KEYS) {
            const [evicted, ...rest] = this.reportedKeys;
            this.reportedKeys = rest;
            if (evicted !== undefined) this.reportedKeySet.delete(evicted); // Length-checked above.
        }
        return true;
    }
}

const MAX_REPORTED_TIMING_PAIRS = 12;

export const timingEvidence = (windowMs: number, pairs: readonly EvLinkCoincidence[]): EvLinkTimingEvidence => ({
    windowMs,
    timingPairs: pairs.slice(0, MAX_REPORTED_TIMING_PAIRS),
    timingPairsLeftOut: Math.max(0, pairs.length - MAX_REPORTED_TIMING_PAIRS),
});

const prioritizeOtherChargers = (pairs: readonly EvLinkCoincidence[], chargerId: string): EvLinkCoincidence[] => [
    ...pairs.filter((pair) => pair.chargerId !== chargerId),
    ...pairs.filter((pair) => pair.chargerId === chargerId),
];

/** Explain a disappearing provisional pairing from the decision that replaced it. */
export function* provisionalWithdrawals(
    links: Parameters<typeof findUnsupportedProvisionalLinks>[0], match: EvLinkMatchResult,
): Generator<Extract<EvCarLinkEvent, { event: 'ev_car_link_provisional_withdrawn' }>> {
    const pairings = match.provisionalCoincidences.concat(match.coincidences);
    const setAsideTiming = Array.from(match.setAsideTiming);
    for (const chargerId of findUnsupportedProvisionalLinks(links, pairings)) {
        const link = links.get(chargerId);
        if (!link) continue;
        const isOriginalEdge = (edge: EvLinkEdge): boolean => (
            edge.deviceId === chargerId && edge.atMs === link.sinceMs && edge.kind === 'connect'
        );
        const ambiguous = match.ambiguousBursts.find((burst) => burst.chargerEdges.some(isOriginalEdge));
        const setAside = setAsideTiming.find(([edge]) => isOriginalEdge(edge))?.[1];
        const pairs = ambiguous?.timingPairs ?? setAside ?? [];
        const rivals = pairs.filter((pair) => pair.carId !== link.carId || pair.chargerId !== chargerId);
        const liveRival = pairs.some((pair) => pair.chargerId !== chargerId)
            || new Set(pairs.map((pair) => pair.carId)).size > 1;
        const reason = withdrawalReason(
            Boolean(ambiguous), liveRival, Boolean(setAside), pairings, chargerId, link.carId,
        );
        yield {
            component: 'devices', event: 'ev_car_link_provisional_withdrawn', chargerId, carId: link.carId, reason,
            timing: timingEvidence(match.windowMs, rivals.concat(pairs.filter((pair) => !rivals.includes(pair)))),
        };
    }
}

function withdrawalReason(
    ambiguous: boolean,
    liveRival: boolean,
    setAside: boolean,
    pairings: readonly EvLinkCoincidence[],
    chargerId: string,
    carId: string,
): Extract<EvCarLinkEvent, { event: 'ev_car_link_provisional_withdrawn' }>['reason'] {
    if (ambiguous) return liveRival ? 'rival' : 'remembered_ambiguity';
    if (setAside) return 'explained_at_another_charger';
    const replaced = pairings.some((pair) => pair.chargerId === chargerId && pair.carId === carId
        && pair.kind === 'connect');
    return replaced ? 'plug_edge_replaced' : 'pairing_unsupported';
}
