import { TemperatureAdjustmentObserver } from './temperatureAdjustmentObserver';
/**
 * Construction seam for the device layer's read-only observation producers.
 *
 * These producers consume committed device observations, hold bounded state,
 * and surface facts without issuing device commands. Building them
 * together keeps the SDK leaf (`deviceTransport.ts`) free of their individual
 * construction details, and gives them a single place to document that
 * shared contract.
 *
 * - `battery` — home-battery SoC + signed power (`batteryStateProducer.ts`)
 * - `solar` — PV production (`solarProductionProducer.ts`)
 * - `evCarLink` — EV car-to-charger correlation probe (`evCarLinkProducer.ts`)
 * - `evNoDraw` — cars that take no power after their charger starts (`evNoDrawWatch.ts`)
 * - `evOfferResponse` — whether a car's draw follows its charger's offer (`evOfferResponseWatch.ts`)
 * - `temperature` — external target changes (`temperatureAdjustmentObserver.ts`)
 */
import { BatteryStateProducer } from './batteryStateProducer';
import { createObservationEmitGate } from './observationEmitGate';
import { SolarProductionProducer } from './solarProductionProducer';
import type { EvCarLinkEventEmitter, EvCarLinkProducer, EvCarLinkProducerDeps } from './evCarLinkProducer';
import { carLinkEventDeviceIds, isJournalledCarLinkEvent } from './evCarLinkEvents';
import { EvNoDrawWatch, isChargingLevelSet } from './evNoDrawWatch';
import { EvCarOfferLimits } from './evCarOfferLimits';
import type { ChargingCarIdentity } from './evChargingCurrentLimitPolicy';
import { EvOfferResponseWatch } from './evOfferResponseWatch';
import type { HomeyDeviceLike } from '../utils/types';
import type { DeviceJournal } from '../ports/deviceJournal';
import type { DeviceTransportOptions } from './transport/transportTypes';
import {
    buildEvCarLinkChargerViews,
    createEvCarLinkProducer,
    type ChargerViewInput,
} from './evCarLinkWiring';
import { isEvCarDeviceClass } from './evCarDeviceClass';
import type { CarLocationSource } from './evCarLinkLocation';

export type ObservationProducers = {
    temperature: TemperatureAdjustmentObserver;
    battery: BatteryStateProducer;
    solar: SolarProductionProducer;
    evCarLink: EvCarLinkProducer;
    evNoDraw: EvNoDrawWatch;
    evOfferResponse: EvOfferResponseWatch;
    evCarOfferLimits: EvCarOfferLimits;
    /** The elapsed-time decisions of both EV producers. */
    tickEv: (nowMs: number) => void;
    /** PELS told a charger to charge or to stop, whichever control carries it. */
    noteChargingCommand: (chargerId: string, command: 'start' | 'stop', nowMs: number) => void;
    /** Where car-link events go: the structured log and the device journal (`createCarLinkEventEmitter`). */
    carLinkEvents: EvCarLinkEventEmitter;
};

/** The device store as these producers read it: committed snapshots, and the devices as Homey reports them. */
type CommittedDevices = {
    getSnapshot: () => readonly ChargerViewInput[];
    getLatestRawDevices: () => readonly Pick<HomeyDeviceLike, 'id' | 'driverId' | 'class'>[];
};

/**
 * `emit` is the structured-log sink every producer emits through;
 * `snapshots` the device store, read lazily by the EV car-link
 * charger view. The transport options hold the probe's persistence and journal
 * ports. The association callbacks publish car battery observations and clear
 * them when a session ends; selection and completion evidence stay with their
 * configuration and adapter owners.
 */
/**
 * Car-link events go to the structured log and to the device journal: a problem
 * report made hours after a missed link needs them, and by then Homey's
 * attached log has rolled over.
 */
const createCarLinkEventEmitter = (
    emit: (payload: Record<string, unknown>) => void,
    journal: DeviceJournal,
): EvCarLinkEventEmitter => (event) => {
    emit({ ...event });
    if (isJournalledCarLinkEvent(event)) journal.record(carLinkEventDeviceIds(event), event);
};

export const createObservationProducers = (
    emit: (payload: Record<string, unknown>) => void,
    options: Pick<DeviceTransportOptions, 'deviceJournal' | 'evCarLinkSnapshotAccess' | 'evCarOfferLimitStore'>,
    snapshots: CommittedDevices,
    onAssociatedCarStateOfCharge: EvCarLinkProducerDeps['onAssociatedCarStateOfCharge'],
    onAssociationEnded: EvCarLinkProducerDeps['onAssociationEnded'],
    /** The car matched on each charger, and the cars the owner selected for it (`DeviceControlSettings`). */
    cars: ChargingCarIdentity & { getCarAssociationCarIds(chargerId: string): readonly string[] },
    /** The hub's position and the integration companions that place a car (`ChargingCurrentControl`). */
    carLocation: CarLocationSource,
): ObservationProducers => {
    const getSelectedCarIds = (chargerId: string) => cars.getCarAssociationCarIds(chargerId);
    // Gated: battery and solar re-report the SAME value on every fetch (~1/min),
    // so an unchanged repeat carries nothing. The gate wraps them here rather
    // than inside either producer so their "retain nothing" contract stays
    // literally true — dedup state belongs to the log sink, not an observation.
    //
    // NOT gated: the EV car-link probe. Its events are discrete OCCURRENCES
    // ("resolved", "ambiguous", "self-stopped"), not observations of a value,
    // and a repeat is its signal rather than noise — `ev_car_link_ambiguous`
    // carries a fully static payload, so gating it would swallow a genuine
    // second occurrence. It is also not a volume problem. See the caller
    // contract in `observationEmitGate.ts`.
    const observationEmit = createObservationEmitGate({ emit });
    const carLinkEvents = createCarLinkEventEmitter(emit, options.deviceJournal);
    const getSnapshots = () => {
        const cars = new Set(snapshots.getLatestRawDevices().filter(isEvCarDeviceClass).map(({ id }) => id));
        return snapshots.getSnapshot().filter(({ id }) => !cars.has(id));
    };
    const evCarLink = createEvCarLinkProducer(
        carLinkEvents,
        getSnapshots,
        options.evCarLinkSnapshotAccess,
        onAssociatedCarStateOfCharge,
        onAssociationEnded,
        getSelectedCarIds,
        carLocation,
    );
    const evNoDraw = new EvNoDrawWatch({
        emit: carLinkEvents,
        getChargers: () => getSnapshots().flatMap((snapshot) => (
            buildEvCarLinkChargerViews([snapshot], getSelectedCarIds)
                .map((view) => ({ ...view, chargingLevelSet: isChargingLevelSet(snapshot) }))
        )),
        getLinkedCar: (chargerId) => evCarLink.getFinalLinkedCar(chargerId),
        getDriverId: (deviceId) => snapshots.getLatestRawDevices().find(({ id }) => id === deviceId)?.driverId,
    });
    const evOfferResponse = new EvOfferResponseWatch(getSnapshots);
    const evCarOfferLimits = new EvCarOfferLimits(getSnapshots, options.evCarOfferLimitStore, cars);
    return {
        temperature: new TemperatureAdjustmentObserver(),
        battery: new BatteryStateProducer((payload) => observationEmit({ ...payload })),
        solar: new SolarProductionProducer((payload) => observationEmit({ ...payload })),
        evCarLink,
        evNoDraw,
        evOfferResponse,
        evCarOfferLimits,
        tickEv: (nowMs) => {
            evCarLink.tick(nowMs);
            evNoDraw.tick(nowMs);
            evOfferResponse.observe(nowMs);
        },
        noteChargingCommand: (chargerId, command, nowMs) => {
            if (command === 'stop') evCarLink.noteStopCommand(chargerId, nowMs);
            evNoDraw.noteCommand(chargerId, command);
        },
        carLinkEvents,
    };
};
