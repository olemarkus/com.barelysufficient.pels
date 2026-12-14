import { createEvCarAssociationControl } from '../../lib/device/transport/transportServices';
import { TransportSnapshotStore } from '../../lib/device/transport/transportSnapshotStore';
import type { DeviceParseSettings } from '../../lib/device/transport/managerParseDevice';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { partialDouble } from '../helpers/partialDouble';
import { TARGETED_DEVICE_MISS_GRACE_MS } from '../../lib/device/transport/targetedSnapshotMerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EvCarLinkProducer,
  type EvCarLinkEvent,
  type EvCarLinkEventEmitter,
} from '../../lib/device/evCarLinkProducer';
import type { EvCarLinkChargerView } from '../../lib/device/evCarLinkChargerView';
import { isJournalledCarLinkEvent } from '../../lib/device/evCarLinkEvents';
import { EV_CAR_LINK_LINGER_CONFIRM_MS } from '../../lib/device/evCarLinkSelfStop';
import { createEmptyEvCarLinkSnapshot, getEvCarLinkVotes, recordEvCarLinkVote } from '../../lib/device/evCarLinkSnapshot';
import {
  EV_CAR_LINK_AWAY_VERDICT_MS,
  EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
  EV_CAR_LINK_MIN_PRIOR_VOTES,
  EV_CAR_LINK_SELF_STOP_MIN_MS,
} from '../../lib/device/evCarLink';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import type { Coordinates } from '../../lib/device/deviceCoordinates';
import type { CarPresence } from '../../lib/device/carPresence';

/**
 * Drives the real producer through whole charging sessions. Only the two inputs
 * PELS actually has are simulated: the raw car device payload (official
 * capabilities only) and the resolved charger view the transport hands over.
 */
const carDevice = (params: {
  id?: string;
  name?: string;
  state?: string;
  socPct?: number;
  /** Capability `lastUpdated`, so a stale fetch can be modelled explicitly. */
  observedAtMs?: number;
  socObservedAtMs?: number;
  available?: boolean;
}): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: params.id ?? 'car-1',
  name: params.name ?? 'Polestar',
  class: 'car',
  ...(params.available === undefined ? {} : { available: params.available }),
  capabilities: ['ev_charging_state', 'measure_battery'],
  capabilitiesObj: {
    ...(params.state === undefined ? {} : {
      ev_charging_state: {
        value: params.state,
        ...(params.observedAtMs === undefined ? {} : { lastUpdated: params.observedAtMs }),
      },
    }),
    ...(params.socPct === undefined ? {} : {
      measure_battery: {
        value: params.socPct,
        ...(params.socObservedAtMs === undefined ? {} : { lastUpdated: params.socObservedAtMs }),
      },
    }),
  },
} as unknown as HomeyDeviceLike);

const charger = (overrides: Partial<EvCarLinkChargerView> = {}): EvCarLinkChargerView => ({
  id: 'charger-1',
  name: 'Elbillader',
  evChargingState: 'plugged_out',
  measuredPowerW: 0,
  controlOn: false,
  selectedCarIds: [],
  ...overrides,
});

class Harness {
  events: EvCarLinkEvent[] = [];
  /** Readings the producer offered for adoption, and sessions it reported ended. */
  adopted: Array<{ chargerId: string; carId: string; socPct: number; socAtMs: number }> = [];
  ended: string[] = [];
  chargers: EvCarLinkChargerView[] = [charger()];
  snapshot: EvCarLinkSnapshot = createEmptyEvCarLinkSnapshot();
  /** The hub's position; none until a test sets one. */
  home: Coordinates | undefined = undefined;
  /** What an integration companion device reports about where a car is. */
  companionPresence = new Map<string, CarPresence>();
  readonly producer: EvCarLinkProducer;

  constructor() {
    this.producer = new EvCarLinkProducer({
      emit: (payload) => { this.events.push(payload); },
      getChargers: () => this.chargers,
      getSnapshot: () => this.snapshot,
      setSnapshot: (next) => { this.snapshot = next; },
      isHistoryResolved: () => true,
      onAssociatedCarStateOfCharge: (reading) => { this.adopted.push(reading); },
      onAssociationEnded: (chargerId) => { this.ended.push(chargerId); },
      location: {
        homeCoordinates: () => this.home,
        companionCarPresence: (carId) => this.companionPresence.get(carId),
      },
    });
  }

  /** Push a car payload through the realtime device-update seam. */
  car(device: HomeyDeviceLike, nowMs: number): void {
    this.producer.noteDeviceUpdate(device, nowMs);
  }

  /** Push a single capability VALUE change — how realtime changes really arrive. */
  cap(deviceId: string, capabilityId: string, value: unknown, nowMs: number): void {
    this.producer.noteCapabilityUpdate(deviceId, capabilityId, value, nowMs);
  }

  /**
   * Advance time and re-correlate. NOT a full read: an authoritative full read
   * carrying no devices means "this home has no cars" and legitimately prunes
   * membership, which is not what advancing the clock means.
   */
  tick(nowMs: number): void {
    this.producer.tick(nowMs);
  }

  setCharger(overrides: Partial<EvCarLinkChargerView>, id = 'charger-1'): void {
    this.chargers = this.chargers.map((entry) => (entry.id === id ? { ...entry, ...overrides } : entry));
  }

  of(event: EvCarLinkEvent['event']): EvCarLinkEvent[] {
    return this.events.filter((entry) => entry.event === event);
  }

  /** Narrowed accessor so self-stop assertions read the variant's own fields. */
  selfStops(): Extract<EvCarLinkEvent, { event: 'ev_car_self_stopped' }>[] {
    return this.events.flatMap((entry) => (entry.event === 'ev_car_self_stopped' ? [entry] : []));
  }
}

let h: Harness;
beforeEach(() => { h = new Harness(); });

/** Seed both sides with a first observation so later changes read as plug edges. */
const seedDisconnected = (harness: Harness, atMs: number): void => {
  harness.car(carDevice({ state: 'plugged_out', socPct: 40 }), atMs);
  harness.tick(atMs);
};

/**
 * A charger edge is only matched once a full coincidence window has elapsed, so
 * every link assertion has to advance past it. This mirrors production, where
 * the snapshot refresh ticks every ~10 s.
 */
const SETTLE_MS = EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1_000;
const SESSION_GAP_MS = EV_CAR_LINK_COINCIDENCE_WINDOW_MS * 4;

/** Plug the car in at `atMs` and advance past the settle window. */
const plugIn = (harness: Harness, atMs: number, socPct = 40): void => {
  harness.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
  harness.car(carDevice({ state: 'plugged_in_charging', socPct }), atMs);
  harness.tick(atMs + SETTLE_MS);
};

describe('linking a car to a charger', () => {
  it('links a 15-minute car report at once, and votes and persists only after both competition windows', () => {
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.tick(1_000);
    const carAt = 1_000 + 15 * 60_000;
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', carAt);
    // Linked the moment the car's report pairs with the charger's: its level flows.
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.adopted).toEqual([expect.objectContaining({ chargerId: 'charger-1', carId: 'car-1', socPct: 40 })]);
    expect(h.of('ev_car_link_provisional')).toEqual([expect.objectContaining({ carId: 'car-1', chargerId: 'charger-1' })]);
    // Past the charger edge's window but not the car edge's: still provisional.
    h.tick(carAt + EV_CAR_LINK_COINCIDENCE_WINDOW_MS - 1);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
    expect(h.snapshot.sessions).toEqual({});
    h.tick(carAt + EV_CAR_LINK_COINCIDENCE_WINDOW_MS);
    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({ carId: 'car-1', source: 'coincidence' })]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
    expect(h.snapshot.sessions['charger-1']).toMatchObject({ carId: 'car-1' });
    expect(h.ended).toEqual([]);
  });

  it('links a car that reports within seconds of the charger without waiting', () => {
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.adopted).toHaveLength(1);
    // The car unplugging ends the provisional link like any other.
    h.cap('car-1', 'ev_charging_state', 'plugged_out', 60_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.ended).toEqual(['charger-1']);
  });

  it('links each car to the charger it is selected for when both plug in together', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.chargers = [charger({ selectedCarIds: ['car-1'] }), charger({ id: 'charger-2', selectedCarIds: ['car-2'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 2_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 3_000);
    // Each car is a candidate only where it is selected: no rival, both link at once.
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-2' });
    h.tick(3_000 + W);
    expect(h.of('ev_car_link_ambiguous')).toEqual([]);
    expect(h.of('ev_car_link_provisional_withdrawn')).toEqual([]);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
    expect(getEvCarLinkVotes(h.snapshot, 'car-2', 'charger-2')).toBe(1);
  });

  it('links each car to its selected charger whatever order the four reports arrive in', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.chargers = [charger({ selectedCarIds: ['car-1'] }), charger({ id: 'charger-2', selectedCarIds: ['car-2'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    // charger-1, car-1, car-2, then charger-2: both cars fit charger-1 until charger-2 reports.
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 2_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 3_000);
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-2' });
    h.tick(4_000 + W);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
    expect(getEvCarLinkVotes(h.snapshot, 'car-2', 'charger-2')).toBe(1);
  });

  it('moves a provisional link when the car\'s own charger reports after another one', () => {
    h.chargers = [charger({ selectedCarIds: ['car-1'] }), charger({ id: 'charger-2', selectedCarIds: ['car-2'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(1_000);
    // car-1 fits only charger-2 so far, which does not select it: it still pairs there.
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 2_000);
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-1' });
    // Its own charger reports: the pairing at charger-2 is gone, and so is that link.
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(3_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toBeUndefined();
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-2' });
  });

  it('keeps a charger ambiguous when one of its two cars becomes unavailable', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 2_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 3_000);
    h.tick(1_000 + W + 1_000);
    expect(h.of('ev_car_link_ambiguous')).toHaveLength(1);
    // car-2's app goes unavailable: its edges go, but the ambiguity they made stays.
    h.car(carDevice({ id: 'car-2', state: 'plugged_in', socPct: 60, available: false }), 1_000 + W + 2_000);
    h.tick(3_000 + 2 * W);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
  });

  it('does not let match history give a car back to a charger that set it aside', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-2': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.chargers = [charger({ selectedCarIds: ['car-1'] }), charger({ id: 'charger-2', selectedCarIds: ['car-2'] })];
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 20 * 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(21 * 60_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    // charger-2's plug-in settles with car-1 set aside: explained, not unexplained.
    h.tick(1_000 + W + 1_000);
    h.tick(21 * 60_000 + W + 1_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toBeUndefined();
  });

  it('still lets a car selected nowhere it fits block the selected car\'s link', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.chargers = [charger({ selectedCarIds: ['car-1'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    // car-2 is the one on charger-1; car-1 plugs in somewhere else at the same time.
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(1_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 2_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 3_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.carId).not.toBe('car-1');
    h.tick(3_000 + 2 * W + 1_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.carId).not.toBe('car-1');
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
    // car-2's plug-in is explained by charger-1, so it is not reported as charging elsewhere.
    expect(h.of('ev_car_session_elsewhere').filter((event) => (
      event.event === 'ev_car_session_elsewhere' && event.carId === 'car-2'
    ))).toEqual([]);
  });

  it('does not let match history pick the selected car when an unselected car is the one plugged in', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.chargers = [charger({ selectedCarIds: ['car-1'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    // car-1 has been connected elsewhere for longer than a window.
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    h.tick(1_000 + 3 * W);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(2_000 + 3 * W);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 3_000 + 3 * W);
    h.tick(3_000 + 5 * W);
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.carId).not.toBe('car-1');
  });

  it('keeps today\'s ambiguity when the same two cars are selected for both chargers', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    const both = ['car-1', 'car-2'];
    h.chargers = [charger({ selectedCarIds: both }), charger({ id: 'charger-2', selectedCarIds: both })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 2_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 3_000);
    h.tick(3_000 + W);
    expect(h.of('ev_car_link_ambiguous')).toHaveLength(2);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toBeUndefined();
  });

  it('does not swap two cars between chargers when their delayed reports arrive in reverse order', () => {
    h.chargers = [charger(), charger({ id: 'charger-2' })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(1_000);
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(60_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 10 * 60_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 15 * 60_000);
    h.tick(15 * 60_000 + SETTLE_MS);
    expect(h.of('ev_car_link_ambiguous')).toHaveLength(2);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_candidate')).toEqual([]);
    expect(h.adopted).toEqual([]);
  });

  it('keeps both chargers ambiguous after earlier competing edges expire', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.chargers = [charger(), charger({ id: 'charger-2' })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    expect(h.producer.getChargerLinkState('charger-1')).toMatchObject({
      state: 'provisional', carId: 'car-1', sinceMs: 1_000,
    });
    h.cap('car-2', 'ev_charging_state', 'plugged_in', W);
    expect(h.producer.getChargerLinkState('charger-1')).toEqual({ state: 'ambiguous', sinceMs: W });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(W + 1_000);
    h.tick(2 * W + 2_000);
    expect(h.of('ev_car_link_ambiguous')).toHaveLength(2);
    h.tick(3 * W + 2_000);
    h.tick(3 * W + 3_000);
    expect(h.of('ev_car_link_candidate')).toEqual([]);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    // car-1 was alone for a moment and linked provisionally; the rival withdrew it.
    expect(h.of('ev_car_link_provisional_withdrawn')).toEqual([
      expect.objectContaining({
        carId: 'car-1', chargerId: 'charger-1', reason: 'rival',
        timing: expect.objectContaining({
          windowMs: W,
          timingPairs: expect.arrayContaining([
            { carId: 'car-2', chargerId: 'charger-1', kind: 'connect', atMs: 1_000, deltaMs: W - 1_000 },
          ]),
        }),
      }),
    ]);
    expect(h.producer.getChargerLinkState('charger-1')).toEqual({ state: 'ambiguous', sinceMs: W });
    expect(h.ended).toContain('charger-1');
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('does not use affinity after all car candidates of an ambiguous charger expire', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 2_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(W);
    h.tick(2 * W);
    h.tick(3 * W + 3_000);
    h.tick(3 * W + 4_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_candidate')).toEqual([]);
  });


  it('retains ambiguity when car-edge churn evicts the competing car from the bounded ring', () => {
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 2_000);
    for (let index = 0; index < 12; index += 1) {
      h.cap('car-2', 'ev_charging_state', 'plugged_out', 3_000 + index * 2_000);
      h.cap('car-2', 'ev_charging_state', 'plugged_in', 4_000 + index * 2_000);
    }
    h.tick(30_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_candidate')).toEqual([]);
    expect(h.of('ev_car_link_ambiguous')).toHaveLength(1);
  });


  it('keeps an unsettled bouncing session ambiguous after its first rival expires', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 60 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 1_001);
    // Each resting edge is replaced before it settles. Rival car-2 eventually
    // expires, but that is lost evidence, not proof that car-1 owned the burst.
    for (let index = 1; index <= 7; index += 1) {
      const atMs = 1_000 + index * W / 2;
      h.cap('car-1', 'ev_charging_state', 'plugged_out', atMs);
      h.cap('car-1', 'ev_charging_state', 'plugged_in', atMs + 1);
      h.setCharger({ evChargingState: 'plugged_out' });
      h.tick(atMs + 2);
      h.setCharger({ evChargingState: 'plugged_in' });
      h.tick(atMs + 3);
    }
    h.tick(1_003 + 7 * W / 2 + SETTLE_MS);
    expect(h.of('ev_car_link_candidate').filter((event) => (
      event.event === 'ev_car_link_candidate' && event.kind === 'connect'
    ))).toEqual([]);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    // car-1 was alone for a moment and linked provisionally; the rival withdrew it.
    expect(h.of('ev_car_link_provisional_withdrawn')).toEqual([
      expect.objectContaining({ carId: 'car-1', chargerId: 'charger-1' }),
    ]);
    expect(h.ended).toContain('charger-1');
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('does not open a replacement charger session from an older settled connect', () => {
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 1_000);
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(2_000);
    // The car misses its unplug report; the charger now serves another car.
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(W + 2_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    // The first session linked provisionally while both were plugged in, and
    // ended with the charger's unplug; the replacement session gets no car.
    expect(h.ended).toEqual(['charger-1']);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('links on a coincident plug-in and votes for the pair', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);

    expect(h.of('ev_car_link_candidate')).toHaveLength(1);
    const resolved = h.of('ev_car_link_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ carId: 'car-1', chargerId: 'charger-1', source: 'coincidence' });
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
  });

  it('does not link on a first observation after boot', () => {
    // No prior state on either side, so neither transition is a plug event.
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 0);
    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
    expect(h.of('ev_car_link_candidate')).toHaveLength(0);
  });

  it('reports ambiguity and votes for nobody when two cars plug in together', () => {
    h.car(carDevice({ id: 'car-A', state: 'plugged_out', socPct: 40 }), 0);
    h.car(carDevice({ id: 'car-B', state: 'plugged_out', socPct: 55 }), 0);
    h.tick(0);

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000 });
    h.car(carDevice({ id: 'car-A', state: 'plugged_in_charging', socPct: 40 }), 5_000);
    h.car(carDevice({ id: 'car-B', state: 'plugged_in_charging', socPct: 55 }), 6_000);
    // Nothing may be decided before the window closes — that is what lets the
    // second car's edge count against an otherwise-confident first vote.
    expect(h.of('ev_car_link_candidate')).toHaveLength(0);
    h.tick(5_000 + SETTLE_MS);

    expect(h.of('ev_car_link_ambiguous')).toHaveLength(1);
    expect(getEvCarLinkVotes(h.snapshot, 'car-A', 'charger-1')).toBe(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-B', 'charger-1')).toBe(0);
  });

  it('reports a session elsewhere when the car plugs in with no charger edge', () => {
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    // Past the AWAY verdict age, so "no match" is now settled.
    h.tick(10_000 + EV_CAR_LINK_AWAY_VERDICT_MS + 1_000);

    const elsewhere = h.of('ev_car_session_elsewhere');
    expect(elsewhere).toHaveLength(1);
    expect(elsewhere[0]).toMatchObject({ carId: 'car-1', reason: 'no_charger_edge' });
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
  });

  it('never reports a linked session as charged elsewhere once its edge ages out', () => {
    // Regression: an "about to expire" sweep once reported EVERY aged connect
    // edge, including ones the matcher had already explained — so each
    // successful home session produced a phantom away session ~3 min later,
    // polluting the exact signal this probe exists to measure.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    h.tick(10_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS * 2 + 10_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);
  });

  it('waits for a lagging charger edge to settle before calling an away session', () => {
    // Car connects at t=0, its charger reports 20 s later. At one window the
    // charger edge has not settled yet — reporting an away session there would
    // contradict the link that forms moments later, purely from event-ordering
    // jitter that any real integration exhibits.
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(20_000);

    h.tick(EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 5_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);

    h.tick(20_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1_000);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);
  });

  it('refuses to vote when one car edge fits two chargers', () => {
    // One physical car cannot be on two chargers, so the edge identifies
    // neither — voting for both would corrupt the affinity map.
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Garasje' })];
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true }, 'charger-2');
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    h.tick(10_000 + SETTLE_MS);

    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
    expect(h.of('ev_car_link_ambiguous').length).toBeGreaterThan(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-2')).toBe(0);
  });

  it('refuses to vote when a second charger connects late enough to contest the car edge', () => {
    // Regression: settling only the CHARGER edge left a hole. Charger A settles
    // one window after its own edge, which can be BEFORE the window around the
    // car edge has closed — so A was finalized with a persisted vote, and the
    // contest that appeared when B connected moments later could no longer
    // retract it. The two-car household this probe has to survive.
    h.chargers = [charger({ id: 'charger-A' }), charger({ id: 'charger-B', name: 'Garasje' })];
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 0);
    h.tick(0);

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true }, 'charger-A');
    h.tick(1_000);
    // Car edge lands just inside A's window, so A alone looks coincident.
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), EV_CAR_LINK_COINCIDENCE_WINDOW_MS);
    h.tick(EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1_500);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-A')).toBe(0);

    // B connects while the car edge could still be contested.
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true }, 'charger-B');
    h.tick(EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 5_000);
    h.tick(2 * EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 5_000);

    expect(h.of('ev_car_link_ambiguous').length).toBeGreaterThan(0);
    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-A')).toBe(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-B')).toBe(0);
  });

  it('links a one-car home whose charger plug bounces, with one vote for the burst', () => {
    // Prod 2026-09-12: the charger was plugged and unplugged several times in
    // quick succession while the car reported one plug-in. Every charger connect
    // edge fit that car edge, the matcher counted them as competing chargers, and
    // the session never linked — so the charger had no battery level all night.
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 33 }), 10_000);
    h.setCharger({ evChargingState: 'plugged_in', measuredPowerW: 0 });
    h.tick(10_000);
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(20_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(30_000);
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(40_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(50_000);

    // The first connect edge has settled and the car edge's window has closed,
    // but the burst's latest edge has not: nothing may be decided yet.
    h.tick(EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 30_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_ambiguous')).toEqual([]);

    h.tick(50_000 + SETTLE_MS);

    expect(h.of('ev_car_link_ambiguous')).toEqual([]);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    expect(h.of('ev_car_link_resolved')[0]).toMatchObject({
      carId: 'car-1', chargerId: 'charger-1', source: 'coincidence',
    });
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
    // The session began where the plug came to rest, not at the first bounce.
    expect(h.snapshot.sessions).toEqual({ 'charger-1': { carId: 'car-1', sinceMs: 50_000 } });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', socPct: 33 });
  });

  it('ends the session on a car-side disconnect even when the charger view is stale', () => {
    // Regression: only a charger-side disconnect cleared the link. If the
    // charger's update was missed the link survived, and every later charge
    // reading was still shadowed against a charger the car had left.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const linkedAt = 10_000 + SETTLE_MS;
    const shadowsWhileLinked = h.of('ev_car_link_soc_shadow').length;

    // Car unplugs; the charger view stays stale at plugged_in_charging.
    h.car(carDevice({ state: 'plugged_out', socPct: 41 }), linkedAt + 10_000);
    h.car(carDevice({ state: 'plugged_out', socPct: 42 }), linkedAt + 20_000);

    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(shadowsWhileLinked);
    // The affinity the session earned is history, not session state.
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(1);
  });

  it('ignores a corrupt future capability timestamp instead of freezing the car', () => {
    // `lastUpdated` is unbounded and the merge keeps whichever reading is newer,
    // so a far-future timestamp would beat every later honest report — the car's
    // plug state could never change again and no edge would ever form.
    h.car(carDevice({
      state: 'plugged_out',
      socPct: 40,
      observedAtMs: 10_000 + 365 * 24 * 60 * 60_000,
    }), 10_000);
    h.tick(10_000);
    plugIn(h, 20_000);

    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
  });

  it('does not let the prior overturn an ambiguous charger edge', () => {
    // Two live candidates the matcher refused to choose between. Resolving one
    // via history here would emit a confident link contradicting the ambiguity.
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-A|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.car(carDevice({ id: 'car-A', state: 'plugged_out', socPct: 40 }), 0);
    h.car(carDevice({ id: 'car-B', state: 'plugged_out', socPct: 55 }), 0);
    h.tick(0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ id: 'car-A', state: 'plugged_in_charging', socPct: 40 }), 5_000);
    h.car(carDevice({ id: 'car-B', state: 'plugged_in_charging', socPct: 55 }), 6_000);
    h.tick(5_000 + SETTLE_MS);

    expect(h.of('ev_car_link_ambiguous')).toHaveLength(1);
    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
  });

  it('falls back to the persisted prior when the car edge is missed', () => {
    // The car is observed already CONNECTED, so there is no edge to match — a
    // restart mid-session, or a missed transition. History identifies the car.
    // It must be connected: a disconnected car is not a candidate at all.
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    // FIRST observation of the car is already connected, so there is no edge.
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 0);
    h.tick(0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(10_000);
    h.tick(10_000 + SETTLE_MS);

    const resolved = h.of('ev_car_link_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ carId: 'car-1', source: 'affinity_prior' });
  });

  it('ignores a disconnected car when falling back to the prior', () => {
    // A guest car is on the charger; the household car with all the history is
    // parked elsewhere. Attributing the session to it would be confidently wrong.
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES + 5, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 0);
    h.tick(0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(10_000);
    h.tick(10_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
  });

  it('recovers a session from the prior when the charger is already connected at boot', () => {
    // Restart mid-session: the charger's FIRST observation is already connected,
    // so it never produces a connect edge and the edge-driven paths never see it.
    // Without a prior pass the whole session loses its shadow and self-stop.
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.chargers = [charger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true })];
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 0);

    const resolved = h.of('ev_car_link_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ carId: 'car-1', source: 'affinity_prior' });
  });


  it('recovers a cold-start charger from affinity when its initially unavailable car recovers', () => {
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40, available: false }), 1_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.snapshot.sessions).toEqual({});

    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42, available: true }), 60_000);

    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({
      carId: 'car-1', chargerId: 'charger-1', source: 'affinity_prior',
    })]);
    expect(h.of('ev_car_link_candidate')).toEqual([]);
    expect(h.snapshot.sessions?.['charger-1']).toEqual({ carId: 'car-1', sinceMs: 1_000 });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', socPct: 42 });
  });

  it('does not resurrect a session whose charger has already unplugged', () => {
    // A short session: the disconnect lands before the connect edge has settled,
    // so the connect coincidence is processed after the session was cleared.
    // Reviving it would attribute later charge readings to an unplugged car.
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    // Unplugged again well inside the settle window.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 41 }), 30_000);
    h.tick(30_000 + SETTLE_MS);

    // A charge reading now must not be attributed to any charger.
    h.car(carDevice({ state: 'plugged_out', socPct: 42 }), 30_000 + SETTLE_MS + 10_000);
    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(0);
  });

  it('detects charging elsewhere from rising charge against an idle charger', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    // Charger goes idle but the car keeps gaining charge — it is on another plug.
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42 }), idleAt + 60_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 44 }), idleAt + 120_000);

    expect(h.of('ev_car_session_elsewhere')).toEqual([
      expect.objectContaining({ reason: 'charger_idle_while_soc_rising' }),
    ]);
  });

  it('does not call a rise that began while the charger delivered an away session', () => {
    // Field report (v3.34.1): the first reading after the charger read idle
    // was compared with one taken before, so a rise the charger delivered
    // counted as proof the car charged somewhere else.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42 }), idleAt + 60_000);

    expect(h.of('ev_car_session_elsewhere')).toEqual([]);
  });

  it('does not call an idle car\'s drift by a tenth an away session', () => {
    // Field report (v3.35.0): a paused Tesla read 42.7, drifted down to 41.9
    // and then read 42.0; the tenth up was logged as charging elsewhere.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    [42.7, 42.3, 41.9, 42].forEach((socPct, index) => {
      h.car(carDevice({ state: 'plugged_in_paused', socPct }), idleAt + (index + 1) * 60_000);
    });

    expect(h.of('ev_car_session_elsewhere')).toEqual([]);
  });

  it('counts tenths that add up to a point while the charger sits idle', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    [41, 41.4, 41.7].forEach((socPct, index) => {
      h.car(carDevice({ state: 'plugged_in_charging', socPct }), idleAt + (index + 1) * 60_000);
    });
    expect(h.of('ev_car_session_elsewhere')).toEqual([]);

    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42 }), idleAt + 4 * 60_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(1);
  });

  it('does not report a session again after its car was briefly unavailable', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 41 }), idleAt + 60_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42 }), idleAt + 120_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(1);

    // The car app drops out and comes back; the persisted session resumes.
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42, available: false }), idleAt + 180_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 43, available: true }), idleAt + 240_000);
    expect(h.of('ev_car_link_resumed')).toHaveLength(1);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 44 }), idleAt + 300_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 45 }), idleAt + 360_000);

    expect(h.of('ev_car_session_elsewhere')).toHaveLength(1);
  });

  it('logs a car\'s charge once per whole percent, not with every tenth', () => {
    // Field report (v3.35.0): a Tesla reporting tenths logged a shadow line
    // per reading and overflowed the problem report's hourly log room.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const linkedAt = 10_000 + SETTLE_MS;
    const before = h.of('ev_car_link_soc_shadow').length;
    [42.1, 42.4, 42.8, 43.2, 43.6].forEach((socPct, index) => {
      h.car(carDevice({ state: 'plugged_in_charging', socPct }), linkedAt + (index + 1) * 60_000);
    });

    expect(h.of('ev_car_link_soc_shadow').slice(before).map((event) => (
      event.event === 'ev_car_link_soc_shadow' ? event.carSocPct : null
    ))).toEqual([42.1, 43.2]);
  });

  it('reports charging elsewhere once per session, not with every reading', () => {
    // Field report (v3.34.1): ~90 identical verdicts an hour for one session
    // overflowed the problem report's log.
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const idleAt = 10_000 + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAt);
    for (let step = 1; step <= 6; step += 1) {
      h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 + step }), idleAt + step * 60_000);
    }
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(1);

    // A new session may be reported again.
    const outAt = idleAt + 10 * 60_000;
    h.setCharger({ evChargingState: 'plugged_out', controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 46 }), outAt);
    h.tick(outAt + SESSION_GAP_MS);
    const againAt = outAt + SESSION_GAP_MS + 10_000;
    plugIn(h, againAt, 46);
    const idleAgainAt = againAt + SETTLE_MS + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.tick(idleAgainAt);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 47 }), idleAgainAt + 60_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 48 }), idleAgainAt + 120_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(2);
  });
});

describe('self-stop detection', () => {
  /** Link the pair and leave it charging; returns the time the link is live. */
  const linkAndCharge = (atMs: number): number => {
    seedDisconnected(h, 0);
    plugIn(h, atMs, 79);
    return atMs + SETTLE_MS;
  };

  it('banks no self-stop evidence for a provisional link, even after the charger unplugs', () => {
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 79 }), 10_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    // The car stops on its own well inside the rival window.
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), 20_000);
    h.tick(20_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toEqual([]);
    expect(h.snapshot.cars['car-1']).toBeUndefined();
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });
    // An Easee that ends the session reads unplugged while the car stays connected:
    // a provisional link does not linger into the self-stop watcher either.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0 });
    h.tick(30_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    h.tick(30_000 + 3 * EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toEqual([]);
    expect(h.snapshot.cars['car-1']).toBeUndefined();
  });

  it('reports the car stopping on its own once the dwell elapses', () => {
    const linkedAt = linkAndCharge(10_000);
    // Car reaches its own limit: connected, not charging, charger still live.
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), linkedAt + 10_000);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });

    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    const stopped = h.of('ev_car_self_stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      carId: 'car-1',
      chargerId: 'charger-1',
      subReason: 'car_not_charging',
      stoppedAtSocPct: 80,
    });
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({
      kind: 'self_stopped', cause: 'device_not_accepting',
    });
    h.setCharger({ measuredPowerW: 7_000 });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 80 }), linkedAt + 20_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });
  });

  it('distinguishes the car holding on its own schedule', () => {
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in_paused', socPct: 55 }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')[0]).toMatchObject({ subReason: 'car_schedule_hold' });
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({
      kind: 'self_stopped', cause: 'device_schedule',
    });
  });

  it('reports a qualified matched car limit only with current-session idle power and level', () => {
    h.snapshot.cars['car-1'] = { stopSocPct: [80, 80], lastObservedAtMs: 1 };
    const linkedAt = linkAndCharge(10_000);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });

    h.setCharger({ measuredPowerW: 0, measuredPowerObservedAtMs: linkedAt });
    // Zero is an invalid capability timestamp and falls back to arrival time;
    // a valid old timestamp leaves the accepted 79% reading intact.
    h.car(carDevice({ state: 'plugged_in', socPct: 80, socObservedAtMs: 1 }), linkedAt + 5_000);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), linkedAt + 10_000);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'limit_reached' });
    h.car(carDevice({ state: 'plugged_in', socPct: 40, socObservedAtMs: 1 }), linkedAt + 15_000);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'limit_reached' });

    h.setCharger({ measuredPowerW: undefined });
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });
    h.setCharger({ measuredPowerW: 0, measuredPowerObservedAtMs: 0 });
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });

    h.setCharger({ measuredPowerW: 7_000, measuredPowerObservedAtMs: linkedAt + 20_000 });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 80 }), linkedAt + 20_000);
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'none' });
  });

  it('does not fire on a momentary zero mid-ramp', () => {
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 60 }), linkedAt + 10_000);
    h.tick(linkedAt + 15_000);
    // Draw returns well inside the dwell window.
    h.setCharger({ measuredPowerW: 7_000 });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 61 }), linkedAt + 20_000);
    h.tick(linkedAt + 20_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);
  });

  it('reports once per episode, not once per tick', () => {
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), linkedAt + 10_000);
    const firstReport = linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS;
    h.tick(firstReport);
    h.tick(firstReport + 60_000);
    h.tick(firstReport + 120_000);
    expect(h.of('ev_car_self_stopped')).toHaveLength(1);
  });

  it('restarts the dwell when a schedule hold turns into not-charging', () => {
    // Regression: both reasons are non-null, so a reason change reused the
    // previous episode's start time. A two-minute schedule hold that flipped to
    // `plugged_in` therefore reported `car_not_charging` at once and persisted
    // the charge as observed-limit evidence for a condition that had held for
    // seconds — poisoning the exact statistic this probe exists to gather.
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ measuredPowerW: 0 });
    const holdAt = linkedAt + 10_000;
    h.car(carDevice({ state: 'plugged_in_paused', socPct: 55 }), holdAt);
    h.tick(holdAt + EV_CAR_LINK_SELF_STOP_MIN_MS - 2_000);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);

    // The hold ends just short of the dwell; a new episode starts here.
    const flipAt = holdAt + EV_CAR_LINK_SELF_STOP_MIN_MS - 2_000;
    h.car(carDevice({ state: 'plugged_in', socPct: 55 }), flipAt);
    h.tick(flipAt + 3_000);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);
    // The charge must not be banked as charge-limit evidence yet either.
    expect(h.snapshot.cars['car-1']?.stopSocPct ?? []).toHaveLength(0);

    // Only once the new reason has held for its own full dwell.
    h.tick(flipAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);
    const stopped = h.selfStops();
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ subReason: 'car_not_charging', stoppedAtSocPct: 55 });
    expect(h.snapshot.cars['car-1']?.stopSocPct).toEqual([55]);
  });

  it('does not re-report one stop across a gap in power telemetry', () => {
    // An unavailable power read used to re-arm reporting. When the same idle
    // telemetry returned and completed another dwell, one uninterrupted physical
    // stop was reported and banked twice — and two samples is exactly the
    // threshold for publishing a confident observed charge limit.
    const linkedAt = linkAndCharge(10_000);
    const stoppedAt = linkedAt + 10_000;
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), stoppedAt);
    h.tick(stoppedAt + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.selfStops()).toHaveLength(1);

    // Power telemetry drops out, then returns with the car still stopped and
    // stays idle long enough to clear a whole second dwell.
    h.setCharger({ measuredPowerW: undefined });
    h.tick(stoppedAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 30_000);
    h.setCharger({ measuredPowerW: 0 });
    const returnedAt = stoppedAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 60_000;
    h.tick(returnedAt);
    h.tick(returnedAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.selfStops()).toHaveLength(1);
    expect(h.snapshot.cars['car-1']?.stopSocPct).toEqual([80]);
  });

  it('does not bank a charge reading carried over from an earlier session', () => {
    // `mergeCarObservation` deliberately carries the last-known percentage
    // forward when later updates omit `measure_battery`. Banking it as where the
    // car stopped in a NEW session publishes a confidently wrong observed limit.
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    // Unplug, then start a fresh session whose car updates carry no charge at all.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out' }), SETTLE_MS + 200_000);
    h.tick(SETTLE_MS + 200_000);
    // This session's car updates carry NO charge at all, so the only percentage
    // on hand is the one last seen in the previous session.
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging' }), SETTLE_MS + 300_000);
    h.tick(SETTLE_MS + 300_000 + SETTLE_MS);
    const linkedAt = SETTLE_MS + 300_000 + SETTLE_MS;

    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in' }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);

    expect(h.selfStops()).toHaveLength(1);
    expect(h.snapshot.cars['car-1']?.stopSocPct ?? []).toHaveLength(0);
  });

  it('accumulates the stop charge level across sessions as an observed limit', () => {
    const runSession = (startMs: number, stopSocPct: number): void => {
      h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
      h.car(carDevice({ state: 'plugged_out', socPct: 40 }), startMs);
      h.tick(startMs);
      plugIn(h, startMs + 10_000);
      const linkedAt = startMs + 10_000 + SETTLE_MS;
      h.setCharger({ measuredPowerW: 0 });
      h.car(carDevice({ state: 'plugged_in', socPct: stopSocPct }), linkedAt + 10_000);
      h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    };
    runSession(0, 80);
    runSession(SESSION_GAP_MS, 79.8);

    const stops = h.of('ev_car_self_stopped');
    expect(stops).toHaveLength(2);
    // Second session can name a candidate limit; a tight spread is what makes it
    // trustworthy, and it is reported alongside.
    expect(stops[1]).toMatchObject({ observedLimitPct: 79.9, observedLimitSamples: 2 });
    expect(stops[1]).toMatchObject({ observedLimitSpreadPct: 0.2 });
  });
});

describe('self-stop evidence is the car\'s own', () => {
  const linkAndCharge = (atMs: number, socPct = 60): number => {
    seedDisconnected(h, 0);
    plugIn(h, atMs, socPct);
    return atMs + SETTLE_MS;
  };

  it('does not bank a stop PELS commanded', () => {
    // A PELS pause reads exactly like a car stop from the car's side.
    const linkedAt = linkAndCharge(10_000);
    h.producer.noteStopCommand('charger-1', linkedAt + 5_000);
    h.setCharger({ evChargingState: 'plugged_in', measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 64 }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.selfStops()).toHaveLength(0);
    expect(h.snapshot.cars['car-1']).toBeUndefined();
  });

  it('does not bank a stop while the charger holds the session paused', () => {
    // Where PELS's 0 A pause and a charger-app schedule both land.
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ evChargingState: 'plugged_in_paused', measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in', socPct: 64 }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.selfStops()).toHaveLength(0);
  });

  it('does not bank a car that never charged in this session', () => {
    // Production, 2026-09-15: PELS switched an Easee on during its resume
    // hold-off, the car sat not-charging for two minutes with nothing flowing,
    // and that was banked as the car's limit at 42 %.
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 0, controlOn: true });
    h.car(carDevice({ state: 'plugged_in', socPct: 42 }), 10_000);
    h.tick(10_000 + SETTLE_MS);
    h.tick(10_000 + SETTLE_MS + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    expect(h.selfStops()).toHaveLength(0);
  });

  it('banks the stop when the charger ends the session with the car still plugged in', () => {
    // Production, 2026-09-26: at the car's 70 % limit the Easee read
    // `plugged_out` at 03:15:59 and the car reported `plugged_in` 17 s later.
    // The charger's edge ended the association before the car said anything.
    const linkedAt = linkAndCharge(10_000, 68);
    const endedAt = linkedAt + 60_000;
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.tick(endedAt);
    expect(h.ended).toEqual(['charger-1']);

    h.car(carDevice({ state: 'plugged_in', socPct: 70 }), endedAt + 17_000);
    h.tick(endedAt + 17_000 + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);
    // A physical unplug reads the same on the charger; the stop is only the
    // car's once the car has stayed connected past the confirm window.
    expect(h.selfStops()).toHaveLength(0);
    h.tick(endedAt + EV_CAR_LINK_LINGER_CONFIRM_MS + 1_000);

    expect(h.selfStops()).toHaveLength(1);
    expect(h.selfStops()[0]).toMatchObject({
      subReason: 'car_not_charging',
      stoppedAtSocPct: 70,
      chargerState: 'plugged_out',
    });
    expect(h.snapshot.cars['car-1']?.stopSocPct).toEqual([70]);
  });

  it('stops watching an ended session once the car is unplugged', () => {
    const linkedAt = linkAndCharge(10_000, 68);
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.tick(linkedAt + 60_000);
    h.car(carDevice({ state: 'plugged_out', socPct: 70 }), linkedAt + 70_000);
    h.car(carDevice({ state: 'plugged_in', socPct: 70 }), linkedAt + 80_000);
    h.tick(linkedAt + 80_000 + EV_CAR_LINK_LINGER_CONFIRM_MS + 1_000);

    expect(h.selfStops()).toHaveLength(0);
  });

  it('does not bank a PELS pause that a delayed power report keeps hiding', () => {
    // With the live feed down (a 5-minute poll), or power reported by a Flow,
    // passes keep seeing the last 7 kW reading after PELS has paused the
    // charger. The pause must be judged against when that reading was taken.
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ measuredPowerObservedAtMs: linkedAt });
    h.producer.noteStopCommand('charger-1', linkedAt + 60_000);
    for (let atMs = linkedAt + 90_000; atMs <= linkedAt + 5 * 60_000; atMs += 30_000) h.tick(atMs);
    const readAt = linkedAt + 5 * 60_000 + 10_000;
    h.setCharger({ evChargingState: 'plugged_in', measuredPowerW: 0, measuredPowerObservedAtMs: readAt });
    h.car(carDevice({ state: 'plugged_in', socPct: 64 }), readAt);
    h.tick(readAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.selfStops()).toHaveLength(0);
  });

  it('does not bank a stop someone else switched off', () => {
    // An owner's "car at 80 % → charger off" Flow: the charger still reads
    // connected, its switch reads off, and the car reports not charging.
    const linkedAt = linkAndCharge(10_000);
    h.setCharger({ evChargingState: 'plugged_in', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_in', socPct: 80 }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);

    expect(h.selfStops()).toHaveLength(0);
  });

  it('qualifies a limit from two agreeing stops, and drops it when the car charges past it', () => {
    const runSession = (startMs: number, stopSocPct: number): void => {
      h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0 });
      h.car(carDevice({ state: 'plugged_out', socPct: 40 }), startMs);
      h.tick(startMs);
      plugIn(h, startMs + 10_000);
      const linkedAt = startMs + 10_000 + SETTLE_MS;
      h.setCharger({ measuredPowerW: 0 });
      h.car(carDevice({ state: 'plugged_in', socPct: stopSocPct }), linkedAt + 10_000);
      h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    };
    runSession(0, 70);
    expect(h.selfStops()[0]?.chargeLimitPct).toBeUndefined();
    runSession(SESSION_GAP_MS, 70);
    expect(h.selfStops()[1]).toMatchObject({ chargeLimitPct: 70 });
    expect(h.producer.getTaskDeliveryConstraint('charger-1')).toEqual({ kind: 'limit_reached' });

    // A car that arrives above its home limit (fast-charged on a trip) proves
    // nothing about where it stops here.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 85 }), SESSION_GAP_MS * 2);
    h.tick(SESSION_GAP_MS * 2);
    plugIn(h, SESSION_GAP_MS * 2 + 10_000, 85);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 86 }), SESSION_GAP_MS * 2 + 10_000 + SETTLE_MS + 60_000);
    expect(h.of('ev_car_observed_limit_disproven')).toEqual([]);

    // The owner raises the limit: the car charges on past 70 % in a session.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), SESSION_GAP_MS * 3);
    h.tick(SESSION_GAP_MS * 3);
    plugIn(h, SESSION_GAP_MS * 3 + 10_000, 69);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 72 }), SESSION_GAP_MS * 3 + 10_000 + SETTLE_MS + 60_000);

    expect(h.of('ev_car_observed_limit_disproven')).toEqual([expect.objectContaining({
      carId: 'car-1', chargeLimitPct: 70, socPct: 72,
    })]);
    expect(h.snapshot.cars['car-1']).toBeUndefined();
  });
});

describe('state-of-charge shadow', () => {
  it('reports the car reading against the flow-card value and offers it for adoption', () => {
    seedDisconnected(h, 0);
    h.setCharger({ reportedSocPct: 71 });
    plugIn(h, 10_000);
    const readingAt = 10_000 + SETTLE_MS + 5_000;
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 74 }), readingAt);

    const shadow = h.of('ev_car_link_soc_shadow');
    expect(shadow).toHaveLength(1);
    expect(shadow[0]).toMatchObject({
      carSocPct: 74, reportedSocPct: 71, deltaPct: 3, wouldAdopt: true,
    });
    // The producer offers the reading; it never mutates its charger views, which
    // are read-only inputs built fresh from the committed snapshot.
    expect(h.chargers[0].reportedSocPct).toBe(71);
    // Offered repeatedly and idempotently, not once on change: the level is a
    // value the probe holds, so an associated charger can always ask for it.
    // The consumer writes only when it actually moves.
    // No stops banked yet, so no charge limit rides with the level.
    expect(h.adopted).toContainEqual(
      { chargerId: 'charger-1', carId: 'car-1', socPct: 74, socAtMs: readingAt, configuredChargeLimitPct: null },
    );
  });

  it('never lends a charge limit inferred from the car\'s own stops', () => {
    // Two agreeing stops qualify a limit for explaining a stop, but a smart task
    // plans to the limit it is lent, and only a limit the car app reports follows
    // the owner raising it in the car.
    h.snapshot = {
      ...h.snapshot,
      cars: { 'car-1': { stopSocPct: [70, 70], lastObservedAtMs: 1 } },
    };
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    expect(h.adopted.at(-1)).toMatchObject({ carId: 'car-1', socPct: 55, configuredChargeLimitPct: null });
  });

  it('offers nothing for a car with no session', () => {
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_out', socPct: 62 }), 10_000);
    expect(h.adopted).toEqual([]);
  });

  it('keeps offering the level while the car reports nothing new', () => {
    // The case that made adoption stall when it was driven by change events: a
    // car sitting at one percentage publishes nothing, so a charger that missed
    // the one notification had no level at all.
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    const afterLink = h.adopted.length;
    expect(afterLink).toBeGreaterThan(0);

    h.tick(10_000 + SETTLE_MS + 60_000);

    expect(h.adopted.length).toBeGreaterThan(afterLink);
    expect(h.adopted[h.adopted.length - 1]).toMatchObject({ carId: 'car-1', socPct: 55 });
  });

  it('reports the session ending so a consumer can drop what it adopted', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    expect(h.ended).toEqual([]);

    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 80 }), 10_000 + SETTLE_MS + 10_000);

    expect(h.ended).toEqual(['charger-1']);
  });

  it('says nothing while no link is established', () => {
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_out', socPct: 62 }), 10_000);
    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(0);
  });
});

describe('observation ordering and membership', () => {
  it('refuses a fetched observation older than one already held', () => {
    // A device fetch can start before a realtime update and land after it.
    // Applying the older payload would manufacture a disconnect edge, then a
    // reconnect edge from the next fresh update — two phantom plug events.
    seedDisconnected(h, 0);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40, observedAtMs: 60_000 }), 60_000);
    // Stale fetch result arrives afterwards carrying the PREVIOUS plug state.
    h.producer.observe(
      ([carDevice({ state: 'plugged_out', socPct: 40, observedAtMs: 30_000 })]),
      { fullRefresh: false, nowMs: 61_000 },
    );
    // The charger's own edge lands within the window of the genuine car edge.
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(70_000);
    h.tick(70_000 + SETTLE_MS);

    // The stale payload manufactured neither a disconnect nor an away session,
    // and the one true connect edge still links.
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
  });

  it('stores no observation for a car that has no readable plug state', () => {
    // An unknown must not be stored and handed inward. A car whose capability is
    // unreadable holds no observation until a valid reading arrives; it is only
    // requested again, so that reading is seen.
    h.producer.observe(([{
      ...HOMEY_DEVICE_FIELDS,
      id: 'car-1', name: 'Polestar', class: 'car',
      capabilities: ['ev_charging_state'], capabilitiesObj: {},
    } as unknown as HomeyDeviceLike]), { fullRefresh: true, nowMs: 0 });
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.tick(1_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.events).toHaveLength(0);
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
  });

  it('keeps the last valid plug state across a malformed update', () => {
    // An absent/unreadable capability is an ABSENT observation, not "unplugged".
    // Storing undefined would erase the last trusted state, and the following
    // genuine transition would compare against it and produce no edge at all —
    // the session could then neither link nor clear.
    seedDisconnected(h, 0);
    h.car({
      ...HOMEY_DEVICE_FIELDS,
      id: 'car-1', name: 'Polestar', class: 'car',
      capabilities: ['ev_charging_state'], capabilitiesObj: {},
    } as unknown as HomeyDeviceLike, 5_000);

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    h.tick(10_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
  });

  it('does not let a stale fetch roll charge backward when the plug state is unchanged', () => {
    // Charge and plug state are separate capabilities. Gating both on the plug
    // timestamp lets an older fetched battery value through for the whole of a
    // charging session, faking a rising-charge/elsewhere event or a wrong
    // self-stop reading.
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({
      state: 'plugged_in_charging', socPct: 40, observedAtMs: 10_000, socObservedAtMs: 10_000,
    }), 10_000);
    h.tick(10_000 + SETTLE_MS);

    const linkedAt = 10_000 + SETTLE_MS;
    h.car(carDevice({
      state: 'plugged_in_charging', socPct: 55, observedAtMs: 10_000, socObservedAtMs: linkedAt,
    }), linkedAt);
    const afterFresh = h.of('ev_car_link_soc_shadow').length;

    // Stale fetch: same (unchanged) plug timestamp, older battery reading.
    h.producer.observe(([carDevice({
      state: 'plugged_in_charging', socPct: 40, observedAtMs: 10_000, socObservedAtMs: 10_000,
    })]), { fullRefresh: false, nowMs: linkedAt + 5_000 });

    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(afterFresh);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);
  });

  it('moves a car to its new charger instead of linking both', () => {
    // A missed disconnect leaves the old charger's link behind; one car cannot
    // occupy two chargers, and a double link double-counts charge readings.
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Garasje' })];
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    h.tick(10_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);

    // Second charger picks the car up; the first never reported a disconnect.
    const t = 10_000 + SETTLE_MS;
    h.car(carDevice({ state: 'plugged_out', socPct: 41 }), t + 1_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 41 }), t + 2_000);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true }, 'charger-2');
    h.tick(t + 3_000);
    h.tick(t + 3_000 + SETTLE_MS);

    const shadowsBefore = h.of('ev_car_link_soc_shadow');
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 42 }), t + 3_000 + SETTLE_MS + 5_000);
    const added = h.of('ev_car_link_soc_shadow').slice(shadowsBefore.length);
    // EXACTLY one — `<= 1` would also pass if the link were lost entirely, which
    // is a different bug wearing the same number.
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ chargerId: 'charger-2', carSocPct: 42 });
  });

  it('drops a car Homey no longer reports on a full refresh', () => {
    // The affinity fallback treats every tracked car as a candidate, so a
    // deleted car with persisted votes would otherwise own live sessions
    // forever — and its id would be re-requested on every targeted refresh.
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
    const other = { id: 'other', name: 'Ovn', class: 'heater', capabilities: [], capabilitiesObj: {} };
    h.producer.observe(([other as unknown as HomeyDeviceLike]), { fullRefresh: true, nowMs: 2_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
  });

  it('prunes the last car on a committed empty full read', () => {
    // No second emptiness guard here: the refresh pipeline's abandon-grace has
    // already ruled that an empty COMMITTED full read is genuine. Re-gating would
    // stack two graces and leave the final car tracked forever.
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
    h.producer.observe(([]), { fullRefresh: true, nowMs: 1_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
  });

  it('keeps membership additive on a targeted refresh', () => {
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 1_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
  });
});

describe('charge-limit evidence', () => {
  const stopAt = (socPct: number, reasonState: string, startMs: number): void => {
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), startMs);
    h.tick(startMs);
    plugIn(h, startMs + 10_000);
    const linkedAt = startMs + 10_000 + SETTLE_MS;
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: reasonState, socPct }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
  };

  it('excludes schedule holds from the observed charge limit', () => {
    // A smart-charging schedule pauses at whatever percentage it likes. Two such
    // holds would clear the two-sample threshold and publish a confident
    // `observedLimitPct` that is not a limit at all.
    stopAt(43, 'plugged_in_paused', 0);
    stopAt(67, 'plugged_in_paused', SESSION_GAP_MS);

    const stops = h.selfStops();
    expect(stops).toHaveLength(2);
    expect(stops.every((e) => e.subReason === 'car_schedule_hold')).toBe(true);
    expect(stops[1].observedLimitPct).toBeUndefined();
    expect(stops[1].observedLimitSamples).toBe(0);
  });

  it('still builds the limit from genuine not-charging stops', () => {
    stopAt(80, 'plugged_in', 0);
    stopAt(79.8, 'plugged_in', SESSION_GAP_MS);
    const stops = h.selfStops();
    expect(stops[1]).toMatchObject({ observedLimitPct: 79.9, observedLimitSamples: 2 });
  });
});

describe('session lifecycle', () => {
  it('forgets the session link on unplug but keeps the affinity votes', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    const linkedAt = 10_000 + SETTLE_MS;

    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 80 }), linkedAt + 10_000);

    // Votes survive the session; a later charge reading no longer shadows.
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBeGreaterThanOrEqual(1);
    const before = h.of('ev_car_link_soc_shadow').length;
    h.car(carDevice({ state: 'plugged_out', socPct: 81 }), linkedAt + 20_000);
    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(before);
  });

  it('reports no association for a charger that has never linked', () => {
    seedDisconnected(h, 0);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('exposes the associated car once the session resolves', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({
      carId: 'car-1',
      carName: 'Polestar',
      chargingState: 'plugged_in_charging',
      socPct: 55,
    });
  });

  it('drops the association the moment the car unplugs', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    const linkedAt = 10_000 + SETTLE_MS;

    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out', socPct: 80 }), linkedAt + 10_000);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('suspends an unavailable car and resumes the persisted session on recovery', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    expect(h.snapshot.sessions?.['charger-1']).toMatchObject({ carId: 'car-1' });

    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, available: false }), SETTLE_MS + 200_000);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.ended).toEqual(['charger-1']);
    expect(h.snapshot.sessions?.['charger-1']).toMatchObject({ carId: 'car-1' });

    h.car(carDevice({ state: 'plugged_in_charging', socPct: 56, available: true }), SETTLE_MS + 210_000);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({
      carId: 'car-1', socPct: 56,
    });
    expect(h.of('ev_car_link_resumed')).toHaveLength(1);
  });

  it('clears a suspended session when the recovered car reports disconnected', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, available: false }), SETTLE_MS + 200_000);

    h.car(carDevice({ state: 'plugged_out', socPct: 55, available: true }), SETTLE_MS + 210_000);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.snapshot.sessions?.['charger-1']).toBeUndefined();
  });

  it('does not consume capability changes or self-stop evidence while unavailable', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, available: false }), SETTLE_MS + 200_000);

    const shadows = h.of('ev_car_link_soc_shadow').length;
    h.cap('car-1', 'measure_battery', 80, SETTLE_MS + 210_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', SETTLE_MS + 220_000);
    h.tick(SETTLE_MS + 220_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);

    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(shadows);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('does not resume across a charger disconnect observed while the car is unavailable', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, available: false }), SETTLE_MS + 200_000);

    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.cap('charger-1', 'evcharger_charging_state', 'plugged_out', SETTLE_MS + 210_000);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.cap('charger-1', 'evcharger_charging_state', 'plugged_in_charging', SETTLE_MS + 220_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 56, available: true }), SETTLE_MS + 230_000);

    expect(h.snapshot.sessions?.['charger-1']).toBeUndefined();
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.of('ev_car_link_resumed')).toHaveLength(0);
  });

  it('ignores devices that are not cars', () => {
    const thermostat = {
      id: 'thermo', name: 'Stue', class: 'thermostat', capabilities: [], capabilitiesObj: {},
    } as unknown as HomeyDeviceLike;
    h.producer.noteDeviceUpdate(thermostat, 0);
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
    expect(h.events).toHaveLength(0);
  });
});

describe('realtime capability events', () => {
  // Capability VALUE changes arrive on the per-capability seam, NOT on
  // `device.update`. Driving the probe only from full payloads hid the fact that
  // it was never wired to the path a real plug transition takes: on hardware it
  // saw nothing between fetches, so plug-edge correlation could not fire at all.
  it('links from capability events alone', () => {
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 10_000);
    h.cap('car-1', 'measure_battery', 41, 12_000);
    h.cap('charger-1', 'measure_power', 7_000, 12_500);
    h.cap('car-1', 'measure_battery', 42, 10_000 + SETTLE_MS);

    const resolved = h.of('ev_car_link_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ carId: 'car-1', chargerId: 'charger-1', source: 'coincidence' });
    expect(h.of('ev_car_link_soc_shadow').length).toBeGreaterThan(0);
  });

  it('ignores capability events for devices it does not track', () => {
    h.cap('unknown-device', 'ev_charging_state', 'plugged_in_charging', 1_000);
    h.cap('unknown-device', 'measure_battery', 50, 2_000);
    expect(h.events).toHaveLength(0);
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
  });

  it('keeps the held value when a capability event is unreadable or stale', () => {
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 10_000);
    h.cap('car-1', 'ev_charging_state', 'nonsense', 11_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_out', 5_000);

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(10_500);
    h.tick(10_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
  });
});

describe('round-five ordering holes', () => {
  it('does not vote for the first charger while a later one is still competing', () => {
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Garasje' })];
    seedDisconnected(h, 0);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.tick(1_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 80_000);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true }, 'charger-2');
    h.tick(85_000);
    h.tick(1_000 + SETTLE_MS);

    expect(h.of('ev_car_link_resolved')).toHaveLength(0);
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
  });

  it('restarts the self-stop dwell when the reason changes', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 60);
    const linkedAt = 10_000 + SETTLE_MS;
    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in_paused', socPct: 60 }), linkedAt + 1_000);
    h.tick(linkedAt + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);

    h.car(carDevice({ state: 'plugged_in', socPct: 60 }), linkedAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 1_000);
    h.tick(linkedAt + EV_CAR_LINK_SELF_STOP_MIN_MS + 2_000);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);

    h.tick(linkedAt + (EV_CAR_LINK_SELF_STOP_MIN_MS * 2) + 5_000);
    expect(h.selfStops()).toHaveLength(1);
    expect(h.selfStops()[0].subReason).toBe('car_not_charging');
  });

  it('clears the link on a car-side disconnect even if the charger never agrees', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    const linkedAt = 10_000 + SETTLE_MS;

    h.car(carDevice({ state: 'plugged_out', socPct: 55 }), linkedAt + 5_000);
    const before = h.of('ev_car_link_soc_shadow').length;
    h.car(carDevice({ state: 'plugged_out', socPct: 56 }), linkedAt + 10_000);
    expect(h.of('ev_car_link_soc_shadow')).toHaveLength(before);
  });
});

describe('round-seven findings', () => {
  it('never reports a stop percentage this session did not observe', () => {
    // The merge deliberately carries the last-known charge forward. Reporting it
    // as `stoppedAtSocPct` claims the car stopped at a number never seen in this
    // session — the log would be confidently wrong even though the sample is
    // correctly withheld.
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.car(carDevice({ state: 'plugged_out' }), SETTLE_MS + 200_000);
    h.tick(SETTLE_MS + 200_000);

    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.car(carDevice({ state: 'plugged_in_charging' }), SETTLE_MS + 300_000);
    h.tick(SETTLE_MS + 300_000 + SETTLE_MS);
    const linkedAt = SETTLE_MS + 300_000 + SETTLE_MS;

    h.setCharger({ measuredPowerW: 0 });
    h.car(carDevice({ state: 'plugged_in' }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);

    const stops = h.selfStops();
    expect(stops).toHaveLength(1);
    expect(stops[0].stoppedAtSocPct).toBeUndefined();
  });

  it('drops a car that repeated targeted reads no longer return, but not on a burst', () => {
    // The periodic refresh is ALWAYS targeted, so a deleted car would otherwise
    // never be forgotten — it keeps being requested and stays an affinity
    // candidate. One miss is not proof, and post-actuation and stuck-command
    // refreshes come in bursts, so it takes the snapshot's own grace: enough
    // misses AND long enough.
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([]), { fullRefresh: false, nowMs: 1_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 2_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 3_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([]), { fullRefresh: false, nowMs: 1_000 + TARGETED_DEVICE_MISS_GRACE_MS });
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
  });

  it('keeps requesting a car first seen without a readable plug state, and tracks it once one reads', () => {
    h.producer.observe(([carDevice({ socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    // Requested by the next targeted refresh, though nothing is observed yet.
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    // That refresh reads its plug state at last, and the car links like any other.
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: false, nowMs: 300_000 });
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.tick(301_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 304_000);

    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('forgives an intermittent targeted miss', () => {
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 1_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 2_000 });
    // A successful read resets the count, so the car survives.
    h.producer.observe(([carDevice({ state: 'plugged_out', socPct: 40 })]), { fullRefresh: false, nowMs: 3_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 4_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 5_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
  });

  it('keeps an unavailable car in targeted refreshes until it recovers', () => {
    h.producer.observe(([
      carDevice({ state: 'plugged_in_charging', socPct: 40, available: false }),
    ]), { fullRefresh: true, nowMs: 0 });

    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([
      carDevice({ state: 'plugged_in_charging', socPct: 41, available: true }),
    ]), { fullRefresh: false, nowMs: 1_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);
  });

  it('drops an unavailable car after repeated targeted misses', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    h.producer.observe(([
      carDevice({ state: 'plugged_in_charging', socPct: 40, available: false }),
    ]), { fullRefresh: false, nowMs: SETTLE_MS + 200_000 });
    expect(h.snapshot.sessions?.['charger-1']).toMatchObject({ carId: 'car-1' });

    h.producer.observe(([]), { fullRefresh: false, nowMs: SETTLE_MS + 201_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: SETTLE_MS + 202_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([]), { fullRefresh: false, nowMs: SETTLE_MS + 203_000 });
    // Three misses seconds apart are a burst, not a removal.
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([]), { fullRefresh: false, nowMs: SETTLE_MS + 201_000 + TARGETED_DEVICE_MISS_GRACE_MS });
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
    expect(h.snapshot.sessions?.['charger-1']).toBeUndefined();
  });

  it('requests a car back from unavailable with no readable plug state once, and counts one miss per read', () => {
    h.producer.observe(([
      carDevice({ state: 'plugged_out', socPct: 40, available: false }),
    ]), { fullRefresh: true, nowMs: 0 });
    // Available again, but its plug state does not read yet.
    h.producer.observe(([carDevice({ socPct: 41 })]), { fullRefresh: false, nowMs: 1_000 });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    // Two reads that miss it, five minutes apart, are two misses: still within grace.
    h.producer.observe(([]), { fullRefresh: false, nowMs: 2_000 });
    h.producer.observe(([]), { fullRefresh: false, nowMs: 2_000 + TARGETED_DEVICE_MISS_GRACE_MS });
    expect(h.producer.getObservedCarDeviceIds()).toEqual(['car-1']);

    h.producer.observe(([]), { fullRefresh: false, nowMs: 3_000 + TARGETED_DEVICE_MISS_GRACE_MS });
    expect(h.producer.getObservedCarDeviceIds()).toEqual([]);
  });

  it('keeps watching the charger while a car back from unavailable has no readable plug state', () => {
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 55);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, available: false }), SETTLE_MS + 200_000);
    h.car(carDevice({ socPct: 55 }), SETTLE_MS + 205_000);

    // The charger is unplugged and replugged while the car still reads no plug state.
    h.setCharger({ evChargingState: 'plugged_out', measuredPowerW: 0, controlOn: false });
    h.cap('charger-1', 'evcharger_charging_state', 'plugged_out', SETTLE_MS + 210_000);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.cap('charger-1', 'evcharger_charging_state', 'plugged_in_charging', SETTLE_MS + 220_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 56 }), SETTLE_MS + 230_000);

    expect(h.snapshot.sessions?.['charger-1']).toBeUndefined();
    expect(h.of('ev_car_link_resumed')).toHaveLength(0);
  });

  it('leaves a charger connect for the refresh that first reads its car', () => {
    // A car that has never read is not correlated, so the charger's realtime
    // connect is not spent before the refresh that reads the car connected can
    // pair it, from match history since the car brings no edge of its own.
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    h.producer.observe(([carDevice({ socPct: 40 })]), { fullRefresh: true, nowMs: 0 });
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000, controlOn: true });
    h.cap('charger-1', 'evcharger_charging_state', 'plugged_in_charging', 10_000);

    h.producer.observe(([
      carDevice({ state: 'plugged_in_charging', socPct: 40 }),
    ]), { fullRefresh: false, nowMs: 60_000 });
    h.tick(60_000 + SETTLE_MS);

    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({
      carId: 'car-1', chargerId: 'charger-1', source: 'affinity_prior',
    })]);
  });
});

describe('round-eight currency gates', () => {
  it('does not self-stop on a power reading taken before the session', () => {
    // A retained idle value from a previous session is not evidence about this
    // one; treating it as live proof of "delivering nothing" fabricates a stop.
    seedDisconnected(h, 0);
    plugIn(h, 10_000, 60);
    const linkedAt = 10_000 + SETTLE_MS;
    h.setCharger({ measuredPowerW: 0, measuredPowerObservedAtMs: 5_000 });
    h.car(carDevice({ state: 'plugged_in', socPct: 60 }), linkedAt + 10_000);
    h.tick(linkedAt + 10_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toHaveLength(0);

    // A reading from within the session does count: the dwell starts on the
    // first resolved pass and reports once it has been held long enough.
    h.setCharger({ measuredPowerW: 0, measuredPowerObservedAtMs: linkedAt + 20_000 });
    h.tick(linkedAt + 20_000);
    h.tick(linkedAt + 20_000 + EV_CAR_LINK_SELF_STOP_MIN_MS);
    expect(h.of('ev_car_self_stopped')).toHaveLength(1);
  });

  it('omits a stale charger percentage from the shadow delta', () => {
    // Comparing the car against a percentage the observation layer already
    // marked stale corrupts the accuracy signal the shadow exists to report.
    seedDisconnected(h, 0);
    h.setCharger({ reportedSocPct: undefined });
    plugIn(h, 10_000);
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 74 }), 10_000 + SETTLE_MS + 5_000);

    const shadow = h.of('ev_car_link_soc_shadow');
    expect(shadow.length).toBeGreaterThan(0);
    expect(shadow[shadow.length - 1]).toMatchObject({ carSocPct: 74 });
    expect((shadow[shadow.length - 1] as { reportedSocPct?: number }).reportedSocPct).toBeUndefined();
    expect((shadow[shadow.length - 1] as { deltaPct?: number }).deltaPct).toBeUndefined();
  });
});

describe('idle interval provenance', () => {
  it('does not call an away session from a retained pre-session idle reading', () => {
    // The charger reconnects carrying an idle reading observed BEFORE this
    // session. A charge rise now is the car charging at home, not elsewhere.
    seedDisconnected(h, 0);
    h.setCharger({
      evChargingState: 'plugged_in_charging',
      measuredPowerW: 0,
      measuredPowerObservedAtMs: 1_000,
      controlOn: true,
    });
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 40 }), 10_000);
    h.tick(10_000 + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);

    h.car(carDevice({ state: 'plugged_in_charging', socPct: 44 }), 10_000 + SETTLE_MS + 5_000);
    expect(h.of('ev_car_session_elsewhere')).toHaveLength(0);
  });
});

describe('explicit car confirmation', () => {
  const confirm = () => {
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.producer.confirmAssociation('charger-1', 'car-1', 3_000);
  };

  it('uses accepted battery telemetry despite cached unplugged state and creates no vote', () => {
    confirm();
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({
      carId: 'car-1', confirmed: true, chargingState: 'plugged_out', socPct: 40,
    });
    expect(h.adopted.at(-1)?.socPct).toBe(40);
    expect(h.snapshot.pairs).toEqual({});
    h.tick(4_000);
    h.producer.confirmAssociation('charger-1', 'car-1', 5_000);
    expect(h.of('ev_car_link_confirmed')).toHaveLength(1);
  });

  it('clears explicit identification and its battery without changing the selected car', () => {
    confirm();
    expect(h.producer.getCarConfirmation('charger-1')).toEqual({ carId: 'car-1', carName: 'Polestar', available: true });
    h.producer.clearCarConfirmation('charger-1', 4_000);
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.ended).toContain('charger-1');
    h.tick(5_000);
    expect(h.snapshot.sessions).toEqual({});
  });

  it('can clear confirmation during an outage without restoring it when the car recovers', () => {
    confirm();
    h.car(carDevice({ state: 'plugged_out', socPct: 40, available: false }), 4_000);
    expect(h.producer.getCarConfirmation('charger-1')).toEqual({
      carId: 'car-1', carName: 'Polestar', available: false,
    });
    h.producer.clearCarConfirmation('charger-1', 4_000);
    h.car(carDevice({ state: 'plugged_out', socPct: 42, available: true }), 5_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
  });

  it('can identify a car before its first battery reading and adopt a later reading', () => {
    const car = carDevice({ state: 'plugged_out' });
    h.car({ ...car, capabilities: ['ev_charging_state'] }, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.producer.confirmAssociation('charger-1', 'car-1', 3_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ confirmed: true });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).not.toHaveProperty('socPct');
    expect(h.adopted).toHaveLength(0);
    h.cap('car-1', 'measure_battery', 40, 4_000);
    expect(h.adopted.at(-1)?.socPct).toBe(40);
  });

  it('keeps explicit identification when a different car later matches automatically', () => {
    confirm();
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 70 }), 4_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in_charging', 5_000);
    h.tick(5_000 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.carId).toBe('car-1');
    h.producer.confirmAssociation('charger-1', 'car-2', 6_000 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-2', confirmed: true });
    expect(h.adopted.at(-1)?.socPct).toBe(70);
  });

  it('keeps a car app\'s unplug report while the charger stays plugged in', () => {
    confirm();
    h.car(carDevice({ state: 'plugged_out', socPct: 41 }), 4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.confirmed).toBe(true);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 5_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_out', 6_000);
    h.cap('car-1', 'measure_battery', 43, 7_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({
      carId: 'car-1', confirmed: true, chargingState: 'plugged_out', socPct: 43,
    });
    expect(h.adopted.at(-1)?.socPct).toBe(43);
    expect(h.of('ev_car_link_confirmation_ended')).toHaveLength(0);

    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(8_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.of('ev_car_link_confirmation_ended')).toHaveLength(1);
    expect(h.snapshot.sessions).toEqual({});
  });

  it('still ends an automatic link on the car app\'s unplug report', () => {
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 2_500);
    h.tick(2_500 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    h.cap('car-1', 'ev_charging_state', 'plugged_out', 3_000 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('suspends on unavailability and resumes a confirmed unplugged car', () => {
    confirm();
    h.car(carDevice({ state: 'plugged_out', socPct: 40, available: false }), 4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.snapshot.sessions['charger-1']?.confirmed).toBe(true);
    h.car(carDevice({ state: 'plugged_out', socPct: 42, available: true }), 5_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ confirmed: true, socPct: 42 });
  });

  it('respects persisted confirmation before opening a provisional link on another charger', () => {
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    seedDisconnected(h, 1_000);
    h.chargers.push(charger({ id: 'charger-2', evChargingState: 'plugged_out' }));
    h.tick(2_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' }, 'charger-2');
    h.tick(3_000);
    h.snapshot.sessions['charger-1'] = { carId: 'car-1', sinceMs: 2_000, confirmed: true };
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 4_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', confirmed: true });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toBeUndefined();
  });

  it('resumes confirmation across restart without requiring a car plug report', () => {
    confirm();
    const restarted = new Harness();
    restarted.snapshot = h.snapshot;
    restarted.setCharger({ evChargingState: 'plugged_in_paused' });
    restarted.car(carDevice({ state: 'plugged_out', socPct: 40 }), 4_000);
    expect(restarted.producer.getAssociatedCarForCharger('charger-1')?.confirmed).toBe(true);
    expect(restarted.producer.getChargerLinkState('charger-1')).toMatchObject({
      state: 'confirmed', sinceMs: 4_000, sessionSinceMs: h.snapshot.sessions['charger-1'].sinceMs,
      confirmationOrigin: 'unknown',
    });
  });

  it('promotes an immediate automatic link to confirmation before rival evidence arrives', () => {
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 3_000);
    expect(h.of('ev_car_link_provisional')).toHaveLength(1);
    h.producer.confirmAssociation('charger-1', 'car-1', 4_000);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 70 }), 5_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in_charging', 6_000);
    h.tick(6_000 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', confirmed: true });
    expect(h.of('ev_car_link_provisional_withdrawn')).toHaveLength(0);
  });

  it('rejects confirmation on another charger while the car has a provisional link', () => {
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 3_000);
    expect(h.of('ev_car_link_provisional')).toHaveLength(1);
    expect(h.snapshot.sessions).toEqual({});
    h.chargers.push(charger({ id: 'charger-2', evChargingState: 'plugged_in_paused' }));
    expect(() => h.producer.confirmAssociation('charger-2', 'car-1', 4_000)).toThrow('another charger');
    expect(h.producer.getAssociatedCarForCharger('charger-1')?.carId).toBe('car-1');
  });

  it('rejects a car already linked elsewhere and ends on deselection', () => {
    confirm();
    h.chargers.push(charger({ id: 'charger-2', evChargingState: 'plugged_in_paused' }));
    expect(() => h.producer.confirmAssociation('charger-2', 'car-1', 4_000)).toThrow('another charger');
    h.producer.retainConfirmedAssociations(() => false);
    expect(h.snapshot.sessions).toEqual({});
    expect(h.ended).toContain('charger-1');
  });

  it('ends on charger unplug and does not reuse confirmation after replug', () => {
    confirm();
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(4_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(5_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });
});


describe('car association waiting episodes and inventory', () => {
  const setupControl = () => {
    const snapshots = new TransportSnapshotStore();
    const selected = ['car-1'];
    const assumed: { carId?: string } = {};
    const settings = partialDouble<DeviceParseSettings>({
      getEvCarAssociationCarIds: () => selected, getEvCarAssumedCarId: () => assumed.carId,
    });
    const trigger = vi.fn();
    const emit = vi.fn<EvCarLinkEventEmitter>();
    const control = createEvCarAssociationControl(h.producer, settings, snapshots, () => ({ trigger }), emit);
    const connected = partialDouble<TransportDeviceSnapshot>({
      id: 'charger-1', name: 'Garage', isEvCharger: true, available: true, evChargingState: 'plugged_in_paused',
    });
    return { snapshots, selected, assumed, trigger, control, connected, emit };
  };

  it('preserves confirmation before inventory resolves, then removes a missing endpoint', () => {
    const { snapshots, control } = setupControl();
    h.snapshot.sessions['charger-1'] = { carId: 'car-1', sinceMs: 1_000, confirmed: true };
    control.tick(2_000);
    expect(h.snapshot.sessions['charger-1']?.confirmed).toBe(true);
    snapshots.replaceLatestRawDevices([], []);
    control.tick(3_000);
    expect(h.snapshot.sessions).toEqual({});
  });

  it('ends a persisted confirmation on an unplug observed before the first car read', () => {
    const { snapshots, control, connected } = setupControl();
    h.snapshot.sessions['charger-1'] = { carId: 'car-1', sinceMs: 1_000, confirmed: true };
    snapshots.replaceSnapshot([{ ...connected, evChargingState: 'plugged_out' }]);
    control.observe(2_000);
    snapshots.replaceSnapshot([connected]);
    control.observe(3_000);
    expect(h.snapshot.sessions).toEqual({});
    expect(control.isWaiting('charger-1')).toBe(true);
  });

  it('crosses thresholds once per waiting episode, resetting across unplug/replug', async () => {
    const { snapshots, control, connected, trigger } = setupControl();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    expect(control.identificationState('charger-1', 1_000)).toBe('waiting');
    expect(control.identificationState('charger-1', 1_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS)).toBe('timed_out');
    control.tick(31_000);
    control.tick(61_000);
    control.tick(91_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenLastCalledWith({ charger_name: 'Garage' }, {
      chargerId: 'charger-1', previousMinutes: 0.5, elapsedMinutes: 1,
    });
    snapshots.replaceSnapshot([{ ...connected, evChargingState: 'plugged_out' }]);
    control.observe(92_000);
    expect(control.identificationState('charger-1', 92_000)).toBe('not_waiting');
    snapshots.replaceSnapshot([connected]);
    control.observe(93_000);
    expect(control.identificationState('charger-1', 93_000)).toBe('waiting');
    control.tick(153_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('offers confirmation before the window closes while every selected car reports unplugged', () => {
    const { snapshots, control, connected } = setupControl();
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 0);
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    expect(control.identificationState('charger-1', 1_000)).toBe('selected_cars_unplugged');
    expect(control.identificationState('charger-1', 1_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS)).toBe('timed_out');
    h.car(carDevice({ state: 'plugged_in', socPct: 40 }), 2_000);
    expect(control.identificationState('charger-1', 2_000)).not.toBe('selected_cars_unplugged');
  });

  it('keeps waiting while a selected car cannot be read', () => {
    const { snapshots, control, connected, selected } = setupControl();
    selected.push('car-2');
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 0);
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    expect(control.identificationState('charger-1', 1_000)).toBe('waiting');
  });

  it('retains timeout progress through a charger outage without repeating a threshold', async () => {
    const { snapshots, control, connected, trigger } = setupControl();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    control.tick(61_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenCalledTimes(1);
    snapshots.replaceSnapshot([{ ...connected, available: false }]);
    control.tick(121_000);
    await Promise.resolve();
    expect(control.isWaiting('charger-1')).toBe(false);
    expect(trigger).toHaveBeenCalledTimes(1);
    snapshots.replaceSnapshot([connected]);
    control.tick(181_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenLastCalledWith({ charger_name: 'Garage' }, {
      chargerId: 'charger-1', previousMinutes: 1, elapsedMinutes: 3,
    });
  });

  /** The charger plugs in at `atMs`, seen by the probe and the snapshot alike. */
  const plugIn = (
    snapshots: TransportSnapshotStore, connected: TransportDeviceSnapshot, control: { observe(nowMs: number): void },
    atMs: number,
  ): void => {
    h.setCharger({ evChargingState: 'plugged_in_paused', selectedCarIds: ['car-1'] });
    h.tick(atMs);
    snapshots.replaceSnapshot([connected]);
    control.observe(atMs);
  };

  const seedUnplugged = (snapshots: TransportSnapshotStore, connected: TransportDeviceSnapshot): void => {
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 0);
    h.setCharger({ selectedCarIds: ['car-1'] });
    h.tick(500);
    snapshots.replaceSnapshot([{ ...connected, evChargingState: 'plugged_out' }]);
  };

  it('confirms the standing car at plug-in though its app still reports it unplugged', () => {
    const { snapshots, control, connected, assumed, emit } = setupControl();
    assumed.carId = 'car-1';
    seedUnplugged(snapshots, connected);
    control.observe(500);
    plugIn(snapshots, connected, control, 1_000);
    expect(h.producer.getCarConfirmation('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', socPct: 40 });
    const names = emit.mock.calls.map(([event]) => event.event);
    expect(names).toContain('ev_car_link_assumed');
    expect(names).not.toContain('ev_car_link_waiting_started');
    expect(control.identificationState('charger-1', 1_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS)).toBe('not_waiting');
  });

  it('leaves a cleared plug-in to the owner and assumes the car again on the next one', () => {
    const { snapshots, control, connected, assumed } = setupControl();
    assumed.carId = 'car-1';
    seedUnplugged(snapshots, connected);
    control.observe(500);
    plugIn(snapshots, connected, control, 1_000);
    control.clear('charger-1', 2_000);
    control.tick(32_000);
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    expect(control.isWaiting('charger-1')).toBe(true);
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(40_000);
    snapshots.replaceSnapshot([{ ...connected, evChargingState: 'plugged_out' }]);
    control.observe(40_000);
    plugIn(snapshots, connected, control, 50_000);
    expect(h.producer.getCarConfirmation('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('does not assume the standing car for a charger found plugged in at start', () => {
    const { snapshots, control, connected, assumed } = setupControl();
    assumed.carId = 'car-1';
    h.setCharger({ evChargingState: 'plugged_in_paused', selectedCarIds: ['car-1'] });
    h.car(carDevice({ state: 'plugged_out', socPct: 40 }), 1_000);
    h.tick(1_000);
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    expect(control.isWaiting('charger-1')).toBe(true);
  });

  it('waits for a standing car whose app is unavailable, then confirms it on that plug-in', () => {
    const { snapshots, control, connected, assumed } = setupControl();
    assumed.carId = 'car-1';
    seedUnplugged(snapshots, connected);
    control.observe(500);
    h.car(carDevice({ state: 'plugged_out', socPct: 40, available: false }), 700);
    plugIn(snapshots, connected, control, 1_000);
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    h.car(carDevice({ state: 'plugged_out', socPct: 40, available: true }), 2_000);
    control.observe(2_000);
    expect(h.producer.getCarConfirmation('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('waits while another charger still holds the standing car, then confirms it on that plug-in', () => {
    const { snapshots, control, connected, assumed, emit } = setupControl();
    assumed.carId = 'car-1';
    seedUnplugged(snapshots, connected);
    control.observe(500);
    h.snapshot.sessions['charger-2'] = { carId: 'car-1', sinceMs: 100 };
    plugIn(snapshots, connected, control, 1_000);
    control.observe(1_500);
    expect(h.producer.getCarConfirmation('charger-1')).toBeUndefined();
    expect(emit.mock.calls.map(([event]) => event.event)).not.toContain('ev_car_link_confirmation_rejected');
    delete h.snapshot.sessions['charger-2'];
    control.observe(2_000);
    expect(h.producer.getCarConfirmation('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('ends a waiting episode on deselection even while the charger is unavailable', async () => {
    const { snapshots, control, connected, trigger, selected } = setupControl();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    snapshots.replaceSnapshot([{ ...connected, available: false }]);
    selected.length = 0;
    control.observe(31_000);
    selected.push('car-1');
    snapshots.replaceSnapshot([connected]);
    control.tick(61_000);
    await Promise.resolve();
    expect(trigger).not.toHaveBeenCalled();
    control.tick(121_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenLastCalledWith({ charger_name: 'Garage' }, {
      chargerId: 'charger-1', previousMinutes: 0, elapsedMinutes: 1,
    });
  });

  it('ends the timeout wait as soon as automatic matching opens a provisional link', async () => {
    const { snapshots, control, connected, trigger } = setupControl();
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    snapshots.replaceSnapshot([connected]);
    control.observe(2_000);
    expect(control.isWaiting('charger-1')).toBe(true);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 3_000);
    expect(h.of('ev_car_link_provisional')).toHaveLength(1);
    control.observe(3_000);
    control.tick(63_000);
    await Promise.resolve();
    expect(control.isWaiting('charger-1')).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not restart identification notifications while a confirmed car app is unavailable', async () => {
    const { snapshots, control, connected, trigger } = setupControl();
    snapshots.replaceSnapshot([connected]);
    seedDisconnected(h, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_paused' });
    h.tick(2_000);
    h.producer.confirmAssociation('charger-1', 'car-1', 3_000);
    control.observe(3_000);
    h.car(carDevice({ state: 'plugged_out', socPct: 40, available: false }), 4_000);
    expect(control.isWaiting('charger-1')).toBe(false);
    control.tick(4_000);
    control.tick(64_000);
    await Promise.resolve();
    expect(trigger).not.toHaveBeenCalled();
    h.producer.clearCarConfirmation('charger-1', 65_000);
    control.observe(65_000);
    expect(control.isWaiting('charger-1')).toBe(true);
    control.tick(125_000);
    await Promise.resolve();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('rejects unselected cars before altering the current connection', () => {
    const { snapshots, control, connected } = setupControl();
    snapshots.replaceSnapshot([connected]);
    expect(() => control.confirm('charger-1', 'guest', 1_000)).toThrow('Select this car');
    expect(h.snapshot.sessions).toEqual({});
  });
});

describe('what a charger waited for, and what arrived late', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const plugIn = 10 * HOUR_MS;
  const seedSelected = (atMs: number, carState = 'plugged_out') => {
    h.setCharger({ selectedCarIds: ['car-1'] });
    h.car(carDevice({ state: carState, socPct: 55, observedAtMs: atMs }), atMs);
    h.tick(atMs);
  };
  const pluggedOutCar = (atMs: number) => ({
    availability: 'observed', carId: 'car-1', carName: 'Polestar', state: 'plugged_out',
    stateReportedAtMs: atMs, pastMatches: 0,
  });

  it('says what the charger waited for when its window closes with no car, once', () => {
    seedSelected(plugIn - 25 * 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    expect(h.of('ev_car_link_plug_edge')).toEqual([{
      component: 'devices', event: 'ev_car_link_plug_edge', role: 'charger', deviceId: 'charger-1',
      deviceName: 'Elbillader', kind: 'connect', state: 'plugged_in',
    }]);
    h.tick(plugIn + SETTLE_MS);
    h.tick(plugIn + SETTLE_MS + 60_000);
    expect(h.of('ev_car_link_unmatched')).toEqual([{
      component: 'devices', event: 'ev_car_link_unmatched', chargerId: 'charger-1', chargerName: 'Elbillader',
      connection: { atMs: plugIn, seen: 'plug_in' }, windowMs: EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
      reason: 'no_connected_car', cars: [pluggedOutCar(plugIn - 25 * 60_000)],
    }]);
  });

  it('records a selected car reporting its plug-in hours later, without linking it', () => {
    seedSelected(plugIn - 25 * 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    h.tick(plugIn + 2 * HOUR_MS);
    const lateAt = plugIn + 12 * HOUR_MS + 35 * 60_000;
    h.cap('car-1', 'ev_charging_state', 'plugged_in', lateAt);
    expect(h.of('ev_car_link_plug_edge').at(-1)).toEqual({
      component: 'devices', event: 'ev_car_link_plug_edge', role: 'car', deviceId: 'car-1', deviceName: 'Polestar',
      kind: 'connect', state: 'plugged_in', reportedAtMs: lateAt,
    });
    expect(h.of('ev_car_link_late_car_report')).toEqual([{
      component: 'devices', event: 'ev_car_link_late_car_report', chargerId: 'charger-1', chargerName: 'Elbillader',
      carId: 'car-1', carName: 'Polestar', connection: { atMs: plugIn, seen: 'plug_in' }, lateByMs: lateAt - plugIn,
    }]);
    h.tick(lateAt + SETTLE_MS);
    expect(h.of('ev_car_link_provisional')).toEqual([]);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('never lets past matches link a selected car that reports its plug-in after the window', () => {
    h.snapshot = {
      version: h.snapshot.version,
      pairs: { 'car-1|charger-1': { votes: EV_CAR_LINK_MIN_PRIOR_VOTES + 5, lastVotedAtMs: 1 } },
      cars: {},
      sessions: {},
    };
    seedSelected(plugIn - 25 * 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    // Inside the hour the charger's plug-in is kept, so a past-match retry still runs.
    const lateAt = plugIn + EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 60_000;
    h.cap('car-1', 'ev_charging_state', 'plugged_in', lateAt);
    expect(h.of('ev_car_link_late_car_report')).toHaveLength(1);
    h.tick(lateAt + SETTLE_MS);
    h.tick(lateAt + SETTLE_MS + 10 * 60_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it.each([20 * 60_000 + 1, 40 * 60_000, 60 * 60_000])(
    'does not use past matches for a car reporting %i ms after the charger', (delayMs) => {
      h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
      h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
      seedSelected(plugIn - HOUR_MS);
      h.setCharger({ evChargingState: 'plugged_in' });
      h.tick(plugIn);
      h.tick(plugIn + EV_CAR_LINK_COINCIDENCE_WINDOW_MS);
      h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn + delayMs);
      h.tick(plugIn + delayMs + SETTLE_MS);
      expect(h.of('ev_car_link_resolved')).toEqual([]);
      expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    },
  );

  it('rejects a late first connected read even if the timeout pass was delayed and its source time is old', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-1', 2);
    seedSelected(plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.car(carDevice({ id: 'car-2', state: 'plugged_in', socPct: 55, observedAtMs: plugIn }), plugIn + 40 * 60_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({ reason: 'car_reported_too_late' })]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('keeps a car that reports late as a rival, so past matches link no car', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-1', 3);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-3', 'charger-1', 4);
    seedSelected(plugIn - HOUR_MS, 'plugged_in');
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_out', socPct: 30, observedAtMs: plugIn - HOUR_MS }),
      plugIn - HOUR_MS);
    h.car(carDevice({ id: 'car-3', name: 'Zoe', state: 'plugged_in', socPct: 60, observedAtMs: plugIn - HOUR_MS }),
      plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({ reason: 'rival_with_past_matches' })]);
    // A third car with a past match reports its plug-in late, then the rival leaves.
    const lateAt = plugIn + SETTLE_MS + 60_000;
    h.cap('car-2', 'ev_charging_state', 'plugged_in', lateAt);
    h.cap('car-3', 'ev_charging_state', 'plugged_out', lateAt + 60_000);
    h.tick(lateAt + 120_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('holds a car back from an outage to the same deadline as one that reports late', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    seedSelected(plugIn - HOUR_MS, 'plugged_in');
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_out', socPct: 30, observedAtMs: plugIn - HOUR_MS }),
      plugIn - HOUR_MS);
    h.car(carDevice({ state: 'plugged_in', socPct: 55, available: false, observedAtMs: plugIn - 60_000 }),
      plugIn - 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    // Back after the window, already connected: no plug edge, and no earlier connection to count.
    const backAt = plugIn + SETTLE_MS + 60_000;
    h.car(carDevice({ state: 'plugged_in', socPct: 56, observedAtMs: backAt }), backAt);
    h.tick(backAt + 60_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_unmatched').at(-1)).toMatchObject({ reason: 'no_connected_car' });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
  });

  it('retries a charger found plugged in at start while its car recovers inside the window', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    h.chargers = [charger({ evChargingState: 'plugged_in', selectedCarIds: ['car-1', 'car-2'] })];
    h.car(carDevice({ state: 'plugged_in', socPct: 55, available: false, observedAtMs: plugIn }), plugIn);
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_out', socPct: 30, observedAtMs: plugIn }), plugIn);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
    const backAt = plugIn + 5 * 60_000;
    h.car(carDevice({ state: 'plugged_in', socPct: 56, observedAtMs: backAt }), backAt);
    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({
      carId: 'car-1', chargerId: 'charger-1', source: 'affinity_prior',
    })]);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
  });

  it('decides a plug-in seen while the only car was in an outage once the car is back', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    seedSelected(plugIn - HOUR_MS);
    h.car(carDevice({ state: 'plugged_out', socPct: 55, available: false, observedAtMs: plugIn - HOUR_MS }),
      plugIn - 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    // Back inside the window, already connected: no plug edge, but past matches may decide.
    const backAt = plugIn + 5 * 60_000;
    h.car(carDevice({ state: 'plugged_in', socPct: 56, observedAtMs: backAt }), backAt);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({
      carId: 'car-1', chargerId: 'charger-1', source: 'affinity_prior',
    })]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1', socPct: 56 });
  });

  it('says why a plug-in seen while the only car was in an outage got no car', () => {
    seedSelected(plugIn - HOUR_MS);
    h.car(carDevice({ state: 'plugged_out', socPct: 55, available: false, observedAtMs: plugIn - HOUR_MS }),
      plugIn - 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    const backAt = plugIn + 5 * 60_000;
    h.car(carDevice({ state: 'plugged_in', socPct: 56, observedAtMs: backAt }), backAt);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({ reason: 'not_enough_past_matches' })]);
  });

  const linkCarAtOtherCharger = () => {
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Easee E-Up' })];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn - HOUR_MS }), plugIn - HOUR_MS);
    h.tick(plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn - HOUR_MS + 1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn - HOUR_MS + 2_000);
    h.tick(plugIn - HOUR_MS + 2_000 + SETTLE_MS);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
  };

  it('says every plugged-in car is at another charger when the only car is linked there', () => {
    linkCarAtOtherCharger();
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: 'charger-2', reason: 'car_linked_elsewhere',
    })]);
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toBeUndefined();
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('does not let a car linked at another charger stand as a rival to past matches', () => {
    linkCarAtOtherCharger();
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-2', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-2', 2);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-2', 3);
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_in', socPct: 30, observedAtMs: plugIn - 60_000 }),
      plugIn - 60_000);
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toContainEqual(expect.objectContaining({
      carId: 'car-2', chargerId: 'charger-2', source: 'affinity_prior',
    }));
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('does not call a car confirmed here charged elsewhere when its own plug-in report comes late', () => {
    seedSelected(plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.producer.confirmAssociation('charger-1', 'car-1', plugIn + 60_000);
    const lateAt = plugIn + SETTLE_MS + 60_000;
    h.cap('car-1', 'ev_charging_state', 'plugged_in', lateAt);
    h.tick(lateAt + EV_CAR_LINK_AWAY_VERDICT_MS + 60_000);
    // Unplugging after the verdict age does not turn the edge into an away session either.
    h.setCharger({ evChargingState: 'plugged_out' });
    h.tick(lateAt + EV_CAR_LINK_AWAY_VERDICT_MS + 120_000);
    expect(h.of('ev_car_session_elsewhere')).toEqual([]);
  });

  it('never lets a startup retry take a car from a newer link at another charger', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    // Restart with charger-1 already plugged in for a car PELS cannot see.
    h.chargers = [
      charger({ evChargingState: 'plugged_in' }),
      charger({ id: 'charger-2', name: 'Carport' }),
    ];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn }), plugIn);
    // Five minutes later the car with charger-1's history plugs in at charger-2.
    const atMs = plugIn + 5 * 60_000;
    h.setCharger({ evChargingState: 'plugged_in_charging' }, 'charger-2');
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 56, observedAtMs: atMs }), atMs);
    h.tick(atMs + 60_000);
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.of('ev_car_link_resolved')).not.toContainEqual(expect.objectContaining({ chargerId: 'charger-1' }));
  });

  it('never lets past matches take a car from a session another charger resumed after a restart', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    h.snapshot = { ...h.snapshot, sessions: { 'charger-2': { carId: 'car-1', sinceMs: plugIn - HOUR_MS } } };
    h.chargers = [
      charger({ evChargingState: 'plugged_in' }),
      charger({ id: 'charger-2', name: 'Carport', evChargingState: 'plugged_in_charging' }),
    ];
    h.car(carDevice({ state: 'plugged_in_charging', socPct: 55, observedAtMs: plugIn }), plugIn);
    h.tick(plugIn + 60_000);
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(h.snapshot.sessions?.['charger-2']).toMatchObject({ carId: 'car-1' });
  });

  it('keeps retrying a charger found plugged in at start through a pass that misses it', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', 2);
    const pluggedIn = charger({ evChargingState: 'plugged_in' });
    h.chargers = [pluggedIn];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn }), plugIn);
    h.chargers = [];
    h.tick(plugIn + 60_000);
    h.chargers = [pluggedIn];
    h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn + 2 * 60_000);
    expect(h.of('ev_car_link_resolved')).toEqual([expect.objectContaining({ carId: 'car-1', chargerId: 'charger-1' })]);
  });

  it('waits for the car of a saved session before past matches give a charger found plugged in at start another', () => {
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-1', 1);
    h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-2', 'charger-1', 2);
    h.snapshot = { ...h.snapshot, sessions: { 'charger-1': { carId: 'car-1', sinceMs: plugIn - HOUR_MS } } };
    h.chargers = [charger({ evChargingState: 'plugged_in' })];
    h.car(carDevice({ state: 'plugged_in', socPct: 55, available: false, observedAtMs: plugIn }), plugIn);
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_in', socPct: 30, observedAtMs: plugIn }), plugIn);
    h.tick(plugIn + 60_000);
    expect(h.of('ev_car_link_resolved')).toEqual([]);
    expect(h.snapshot.sessions?.['charger-1']).toMatchObject({ carId: 'car-1' });
  });

  it('reports a late plug-in to a charger that selects no car, and none to one that selects another', () => {
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Carport', selectedCarIds: ['car-2'] })];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn - 25 * 60_000 }), plugIn - 25 * 60_000);
    h.tick(plugIn - 25 * 60_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(plugIn);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn + HOUR_MS);
    expect(h.of('ev_car_link_late_car_report').map((event) => 'chargerId' in event && event.chargerId))
      .toEqual(['charger-1']);
  });

  it('says past matches decided nothing when the car was already plugged in, too long before', () => {
    seedSelected(plugIn - 2 * HOUR_MS);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      reason: 'not_enough_past_matches',
      cars: [expect.objectContaining({ carId: 'car-1', state: 'plugged_in', pastMatches: 0 })],
    })]);
  });

  it('lists a plugged-in car the decision weighed even when the charger did not select it', () => {
    h.chargers = [charger({ selectedCarIds: ['car-1'] })];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn - 2 * HOUR_MS }), plugIn - 2 * HOUR_MS);
    h.car(carDevice({
      id: 'car-2', name: 'Guest', state: 'plugged_in', socPct: 30, observedAtMs: plugIn - 2 * HOUR_MS,
    }), plugIn - 2 * HOUR_MS);
    h.tick(plugIn - 2 * HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    const [unmatched] = h.of('ev_car_link_unmatched');
    expect(unmatched && 'cars' in unmatched ? unmatched.cars.map((car) => car.carId) : []).toEqual(['car-1', 'car-2']);
  });

  it('says no timeout for a plug-in its past matches linked, even after that car leaves', () => {
    for (let vote = 0; vote < EV_CAR_LINK_MIN_PRIOR_VOTES; vote += 1) {
      h.snapshot = recordEvCarLinkVote(h.snapshot, 'car-1', 'charger-1', plugIn - 3 * HOUR_MS + vote);
    }
    seedSelected(plugIn - 2 * HOUR_MS);
    h.cap('car-1', 'ev_charging_state', 'plugged_in', plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(plugIn);
    h.tick(plugIn + SETTLE_MS);
    expect(h.of('ev_car_link_resolved')).toHaveLength(1);
    h.cap('car-1', 'ev_charging_state', 'plugged_out', plugIn + SETTLE_MS + 60_000);
    h.tick(plugIn + SETTLE_MS + 2 * 60_000);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
  });

  it('says a plug-in got no car when its only fitting car belongs to a charger that selected it', () => {
    h.chargers = [
      charger({ selectedCarIds: ['car-1'] }),
      charger({ id: 'charger-2', name: 'Carport', selectedCarIds: ['car-2'] }),
    ];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn - HOUR_MS }), plugIn - HOUR_MS);
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_out', socPct: 30, observedAtMs: plugIn - HOUR_MS }),
      plugIn - HOUR_MS);
    h.tick(plugIn - HOUR_MS);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(plugIn);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', plugIn + 60_000);
    h.tick(plugIn + 2 * SETTLE_MS);
    h.tick(plugIn + 2 * SETTLE_MS + 60_000);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: 'charger-1', reason: 'explained_at_another_charger',
      timing: expect.objectContaining({
        windowMs: EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
        timingPairs: expect.arrayContaining([
          { carId: 'car-2', chargerId: 'charger-2', kind: 'connect', atMs: plugIn, deltaMs: 60_000 },
        ]),
      }),
    })]);
  });

  it('says what it could not tell when it finds the charger already plugged in at start, once its window closes', () => {
    h.chargers = [charger({ evChargingState: 'plugged_in', selectedCarIds: ['car-1'] })];
    h.car(carDevice({ state: 'plugged_out', socPct: 55, observedAtMs: plugIn }), plugIn);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
    h.tick(plugIn + EV_CAR_LINK_COINCIDENCE_WINDOW_MS);
    h.tick(plugIn + EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 60_000);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: 'charger-1', connection: { atMs: plugIn, seen: 'already_plugged_in_at_start' },
      reason: 'no_connected_car',
    })]);
  });
});

describe('waiting to identify the connected car, as the journal records it', () => {
  const setup = () => {
    const snapshots = new TransportSnapshotStore();
    const selected = ['car-1'];
    const settings = partialDouble<DeviceParseSettings>({
      getEvCarAssociationCarIds: () => selected, getEvCarAssumedCarId: () => undefined,
    });
    const emit = vi.fn<EvCarLinkEventEmitter>();
    const control = createEvCarAssociationControl(h.producer, settings, snapshots, () => undefined, emit);
    const connected = partialDouble<TransportDeviceSnapshot>({
      id: 'charger-1', name: 'Garage', isEvCharger: true, available: true, evChargingState: 'plugged_in',
    });
    const events = (name: EvCarLinkEvent['event']) => emit.mock.calls.map(([event]) => event)
      .filter((event) => event.event === name);
    return { snapshots, selected, control, connected, events };
  };

  it('records when a charger starts waiting, for which cars, and why it stops', () => {
    const { snapshots, control, connected, events } = setup();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    control.observe(2_000);
    expect(events('ev_car_link_waiting_started')).toEqual([{
      component: 'devices', event: 'ev_car_link_waiting_started', chargerId: 'charger-1', chargerName: 'Garage',
      cars: [{ availability: 'unknown', carId: 'car-1', pastMatches: 0 }],
    }]);
    snapshots.replaceSnapshot([{ ...connected, evChargingState: 'plugged_out' }]);
    control.observe(61_000);
    expect(events('ev_car_link_waiting_ended')).toEqual([{
      component: 'devices', event: 'ev_car_link_waiting_ended', chargerId: 'charger-1', chargerName: 'Garage',
      waitedMs: 60_000, reason: 'unplugged',
    }]);
  });

  it.each([
    ['selection_cleared', (_s: TransportSnapshotStore, selected: string[]) => { selected.splice(0); }],
    ['charger_removed', (snapshots: TransportSnapshotStore) => { snapshots.replaceSnapshot([]); }],
  ] as const)('says the wait ended with %s', (reason, change) => {
    const { snapshots, control, connected, selected, events } = setup();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    change(snapshots, selected);
    control.observe(5_000);
    expect(events('ev_car_link_waiting_ended')).toEqual([expect.objectContaining({ reason, waitedMs: 4_000 })]);
  });

  it('reports the car link for a charger and for a car it selected', () => {
    const { snapshots, control, connected } = setup();
    snapshots.replaceSnapshot([connected]);
    control.observe(1_000);
    const reads = { associatedCar: () => undefined, confirmedCar: () => undefined };
    expect(control.diagnostics('charger-1', reads, 1_000)).toEqual({
      role: 'charger', selection: 'selected', waitingSinceMs: 1_000,
      linkState: { state: 'none' }, identificationState: 'waiting', identificationSinceMs: 1_000,
      cars: [{ availability: 'unknown', carId: 'car-1', pastMatches: 0 }],
    });
    expect(control.diagnostics('car-1', reads, 1_000)).toEqual({ role: 'car', chargerIds: ['charger-1'] });
    expect(control.diagnostics('heater', reads, 1_000)).toBeUndefined();
  });

  it('says the car could not be identified once the window from the plug-in has closed, ambiguous or not', () => {
    const { snapshots, control, connected, selected } = setup();
    selected.splice(0, selected.length, 'car-1', 'car-2');
    snapshots.replaceSnapshot([connected]);
    h.chargers = [charger({ selectedCarIds: ['car-1', 'car-2'] })];
    seedDisconnected(h, 0);
    h.car(carDevice({ id: 'car-2', name: 'Ioniq', state: 'plugged_out', socPct: 30 }), 0);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.tick(1_000);
    control.observe(1_000);
    // Both selected cars report a plug-in inside the window: an ambiguity, never an unmatched timeout.
    h.cap('car-1', 'ev_charging_state', 'plugged_in', 30_000);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', 40_000);
    expect(control.identificationState('charger-1', 1_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS - 1)).toBe('waiting');
    h.tick(1_000 + SETTLE_MS);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toBeUndefined();
    expect(control.identificationState('charger-1', 1_000 + SETTLE_MS)).toBe('timed_out');
  });

  it('says nothing about identifying a car for a charger linked outside its selection', () => {
    const { snapshots, control, connected, selected } = setup();
    selected.splice(0, selected.length, 'car-2');
    snapshots.replaceSnapshot([connected]);
    seedDisconnected(h, 0);
    plugIn(h, 10_000);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(control.isWaiting('charger-1')).toBe(true);
    expect(control.identificationState('charger-1', 10_000 + SETTLE_MS)).toBe('not_waiting');
    const reads = { associatedCar: () => undefined, confirmedCar: () => undefined };
    expect(control.diagnostics('charger-1', reads, 10_000 + SETTLE_MS)).toMatchObject({
      linkOutsideSelection: true, linkState: { carId: 'car-1' },
    });
  });

  it('says nothing about identifying a car once every selected car has left Homey', () => {
    const { snapshots, control, connected } = setup();
    snapshots.replaceSnapshot([connected]);
    snapshots.replaceLatestRawDevices([], [partialDouble<HomeyDeviceLike>({ id: 'charger-1' })]);
    expect(control.isWaiting('charger-1')).toBe(true);
    expect(control.identificationState('charger-1', 2 * EV_CAR_LINK_COINCIDENCE_WINDOW_MS)).toBe('not_waiting');
  });

  it('keeps repeating events out of the journal', () => {
    expect(isJournalledCarLinkEvent({
      component: 'devices', event: 'ev_car_link_waiting_trigger_failed', chargerId: 'charger-1', reason: 'boom',
    })).toBe(false);
    expect(isJournalledCarLinkEvent({
      component: 'devices', event: 'ev_car_link_confirmation_rejected', chargerId: 'charger-1', carId: 'car-1',
      reason: 'boom',
    })).toBe(true);
  });
});

describe('location evidence', () => {
  const HOUR_MS = 60 * 60_000;
  const HOME = { latitude: 59.9139, longitude: 10.7522 };
  /** About 30 m north of HOME. */
  const NEAR_HOME_LATITUDE = 59.9142;
  /** About 150 m north of HOME: just outside the home radius. */
  const ABOUT_150_M_FROM_HOME_LATITUDE = 59.91525;
  /** About 5 km north of HOME. */
  const AWAY_LATITUDE = 59.96;
  const PLUG_IN = 2 * HOUR_MS;

  const seedCars = (ids: readonly string[], atMs: number): void => {
    for (const id of ids) h.car(carDevice({ id, state: 'plugged_out', socPct: 40 }), atMs);
    h.tick(atMs);
  };
  const placeAt = (carId: string, latitude: number, atMs: number): void => {
    h.cap(carId, 'pels_car_latitude', latitude, atMs);
    h.cap(carId, 'pels_car_longitude', HOME.longitude, atMs);
  };
  /** Cars that reported plugged in long before the charger did: no plug-in timing pairs them. */
  const plugInEarlier = (ids: readonly string[]): void => {
    seedCars(ids, 0);
    for (const id of ids) h.cap(id, 'ev_charging_state', 'plugged_in', 1_000);
  };
  const chargerPlugsIn = (...chargerIds: string[]): void => {
    for (const id of chargerIds) h.setCharger({ evChargingState: 'plugged_in' }, id);
    h.tick(PLUG_IN);
    h.tick(PLUG_IN + SETTLE_MS);
  };
  const links = (): unknown[] => h.events.flatMap((event) => (
    event.event === 'ev_car_link_resolved' ? [[event.carId, event.chargerId, event.source]] : []));

  it('keeps a car its app places away in a two-car contest', () => {
    seedCars(['car-A', 'car-B'], 0);
    h.cap('car-B', 'pels_car_at_home', false, 1_000);
    h.setCharger({ evChargingState: 'plugged_in_charging', measuredPowerW: 7_000 });
    h.cap('car-A', 'ev_charging_state', 'plugged_in_charging', 5_000);
    h.cap('car-B', 'ev_charging_state', 'plugged_in_charging', 6_000);
    h.tick(6_000 + SETTLE_MS);

    expect(h.of('ev_car_link_ambiguous')).toHaveLength(1);
    expect(links()).toEqual([]);
  });

  it('links the one plugged-in car at home to a charger whose window closed without one, with no vote', () => {
    h.home = HOME;
    plugInEarlier(['car-1']);
    placeAt('car-1', NEAR_HOME_LATITUDE, 1_000);
    chargerPlugsIn('charger-1');

    expect(links()).toEqual([['car-1', 'charger-1', 'location']]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
    expect(h.snapshot.sessions['charger-1']).toMatchObject({ carId: 'car-1', sinceMs: PLUG_IN });
    expect(getEvCarLinkVotes(h.snapshot, 'car-1', 'charger-1')).toBe(0);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
  });

  it('does not link on location while another plugged-in car reports away, by flag, coordinates or companion', () => {
    h.home = HOME;
    plugInEarlier(['car-1', 'car-2', 'car-3']);
    h.cap('car-1', 'pels_car_at_home', true, 1_000);
    placeAt('car-2', AWAY_LATITUDE, 1_000);
    h.companionPresence.set('car-3', 'away');
    chargerPlugsIn('charger-1');

    expect(links()).toEqual([]);
  });

  it('does not link on location while another plugged-in car has not said where it is', () => {
    h.home = HOME;
    plugInEarlier(['car-1', 'car-2']);
    placeAt('car-1', NEAR_HOME_LATITUDE, 1_000);
    chargerPlugsIn('charger-1');

    expect(links()).toEqual([]);
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: 'charger-1', reason: 'not_enough_past_matches',
    })]);
  });

  it('does not link on coordinates without the hub location', () => {
    plugInEarlier(['car-1']);
    placeAt('car-1', NEAR_HOME_LATITUDE, 1_000);
    chargerPlugsIn('charger-1');

    expect(links()).toEqual([]);
  });

  it('does not link on location while another plugged-in charger waits for a car', () => {
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Carport' })];
    plugInEarlier(['car-1']);
    h.cap('car-1', 'pels_car_at_home', true, 1_000);
    chargerPlugsIn('charger-1', 'charger-2');

    expect(links()).toEqual([]);
    expect(h.of('ev_car_link_unmatched')).toHaveLength(2);
  });

  it('links a car that reports home only after the charger window and its edges have expired', () => {
    plugInEarlier(['car-1']);
    chargerPlugsIn('charger-1');
    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({ reason: 'not_enough_past_matches' })]);
    const late = PLUG_IN + 4 * EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    h.tick(late);
    h.cap('car-1', 'pels_car_at_home', true, late + 1_000);

    expect(links()).toEqual([['car-1', 'charger-1', 'location']]);
    expect(h.snapshot.sessions['charger-1']).toMatchObject({ carId: 'car-1', sinceMs: PLUG_IN });
    expect(h.of('ev_car_link_unmatched')).toHaveLength(1);
  });

  it('links the car at home to a plug-in whose only fitting car belongs to another charger', () => {
    h.chargers = [
      charger({ selectedCarIds: ['car-1'] }),
      charger({ id: 'charger-2', name: 'Carport', selectedCarIds: ['car-2'] }),
    ];
    plugInEarlier(['car-1']);
    h.cap('car-1', 'pels_car_at_home', true, 1_000);
    h.car(carDevice({ id: 'car-2', state: 'plugged_out', socPct: 30 }), 1_000);
    h.setCharger({ evChargingState: 'plugged_in' });
    h.setCharger({ evChargingState: 'plugged_in' }, 'charger-2');
    h.tick(PLUG_IN);
    h.cap('car-2', 'ev_charging_state', 'plugged_in', PLUG_IN + 60_000);
    h.tick(PLUG_IN + 2 * SETTLE_MS);
    h.tick(PLUG_IN + 2 * SETTLE_MS + 60_000);

    expect(h.of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: 'charger-1', reason: 'explained_at_another_charger',
    })]);
    expect(links()).toEqual(expect.arrayContaining([
      ['car-2', 'charger-2', 'coincidence'], ['car-1', 'charger-1', 'location'],
    ]));
  });

  it('keeps a provisional link when its car reports away', () => {
    seedCars(['car-1'], 0);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.tick(1_000);
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 2_000);
    expect(h.of('ev_car_link_provisional')).toHaveLength(1);
    h.cap('car-1', 'pels_car_at_home', false, 3_000);

    expect(h.of('ev_car_link_provisional_withdrawn')).toEqual([]);
    expect(h.producer.getAssociatedCarForCharger('charger-1')).toMatchObject({ carId: 'car-1' });
  });

  it('links a car that plugs in with the charger even when its app places it away', () => {
    // A car app's home need not be this Homey's: a cabin, a shared garage or a
    // hub pinned at the street. Location only ever adds a link.
    h.home = HOME;
    seedCars(['car-1'], 0);
    placeAt('car-1', ABOUT_150_M_FROM_HOME_LATITUDE, 500);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 1_000);
    h.tick(1_000 + 2 * SETTLE_MS);

    expect(links()).toEqual([['car-1', 'charger-1', 'coincidence']]);
    expect(h.of('ev_car_link_unmatched')).toEqual([]);
  });

  it('keeps every link when its car reports away, found or confirmed', () => {
    h.chargers = [charger(), charger({ id: 'charger-2', name: 'Carport' })];
    seedCars(['car-1', 'car-2'], 0);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 1_000);
    h.tick(1_000 + 2 * SETTLE_MS);
    h.setCharger({ evChargingState: 'plugged_in_charging' }, 'charger-2');
    h.cap('car-2', 'ev_charging_state', 'plugged_in_charging', 3 * HOUR_MS);
    h.producer.confirmAssociation('charger-2', 'car-2', 3 * HOUR_MS);
    expect(links()).toEqual([['car-1', 'charger-1', 'coincidence']]);

    h.cap('car-1', 'pels_car_at_home', false, 4 * HOUR_MS);
    h.cap('car-2', 'pels_car_at_home', false, 4 * HOUR_MS);

    expect(links()).toEqual([['car-1', 'charger-1', 'coincidence']]);
    expect(h.snapshot.sessions['charger-1']).toMatchObject({ carId: 'car-1' });
    expect(h.producer.getAssociatedCarForCharger('charger-2')).toMatchObject({ carId: 'car-2' });
  });

  it('holds the newest location report over an older read', () => {
    seedCars(['car-1'], 0);
    h.cap('car-1', 'pels_car_at_home', true, 3_000);
    const stale = carDevice({ state: 'plugged_out', socPct: 40 });
    h.car({ ...stale, capabilitiesObj: {
      ...stale.capabilitiesObj, pels_car_at_home: { value: false, lastUpdated: 500 },
    } }, 4_000);
    h.setCharger({ evChargingState: 'plugged_in_charging' });
    h.cap('car-1', 'ev_charging_state', 'plugged_in_charging', 5_000);
    h.tick(5_000 + 2 * SETTLE_MS);

    expect(links()).toEqual([['car-1', 'charger-1', 'coincidence']]);
  });
});
