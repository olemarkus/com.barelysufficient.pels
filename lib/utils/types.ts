import type {
    TargetPowerSteppedLoadConfig,
    TargetPowerSteppedLoadPreset,
} from '../../packages/contracts/src/types';
import type { UnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { FlowTriggerCard } from '../ports/homeyRuntime';

export type Logger = {
    log: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
    structuredLog: import('../logging/logger').Logger;
};

/** Registry discovery retains valid names from a partial list and records whether absence is conclusive. */
export type MeterInventoryDevice = {
    readonly id: string | null;
    readonly capabilities: readonly string[];
    readonly capabilitiesReadable: boolean;
};

export type FlowAutocompleteResult = { id: string; name: string };

export type FlowCard = {
    on?: (event: 'update', listener: () => void) => unknown;
    registerRunListener: (fn: (args: unknown, state?: unknown) => Promise<boolean> | boolean | void) => void;
    registerArgumentAutocompleteListener: (
        arg: string,
        fn: (
            query: string,
            args?: Record<string, unknown>,
        ) => Promise<FlowAutocompleteResult[]> | FlowAutocompleteResult[],
    ) => void;
    trigger?: FlowTriggerCard['trigger'];
};

export type ConfigurableFlowTriggerCard = FlowCard & FlowTriggerCard & {
    getArgumentValues: () => Promise<unknown>;
    on: (event: 'update', listener: () => void) => void;
};

export type FlowManagerLike = {
    getTriggerCard: (id: string) => ConfigurableFlowTriggerCard;
    getConditionCard: (id: string) => FlowCard;
    getActionCard: (id: string) => FlowCard;
};

export type FlowHomeyLike = {
    flow: FlowManagerLike;
    settings: {
        get: (key: string) => unknown;
        set: (key: string, value: unknown) => void;
        unset: (key: string) => void;
        getKeys: () => string[];
    };
};

export type CapabilityValue<T> = {
    // The capability id, as Homey's real `capabilitiesObj` entries carry it
    // (the map key duplicates it). Optional so production reads stay unaffected;
    // present here so test fixtures mirroring the SDK shape typecheck.
    id?: string;
    value?: T;
    units?: string;
    min?: number;
    max?: number;
    step?: number;
    decimals?: unknown;
    excludeMin?: number;
    excludeMax?: number;
    setable?: boolean;
    getable?: boolean;
    title?: string;
    lastUpdated?: string | number | Date | null;
};

export type HomeyDeviceLike = {
    /** Fields withheld by transport validation of this read. */
    withheldCapabilityIds?: readonly string[];
    /** Device-layer opt-in, populated after the SDK boundary. */
    genericSetupEnabled?: boolean;
  /** Operator-selected Homey switch, resolved by transport after the SDK boundary. */
  selectedBinarySwitch?: { id: string; revision: number; declaredReadableSwitch: boolean };
    id: string;
    name: string;
    class: string;
    driverId: string;
    realDriverId?: string;
    flags?: string[];
    ownerUri: string;
    data: {
        id?: string;
        driverId?: string;
        installationId?: string;
    };
    virtualClass: string | null;
    capabilities: string[];
    capabilitiesObj: Record<string, CapabilityValue<unknown> | undefined> & {
        measure_temperature?: CapabilityValue<number>;
        measure_power?: CapabilityValue<number>;
        meter_power?: CapabilityValue<number>;
        onoff?: CapabilityValue<boolean>;
        available_installation_current?: CapabilityValue<number>;
        'alarm_generic.car_connected'?: CapabilityValue<boolean>;
        evcharger_charging?: CapabilityValue<boolean>;
        evcharger_charging_state?: CapabilityValue<string>;
        measure_battery?: CapabilityValue<number>;
        target_temperature?: CapabilityValue<number>;
        target_power?: CapabilityValue<number>;
    };
    settings: Record<string, unknown> & {
        load?: number;
        energy_value_on?: number | null;
        energy_value_off?: number | null;
        pelsCompatibilityOwnerUri?: string;
        pelsCompatibilityDriverId?: string;
        pelsCompatibilityTargetPower?: string | TargetPowerSteppedLoadConfig;
        pelsCompatibilityTargetPowerPreset?: TargetPowerSteppedLoadPreset;
    };
    /** The SDK payload did not contain a readable settings object. */
    settingsUnavailable?: true;
    energy: Record<string, unknown> | null;
    energyObj: Record<string, unknown> | null;
    available: boolean;
    ready: boolean | null;
    unavailableMessage: string | null;
    /** The zone id. */
    zone: string;
};

export type RawHomeyDeviceLike = UnknownRecord & {
    id?: unknown;
    name?: unknown;
};
