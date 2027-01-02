/**
 * The contracts a device parse runs on: the dependencies `parseDevice`
 * (`managerParseDevice.ts`) and its field resolvers read, and the reading a
 * parse carries forward. Types only, so the parse modules can share them
 * without importing each other.
 */
import type { RetainedPowerReading } from '../retainedPowerStore';
import type { ChargingCurrentParseRead } from '../chargingCurrentControl';
import type { ChargingPhaseTransport } from '../chargingPhaseTransport';
import type { DeviceManagement } from '../deviceRoleReads';
import type { MeasuredPowerSource, MeteredPowerReading } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike, Logger } from '../../utils/types';
import type {
    DeviceParseSettings,
    FlowBatteryRead,
    NativeWiringRead,
    ResolvedTransportPowerState,
} from './transportTypes';
import type { DeviceCapabilityMap } from '../managerControl';
import type { DeviceMeasuredPowerResolver } from '../measuredPowerResolver';
import type { ExternalDevicePower } from './externalDevicePower';

/**
 * The power reading a parse carries forward for a device that reports none this
 * read: the previous snapshot's (which keeps its delivery-interval record,
 * already booked this run) or, on the first read after a restart, the one the
 * retained-power store restored (which has none). Dated when the entry it came
 * from was.
 */
export type RetainedMeasurement = {
    measuredPowerKw: number;
    observedAtMs?: number;
    reading?: MeteredPowerReading;
    source?: MeasuredPowerSource;
};

export type DeviceTransportParseDeps = {
    logger: Logger;
    settings: DeviceParseSettings;
    nativeWiring: NativeWiringRead;
    chargingCurrent: ChargingCurrentParseRead;
    chargingPhases: Pick<ChargingPhaseTransport, 'profile'>;
    flowBattery: FlowBatteryRead;
    management: DeviceManagement;
    powerState: ResolvedTransportPowerState;
    measuredPowerResolver: DeviceMeasuredPowerResolver;
    externalPower?: ReturnType<ExternalDevicePower['read']>;
    getCapabilityObj: (device: HomeyDeviceLike) => DeviceCapabilityMap;
    isPowerCapable: (
        device: HomeyDeviceLike,
        capsStatus: { hasPower: boolean },
        measuredPower: { measuredPowerKw?: number },
        retainedReading: RetainedMeasurement | undefined,
    ) => boolean;
    /** The reading the retained-power store restored for a device (`retainedPowerPersistence.ts`). */
    getRestoredPowerReading: (deviceId: string) => RetainedPowerReading | undefined;
};

/**
 * The owners a parse asks about a device: its configuration, native wiring,
 * Flow battery reports, and whether it is managed and under Power-limit control. The transport holds
 * them for the reader that builds each parse's dependencies.
 */
export type DeviceParseSources = Pick<
    DeviceTransportParseDeps,
    'settings' | 'nativeWiring' | 'flowBattery' | 'management' | 'chargingCurrent' | 'chargingPhases'
>;

export type ParseDevicePurpose = 'runtime' | 'ui_picker';
