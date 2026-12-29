export type TargetCapabilitySnapshot = {
  id: string;
  value?: number;
  unit: string;
  min?: number;
  max?: number;
  step?: number;
  excludeMin?: number;
  excludeMax?: number;
};

export type DeviceControlModel = 'temperature_target' | 'binary_power' | 'stepped_load';

/**
 * The executor's stepped-command lifecycle. `pending` and `acknowledged` are
 * both in flight: `acknowledged` means the device echoed the commanded step as
 * its accepted setting after the command was issued, so the command is not
 * re-sent, but its draw has not been attested yet (`success` still requires the
 * settled report). Planner consumers treat it as pending except where its own
 * rule says otherwise.
 */
export type SteppedLoadCommandStatus = 'idle' | 'pending' | 'acknowledged' | 'success' | 'stale';

/**
 * The plan-cycle decision PELS made for a device. `shed` = actively held off
 * by PELS, `keep` = allowed to run, `inactive` = not being managed this cycle
 * (capacity control off, manual mode, etc.). Canonical home so the producer
 * (`DevicePlanDevice.plannedState`), the idle-classifier consumer
 * (`IdleClassifierDeviceInput.plannedState`), and test helpers share one union;
 * a typo or new state can't silently slip past the eligibility gate.
 */
export type PlannedDeviceState = 'shed' | 'keep' | 'inactive';

/**
 * Provenance label for the kW used as a device's restore reservation. The
 * canonical home for this union — observer, producer, and plan-layer types
 * all import it from here so a new label can be added in one place. See
 * `lib/observer/observedPower.getHighestKnownPowerKw`,
 * `lib/device/deviceResidualKw.resolveResidualKwRestore`, and
 * `PlanInputDevice.residualKw.restore.source` for the call sites.
 *
 * `'configured'` and `'fallback'` are gone. The first labelled `powerKw`, which
 * no longer exists; the second labelled "no source carried a positive number",
 * which `expectedPowerKw` being required and always positive makes unreachable.
 */
export type RestorePowerSource =
  | 'measured'
  | 'expected'
  | 'planning'
  | 'stepped';

export type SteppedLoadStep = {
  id: string;
  planningPowerW: number;
  // Pre-resolved installation current (A) for this step, stamped by the producer
  // for target-power EV presets (`planningPowerW / (230 * phaseCount)`). The
  // executor reads this directly for the `planning_current_a` flow token instead
  // of re-deriving it from the EV target-power preset config. Absent (treated as
  // 0) for capability-built / non-preset stepped profiles.
  planningCurrentA?: number;
};

/** A level of a ladder that is set in amps, so its current is always known. */
export type CurrentLadderStep = SteppedLoadStep & { planningCurrentA: number };

/**
 * A stepped-load control ladder.
 *
 * Deliberately carries NO `model` tag. `DeviceControlProfile` is a union of one,
 * so a `model: 'stepped_load'` field would be a discriminator that discriminates
 * nothing: on an already-typed value every `profile.model === 'stepped_load'`
 * comparison was a presence check in costume. Presence of the profile itself
 * (`steppedLoadProfile`, or a `DeviceControlProfiles` entry) IS the stepped
 * discriminant, by construction.
 *
 * A future SECOND profile type reintroduces a discriminator at the `unknown`
 * parse boundary (`normalizeSteppedLoadProfile` in
 * `packages/shared-domain/src/deviceControlProfiles.ts`) — never downstream on
 * typed values.
 */
export type SteppedLoadProfile = {
  steps: SteppedLoadStep[];
  tankVolumeL?: number;
  minComfortTempC?: number;
  maxStorageTempC?: number;
};

/** A ladder set in amps throughout; its off level is 0 A. */
export type CurrentLadderProfile = Omit<SteppedLoadProfile, 'steps'> & { steps: CurrentLadderStep[] };

export type DeviceControlProfile = SteppedLoadProfile;

export type DeviceControlProfiles = Record<string, DeviceControlProfile>;

export type TargetPowerSteppedLoadPreset = 'ev_charger_1_phase' | 'ev_charger_3_phase';

/**
 * Runtime-learned reachability for an EV target-power preset.
 *
 * `maxReachedPowerW` is observed device evidence, not the configured probe
 * ceiling (`TargetPowerSteppedLoadConfig.max`). The app-wiring owner persists
 * this state after joining an accepted command with fresh device feedback;
 * planner-facing producers consume only the resolved ladder and strip this
 * provenance before the planner boundary.
 */
export type TargetPowerReachabilityState = {
  profileFingerprint: string;
  maxReachedPowerW: number;
  probeFailureCount: number;
  nextProbeAtMs?: number;
};

/** Active charging range; stopping charging remains a separate action. */
export type EvChargingCurrentLimits = { minA: number; maxA: number };

/** Charging ranges keyed by the identity owned by their settings map. */
export type EvChargingCurrentLimitsMap = Record<string, EvChargingCurrentLimits>;
/** Per-car overrides, shared across every charger that identifies the car. */
export type EvCarCurrentLimits = EvChargingCurrentLimitsMap;
/** Default ranges for cars without their own saved range, keyed by charger id. */
export type EvChargerCurrentLimits = EvChargingCurrentLimitsMap;

export type TargetPowerSteppedLoadConfig = {
  enabled?: boolean;
  preset?: TargetPowerSteppedLoadPreset;
  min?: number;
  max?: number;
  step?: number;
  excludeMin?: number;
  excludeMax?: number;
  /** Effective active range; never persisted in the target-power configuration. */
  currentLimits?: EvChargingCurrentLimits;
};

export type DeviceTargetPowerConfigs = Record<string, TargetPowerSteppedLoadConfig>;

export type DevicePowerControlMode = 'automatic' | 'manual';
export type DevicePowerControlModes = Record<string, DevicePowerControlMode>;

/** Integration-derived power levels, available even while the owner keeps a manual model. */
export type AutomaticPowerControl = {
  mode: DevicePowerControlMode;
  profile: SteppedLoadProfile;
};

export type TemperatureBoostConfig = {
    enabled: boolean;
    boostBelowC: number;
};

export type TemperatureBoostSettings = Record<string, TemperatureBoostConfig>;

export type EvBoostConfig = {
    enabled: boolean;
    boostBelowPercent: number;
};

export type EvBoostSettings = Record<string, EvBoostConfig>;

/**
 * One charger's target battery level: charge to `targetPercent` and stop.
 *
 * A DEVICE setting, not a per-mode one. `targetPercent` is a whole percent in
 * 1..100. `chargeBeforeLevelKnown` answers what PELS does while the charger has
 * a car but no battery level for it yet: `true` lets it charge (to the car's own
 * limit, as with no target), `false` keeps it off until a level arrives.
 * Normalized by `normalizeEvChargeTargetSettings`
 * (`packages/shared-domain/src/settings/evChargeTarget.ts`).
 */
export type EvChargeTargetConfig = {
    targetPercent: number;
    chargeBeforeLevelKnown: boolean;
};

export type EvChargeTargetSetting = EvChargeTargetConfig | {
    disabled: true;
    chargeBeforeLevelKnown: boolean;
};

/** Charge targets and retained disabled preferences by charger id. */
export type EvChargeTargetSettings = Record<string, EvChargeTargetSetting>;

/**
 * Who wrote an expected-power figure: the retired device-page "Power when
 * running" field (`settings`) or the legacy "Set expected power" Flow card
 * (`flow`). A figure stored before the origin existed reads as `settings`.
 * Only Flow figures are planned with (`notes/device-power-sources.md`).
 */
export type ExpectedPowerOverrideOrigin = 'settings' | 'flow';

/**
 * One device's expected-power figure. A Flow-set one is the top rung of the
 * expected-power ladder (`lib/device/devicePowerEstimate.ts`).
 *
 * `kw`, while the writer takes WATTS from the user (the `set_expected_power_usage`
 * Flow card's `power_w` arg); the conversion belongs at the writer, so the
 * persisted record stays in the runtime's own unit.
 * `ts` is when it was set — stored for the record's own bookkeeping, never
 * surfaced: the owner is told which source is answering NOW, not its history.
 */
export type ExpectedPowerOverride = {
    kw: number;
    ts: number;
    origin: ExpectedPowerOverrideOrigin;
};

/** Manual expected-power figures by device id, keyed as persisted. */
export type DeviceExpectedPowerOverrides = Record<string, ExpectedPowerOverride>;

/**
 * The cars a charger MAY associate, as ticked by the user on the charger's page.
 *
 * This is an eligibility set, not an association: it says which class `car`
 * devices are candidates for this charger, never which one is plugged in right
 * now. The association itself is session-scoped and lives only in memory
 * (`lib/device/evCarLinkProducer.ts`) — see `notes/ev-car-link/README.md`.
 *
 * An absent or empty entry means the feature is off for that charger.
 */
export type EvCarAssociationConfig = {
    carIds: string[];
    /**
     * The owner's standing statement that this car is the one on this charger:
     * PELS confirms it at each plug-in, as the confirm button would. Only kept
     * while it is the charger's sole selected car.
     */
    assumedCarId?: string;
};

export type EvCarAssociations = Record<string, EvCarAssociationConfig>;

/** User identification remains valid while the car app is temporarily unavailable. */
export type CarConfirmation = {
    carId: string;
    carName: string;
    available: boolean;
};

/**
 * The car a charger is associated with FOR THE CURRENT SESSION, resolved by the
 * car-link probe and narrowed to the cars the user ticked for this charger.
 *
 * Resolved WHEN READ, never stored on a device snapshot: it is a cross-device
 * inference over live probe state, not an observation of the charger, and a
 * stored copy would go stale between snapshot refreshes and be dropped by every
 * device re-parse.
 *
 * `chargingState` is display-only. It is deliberately NOT merged into the
 * charger's own `evChargingState` and is not read by any control path: the car
 * and the charger observe the same plug independently, and collapsing them would
 * let a car app's reporting lag drive PELS's view of the charger.
 *
 * `socPct` is the car's last reported battery level, absent until it has
 * reported one at all — an omitted value means "never observed", never "zero".
 * It is deliberately NOT gated on the session start: cars publish
 * `measure_battery` on change, so a session normally opens with the last
 * pre-plug reading and nothing new arrives until the level rises, and that
 * reading is still the car's real charge. `socObservedAtMs` carries when it was
 * observed so a consumer can render its age. There is no freshness verdict to
 * ask for and none to invent: nothing decays a level, and whether PELS has one
 * at all is answered by the session (`lib/device/transport/stateOfCharge.ts`).
 *
 * A link the probe recovered from its affinity prior (rather than a live plug
 * coincidence) is presented identically — the distinction is evidence strength
 * for log review, and surfacing it would ask the user to adjudicate something
 * they have no way to judge.
 */
export type AssociatedCarSnapshot = {
    confirmed?: true;
    carId: string;
    carName: string;
    chargingState: EvChargingState;
    chargingStateObservedAtMs: number;
    socPct?: number;
    socObservedAtMs?: number;
};

/** An adapter's resolved presentation while its device cannot be controlled. No command authority. */
export type AdapterUnavailableStatus = {
    /** `manual`: PELS observes the device but does not have control of it right now; the reason says why. */
    kind: 'idle' | 'manual' | 'unavailable';
    factText: string | null;
    reasonText: string | null;
};

/**
 * A charger that shares one available current with the other chargers on its
 * installation, which PELS controls as one load because it manages every one
 * of them. Resolved by the device layer from the charger app's installation
 * (`ChargingCurrentControl.chargingInstallation`); absent for a charger alone on
 * its installation or when any member lacks its integration identity, Managed
 * or Power-limit control. The `main` receives the shared current command. Each
 * member has its own switch and a `secondary` receives no amp or watt commands.
 */
export type ChargingInstallation = {
    /** Opaque: the same for every member of one installation. */
    id: string;
    /** This device's part in the installation. */
    role: 'main' | 'secondary';
    mainId: string;
    /** Every member's device id, the main included. */
    memberIds: string[];
};

export type DeviceControlAdapterSnapshot = {
    activationOrder?: 'current_before_start';
    /** The binary axis reports charging activity. Absent for a switch. */
    binaryAxis?: 'charging_activity';
    /**
     * Adapter interpretation of the session report. A timestamp is the last accepted
     * ON before the reported stop. Absent when activity cannot distinguish a stop.
     */
    activityOffEvidence?: 'awaiting_state' | 'other' | number;
    currentControl?: 'built_in';
    /** Current-setting actions may confirm commands during this control session. */
    currentActionEpoch?: number;
    chargingInstallation?: ChargingInstallation;
    activationAvailable?: boolean;
    activationEnabled: boolean;
    unavailableStatus?: AdapterUnavailableStatus;
};

/**
 * Why PELS has no battery level for a charger.
 *
 * Both arms are STATEMENTS ABOUT THE SESSION, never about age or trust: a level
 * is reported on change and can only change while a car is attached, so nothing
 * decays. `not_reported` means no reading belongs to the session running now —
 * none has arrived, or the one PELS holds was taken before this car plugged in.
 * `not_connected` means there is no session: a disconnect is recorded and no
 * reconnect has been observed since.
 */
export type EvSocUnavailableReason = 'not_reported' | 'not_connected';

export type DeviceStateOfChargeSnapshot = {
    /**
     * The level PELS stands behind, or nothing.
     *
     * `unavailable` means there IS no level — not a doubtful one. Consumers read
     * this and nothing else to decide usability; there is no freshness, age, or
     * currency signal to combine it with, and inventing one is the defect this
     * union exists to prevent.
     *
     * `observedAtMs` rides INSIDE the known arm because a level without a
     * timestamp is not a level, and every report is dated (`report` below).
     * Held alongside the union it was an optional no consumer could discharge,
     * and the one that needed it reached past `level` to the device-level stamp
     * to fill the gap.
     */
    level:
        | {
            kind: 'known'; percent: number; observedAtMs: number;
            /**
             * The car whose battery this level is, resolved here so no consumer
             * branches on `source.kind`: the associated car's id when the level was
             * read off that car, `null` when it arrived on the charger device (the
             * battery-level Flow card or a battery capability), where PELS cannot
             * say which car it describes. Required, so a carrier that drops it
             * fails to compile instead of reading every car as unknown. Smart-task
             * rate learning keys a car's kWh per percent by it
             * (`lib/objectives/profileLadder.ts`).
             */
            carId: string | null;
            /**
             * The connected car's charge limit as reported by its Homey app or a Flow.
             * A smart task plans to it when it is below the target. A limit inferred from the
             * car's own stops is never here.
             */
            carChargeLimitPercent?: number;
        }
        | { kind: 'unavailable'; reasonCode: EvSocUnavailableReason };
    /**
     * The raw last report, kept for the observation layer's own bookkeeping
     * (carry-forward across a refresh, change detection).
     *
     * `report.percent` is NOT the device's level and must not be read as one: it
     * outlives the level it was resolved into, so a charger whose car has gone
     * still carries the percentage that car left behind. `level` is the answer to
     * "what is this device's charge", and the only one a consumer may act on.
     * `report.observedAtMs` says something honest — when the charger last reported
     * anything — but no consumer outside this layer can reach it: the observer
     * resolves state of charge to `ObservedStateOfCharge` before it crosses. A
     * card that wants to date what it shows reads the stamp inside the known
     * level, which is the stamp of the reading it is showing.
     *
     * Nested rather than sitting flat beside `level` so the distinction is visible
     * at every call site: `report.percent` cannot be mistaken for the resolved
     * figure the way a sibling `percent` was, and it was — by four consumers.
     *
     * `observedAtMs` is always there: every source dates what it reports (the
     * device-read contract rejects a capability value with no `lastUpdated`,
     * and a Flow report or realtime event is stamped on arrival).
     * When `level.kind === 'known'` the two stamps are equal by construction:
     * every mutator derives both from one variable, and the level's copy is a
     * projection of this one, never a second source of truth.
     */
    report: {
        percent: number;
        observedAtMs: number;
    };
    capabilityId: string;
    sessionStartedAtMs?: number;
    invalidatedAtMs?: number;
    /**
     * Where the level came from, always stated.
     *
     * `charger` means the level arrived on the charger device itself: the
     * `report_evcharger_battery_level` flow card, or a battery capability on the
     * device. It names where the reading arrived, not what measured it. Only the
     * car knows its battery level; an ordinary AC charger has no channel to learn
     * it (the control pilot carries current and plug state, nothing else). A
     * battery capability on a charger device therefore appears only where the
     * device IS the car (a Tesla driven as a charger, `lib/device/tesla/`) or a
     * charger integration relays the car maker's cloud; the flow card carries a
     * car app's value the user routed there. Every reading PELS produced before
     * the car link existed is of this kind.
     *
     * `car` means it was read off the associated car instead, because the user
     * ticked that car for this charger; the charger still owns the session, so a
     * plug-out invalidates a car-sourced reading exactly as it does its own. The
     * car's id travels in the same arm as its provenance: split across two
     * optionals, a car-sourced reading with no id was representable, and the two
     * readers of it disagreed — one treated it as belonging to every car, the
     * other to none.
     *
     * Producer-internal, like `report`. Every branch on `source.kind` lives inside
     * `lib/device`, which owns adoption; a consumer asking "whose reading is this"
     * is branching on provenance, which the layering rule forbids. Consumers read
     * `level`.
     */
    source:
        | { kind: 'charger'; nativeChargeLimit?: { percent: number; observedAtMs: number } }
        // `chargeLimitPercent` rides with the car's id because it is the car's:
        // kept here, every rebuild of `level` from `report` re-derives it, so the
        // ceiling cannot drop out between two car readings. The limit the car's
        // Homey app reports; `null` when it reports none.
        | { kind: 'car'; carId: string; chargeLimitPercent: number | null };
};

/**
 * A Homey capability id used to drive a device's binary (on/off) control.
 * Intentionally an open string: the *concrete* known binary-control capabilities
 * (`onoff`, `evcharger_charging`, …) are resolved at the device/producer layer
 * (`lib/device/deviceActionProjection.ts`); planner/executor/transport consumers
 * only ever carry the resolved id and must not branch on which one it is.
 */
export type BinaryControlCapabilityId = string;

/**
 * Which rung of the expected-power ladder produced `expectedPowerKw`, in
 * precedence order. Diagnostic and explanatory only: it tells a log reader and
 * the device page where the figure came from. It is NOT a confidence flag —
 * `expectedPowerKw` is always a usable number, and a consumer that branches here
 * to decide whether to trust it has reintroduced the optional this closed set
 * exists to retire.
 */
export type ExpectedPowerSource =
    | 'manual'
    | 'load-setting'
    | 'measured-peak'
    | 'homey-energy'
    | 'default';

export type BinaryControlObservation = {
    valid: true;
    capabilityId: BinaryControlCapabilityId;
    observedValue: boolean;
    observedCapabilityIds: string[];
    observedAtMs: number;
    source: 'snapshot_refresh' | 'realtime_capability' | 'device_update';
};

export type PendingSteppedLoad = {
    profile: SteppedLoadProfile;
    reason: 'unverified' | 'missing_both' | 'missing_trigger' | 'missing_report';
};

/**
 * Static-ish identity, configuration, and capability metadata for a device.
 * One of the two surfaces that decompose `TargetDeviceSnapshot` by concern (see
 * `notes/state-management/snapshot-decomposition.md`). Nothing here has a
 * realtime in-place write path — these values change only on a full snapshot
 * refresh, never via a Homey capability event — so descriptor reads can never
 * race the fresher-wins merge. `id`/`name` also appear on `ObservedDeviceState`
 * as the join key.
 */
export type DeviceDescriptor = {
    /** A native solar production cap, independent of load control. */
    inverterControl?: import('./inverterControl.js').InverterControlSurface;
    id: string;
    name: string;
    /**
     * The normalized Homey class key (`resolveDeviceClassKey`). Inventory
     * metadata: planner and executor inputs do not carry it, and decide on the
     * resolved facts below instead of re-reading the class.
     */
    deviceClass: string;
    deviceType: 'temperature' | 'onoff';
    /** The zone as Homey's device payload names it: its id, not a name to show. */
    zone?: string;
    // Zone IDENTITY (uuid) retained from the raw payload (string or `{id}`
    // shape). Multi-home membership joins it against the transport's zone
    // tree (`DeviceTransport.getZoneTree`).
    zoneId?: string;
    controlModel?: DeviceControlModel;
    controlAdapter?: DeviceControlAdapterSnapshot;
    /** Whether the observer exposes a commandable binary on/off axis. */
    binaryControllable: boolean;
    /**
     * Whether the device is an EV charger, resolved once at parse from class
     * `evcharger` (`managerParseDeviceFields`); the `evcharger_charging` axis is
     * only ever selected for that class. The one answer to "is this a charger";
     * required, so a carrier that lost it fails to compile instead of reading
     * as "not a charger".
     */
    isEvCharger: boolean;
    /**
     * A home battery or solar device: never a load the generic lanes command (a
     * battery is commanded only through the actuator's storage intents), resolved once
     * at parse from the class key (`isBatteryOrSolarClassKey`). Required for the
     * same reason as `isEvCharger`.
     */
    isBatteryOrSolar: boolean;
    // `steppedLoadProfile`/`targetPowerConfig` are deliberately NOT here
    // (stepped-descriptor slice of the discriminated-types refactor): they live on
    // `SteppedLoadDescriptorFields`, regrouped onto the snapshot by the
    // `isSteppedLoadSnapshot` guard
    // (`packages/shared-domain/src/steppedLoadObservedState.ts`), so an un-narrowed
    // `snapshot.steppedLoadProfile` read on a base-typed value is a hard compile
    // error (TS2339). `steppedLoadProfile` IS the kind discriminant — its presence
    // means the device is a stepped load; the profile carries no tag of its own. The
    // guard mirrors the plan layer's `isSteppedLoadDevice`. Owner seams and
    // producer-fed structural funnels widen with `SteppedLoadDescriptorProbe`
    // instead. `suggestedSteppedLoadProfile` STAYS on the base: it is a
    // CONFIGURE-stepping hint shown for NON-stepped (unconfigured) devices, so it is
    // not part of the stepped cluster.
    suggestedSteppedLoadProfile?: SteppedLoadProfile;
    /** A saved Flow ladder exposed for setup, without stepped command authority. */
    pendingSteppedLoad?: PendingSteppedLoad;
    automaticPowerControl?: AutomaticPowerControl;
    // Capabilities PELS writes when it natively controls this stepped-load
    // device (max_power_* / onoff / target_power / an Easee's
    // target_charger_current, plus that app's equivalent Flow card id).
    // Populated for stepped-load candidates even when native wiring is off.
    // Used by native-wiring flow-conflict detection (notes/native-wiring/);
    // not a control input.
    nativeWriteCapabilities?: readonly string[];
    // Set when a user Homey Flow writes a capability PELS would natively
    // control for this device, so PELS holds off auto-enabling native wiring
    // (notes/native-wiring/). Drives the device-detail conflict banner.
    // `flowName` is present only when a single named Flow is responsible, so
    // the banner can name it; absent otherwise (generic copy).
    flowConflict?: { conflictingCapabilities: readonly string[]; flowName?: string };
    flowBacked?: boolean;
    capabilities: string[];
    canSetControl?: boolean;
    powerCapable: boolean;
    controllable: boolean;
    /**
     * Whether PELS manages this device. REQUIRED: the device layer resolves it
     * for every device at parse (`resolveManagedState`: an ordinary load from its
     * `managed_devices` entry, a battery from its Managed toggle, a solar panel
     * always), so "unset" is not a state a reader can observe or interpret.
     */
    managed: boolean;
    budgetExempt: boolean;
    priority?: number;
    /**
     * What this device draws while running — a planning input, NOT measured
     * telemetry (`measuredPowerKw` is the observed value). Kept on the descriptor
     * per the lib/device/AGENTS.md invariant that estimated power stays distinct
     * from observation.
     *
     * REQUIRED — never null, never undefined, never absent. `estimatePower`
     * resolves one number from the whole ladder (manual › load-setting ›
     * measured-peak › homey-energy › default), so absence is not a state any
     * consumer can observe. Trust it: do not substitute for it, do not fall back
     * past it, and do not branch on `expectedPowerSource` to decide whether to
     * believe it. The source is for diagnostics and for telling the owner where
     * the figure came from — never for a control decision.
     *
     * There is deliberately no second `powerKw` field. It carried the same number
     * on every rung but the last, where it laundered an invented 1 kW past the
     * field that had honestly declined to guess — and every consumer's
     * `expectedPowerKw ?? powerKw` tail then picked it up.
     */
    expectedPowerKw: number;
    /**
     * Which rung produced `expectedPowerKw`. REQUIRED — there is always a source.
     * Every branch of the ladder returns one, and `PowerEstimateResult` has
     * always said so; leaving it optional here made the contract disagree with
     * the producer that fills it.
     *
     * It was optional to spare fixtures from stating it, defended as "no
     * consumer may branch on it, so absence is harmless". That conflates two
     * different properties: a field can be REQUIRED and still forbidden as a
     * control input. Optionality was never what enforced that rule — this
     * docblock is.
     *
     * Read it to tell the owner where the current figure came from (the device
     * page does, and that is what makes an override decision informed). Never
     * branch on it to decide behaviour.
     */
    expectedPowerSource: ExpectedPowerSource;
    // No `loadKw`. `settings.load` is a SETTINGS READ, and one the producer has
    // already consumed: if it wins the ladder it is published as
    // `expectedPowerKw` with `expectedPowerSource: 'load-setting'`, and if it
    // loses, a consumer reading it would be reading a figure PELS deliberately
    // did not choose. Same defect as the deleted `powerKw` — a second answer to
    // a question this contract answers once.
};

/**
 * Closed set of EV charger session states: PELS's own vocabulary for what a
 * charging session is doing and whose move it is. It holds the five values of
 * Homey's `evcharger_charging_state` enum, and four more that an integration
 * resolves from its app's own states:
 *
 * - `plugged_in`: a car is connected and nothing more is known. The value an
 *   app that publishes only Homey's enum gives a car that takes no power.
 * - `plugged_in_awaiting_start`: no session is open, and a start command opens
 *   one.
 * - `plugged_in_paused`: an open session the charger holds off; a resume lands.
 * - `plugged_in_waiting_for_charger`: the charger has not started the session.
 *   It waits for authorisation, its own schedule or its load balancing, and no
 *   command of PELS's starts it.
 * - `plugged_in_finished`: the car has stopped asking for power. PELS keeps
 *   current on offer, and the session charges again when the car asks.
 * - `plugged_in_car_stopped`: the car stopped the session itself, and the
 *   charger takes no command of PELS's to start it again. It charges again by
 *   itself when the car asks.
 *
 * Producers (the capability read in `getEvChargingState`, the integrations'
 * derivations, the Flow-reported one) resolve to this union at their parse
 * seam; consumers ask the predicates in
 * `packages/shared-domain/src/evPlugState.ts`. A value outside the set is
 * normalised to `undefined` at the read boundary. See
 * `notes/ev-charger-state-copy.md`.
 */
export type EvChargingState =
    | 'plugged_in_charging'
    | 'plugged_in'
    | 'plugged_in_awaiting_start'
    | 'plugged_in_paused'
    | 'plugged_in_waiting_for_charger'
    | 'plugged_in_finished'
    | 'plugged_in_car_stopped'
    | 'plugged_out'
    | 'plugged_in_discharging';

/**
 * A device's observed on/off label for reasons and cards: `not_applicable` for a
 * device with no on/off axis. Producer-resolved (`resolveObservedCurrentState`,
 * the executor's `physicalState`), so consumers compare literals; it is never
 * the on/off truth, which binary devices carry as `currentOn`.
 */
export type ObservedCurrentState = 'on' | 'off' | 'not_applicable';

/**
 * The consolidated observed truth for a device — everything with a realtime
 * in-place write path (a Homey capability event can change it). The other
 * surface that decomposes `TargetDeviceSnapshot` (see
 * `notes/state-management/snapshot-decomposition.md`). This is the value
 * plan/executor decide on; in a later slice it moves onto the observer, fed by
 * the dispatcher push. `id`/`name` are duplicated from `DeviceDescriptor` as
 * the join key so observed-state readers can key/log without a descriptor.
 */
export type ObservedDeviceState = {
    id: string;
    name: string;
    targets: TargetCapabilitySnapshot[];
    // Unified binary observation for whether the device may draw power.
    // This is not the same as "is actively drawing power right now" for devices
    // with richer state, such as EV chargers or stepped loads.
    // Present IFF the device has binary control; `.on`
    // is the observed binary state. A non-binary device has no `binaryControl` —
    // consumers must treat its absence exactly like the old fabricated `currentOn:
    // true` ("may always draw, so stays sheddable").
    binaryControl?: { on: boolean };
    /** Opaque transport authority for an explicitly configurable binary binding. */
    binarySwitchGeneration?: number;
    evCharging?: boolean;
    /** Timestamp of the raw `evcharger_charging` boolean-axis observation. */
    evChargingObservedAtMs?: number;
    // `thermostatMode` is deliberately NOT here, for the same reason as the five
    // clusters above: it lives on `ThermostatModeObservedProbe`, so an
    // un-narrowed `snapshot.thermostatMode` read on a base-typed value is a hard
    // compile error (TS2339) and the rule "nothing re-derives a direction from a
    // capability value" is enforced rather than asserted in a comment. Owner
    // seams and producer-fed funnels widen with the probe instead.
    // `evChargingState` is deliberately NOT here (EV-observed slice of the
    // discriminated-types refactor): it lives on `EvObservedFields`, regrouped onto
    // the snapshot by the `isEvObserved` guard
    // (`packages/shared-domain/src/evObservedState.ts`), so an un-narrowed
    // `snapshot.evChargingState` read on a base-typed value is a hard compile
    // error (TS2339). Owner seams (transport/observer producers) and
    // producer-fed structural funnels that physically carry the value before
    // consumers narrow widen with `EvObservedProbe` instead.
    // `stateOfCharge` is deliberately NOT here (state-of-charge-observed slice of
    // the discriminated-types refactor): it lives on `StateOfChargeObservedFields`,
    // regrouped onto the snapshot by the `hasObservedStateOfCharge` guard
    // (`packages/shared-domain/src/stateOfChargeObservedState.ts`), so an
    // un-narrowed `snapshot.stateOfCharge` read on a base-typed value is a hard
    // compile error (TS2339). Owner seams (transport/observer producers) and
    // producer-fed structural funnels that physically carry the value before
    // consumers narrow widen with `StateOfChargeObservedProbe` instead.
    // `temperature` is deliberately NOT here (temperature-observed slice
    // of the discriminated-types refactor): it lives on
    // `TemperatureObservedFields`, regrouped onto the snapshot by the
    // `hasObservedTemperature` guard
    // (`packages/shared-domain/src/temperatureObservedState.ts`), so an
    // un-narrowed `snapshot.temperature` read on a base-typed value is a
    // hard compile error (TS2339). Owner seams (transport/observer producers)
    // and producer-fed structural funnels that physically carry the value
    // before consumers narrow widen with `TemperatureObservedProbe` instead.
    // `measuredPowerKw`/`measuredPowerObservedAtMs` are deliberately NOT here
    // (measured-power-observed slice of the discriminated-types refactor): they
    // live together on `MeasuredPowerObservedFields`, regrouped onto the snapshot
    // by the `hasObservedMeasuredPower` guard
    // (`packages/shared-domain/src/measuredPowerObservedState.ts`), so an
    // un-narrowed `snapshot.measuredPowerKw` read on a base-typed value is a hard
    // compile error (TS2339). Power-measurement absence is the legitimate common
    // case (most devices don't measure power), so the guard's "present implies a
    // finite, non-negative kW" is what consumers lean on after narrowing — the
    // producer write seams (`managerMeasuredPower` at parse, `managerObservation`
    // at refresh, the `measure_power` branch of `applyFreshnessOnlyCapabilityUpdate`
    // at realtime) only write finite values. Owner seams and producer-fed
    // structural funnels widen with `MeasuredPowerObservedProbe` instead.
    // `reportedStepId` is deliberately NOT here (stepped-observed slice of the
    // discriminated-types refactor), so a `snapshot.reportedStepId` read on a
    // base-typed value is a hard compile error (TS2339). A non-stepped device never
    // reports a step; a stepped device only carries it once a native/flow step
    // report lands (absent until then). Only owner seams and producer-fed structural
    // funnels read it, and they widen with `ReportedStepObservedProbe`.
    /**
     * @deprecated Raw binary evidence is observer-owned transport state. Consumer
     * code must not read this directly; use observer helpers to resolve observed
     * on/off/current-draw semantics.
     */
    binaryControlObservation?: BinaryControlObservation;
    /**
     * Producer-resolved Homey reachability. REQUIRED: the transport resolves
     * SDK availability and control-trust evidence to a boolean before
     * publishing the snapshot; absence is not an inward domain state.
     */
    available: boolean;
    lastFreshDataMs?: number;
    lastUpdated?: number;
};

/**
 * The normalized, Homey-free device snapshot transport produces. Expressed as
 * the intersection of its two concern surfaces so the full struct cannot drift
 * from the partition: adding a field forces a decision about whether it is a
 * descriptor (static config) or an observation (realtime-merged). Readers that
 * touch only one surface should narrow to `DeviceDescriptor` /
 * `ObservedDeviceState`; readers spanning both keep this alias.
 */
export type TargetDeviceSnapshot = DeviceDescriptor & ObservedDeviceState;

/**
 * EV observed field cluster (EV-observed slice of the discriminated-types
 * refactor). Observer-side only: the plan layer has no EV cluster and is not
 * getting one (owner ruling 2026-08-15, `lib/plan/AGENTS.md`).
 *
 * This is ORTHOGONAL to every other axis (an EV charger is also
 * stepped-controlled), so it is NOT a union member; it is the intersection the
 * `isEvObserved` type-guard (`packages/shared-domain/src/evObservedState.ts`)
 * adds onto a snapshot. `evChargingState` is OMITTED from `ObservedDeviceState`,
 * so an un-narrowed `snapshot.evChargingState` read is a hard compile error
 * (TS2339); consumers must pass through `isEvObserved` (or hold an
 * already-narrowed value) first.
 *
 * `evChargingState` is REQUIRED on the narrowed shape: the guard's predicate
 * proves the plug-state has been observed, so a narrowed consumer branches on a
 * known `EvChargingState` value without re-handling the absent case.
 */
export type ChargerPhaseCurrentsObservedProbe = {
    /** An EV charger's own per-phase current, A, when it reports all three phases. */
    chargerPhaseCurrentsA?: readonly [number, number, number];
    /**
     * The most phases the car has drawn on through this charger since it was
     * plugged in, from the charger's own per-phase current. Never lowered within
     * a plug-in session, because the three currents update one at a time and a
     * ramp-down passes through fewer phases; a plug-out clears it.
     */
    chargerSessionDrawPhases?: 1 | 2 | 3;
};

export type EvObservedFields = {
    evChargingState: EvChargingState;
    /** Timestamp of the `evcharger_charging_state` observation. */
    evChargingStateObservedAtMs?: number;
};

/**
 * EV observed cluster as a plain optional: the "might have an observed
 * plug-state" loose shape the OWNER seams carry. Transport stores and mutates
 * snapshots in place across kinds (`lib/device/transport/**` fresher-wins
 * merge), and the observer's projection copies the field before consumers
 * narrow — those producer-side surfaces widen with this probe
 * (`TargetDeviceSnapshot & EvObservedProbe`) instead of re-adding the field to
 * the base. Consumer code must NOT take this shape; it narrows through
 * `isEvObserved`.
 */
export type EvObservedProbe = {
    evChargingState?: EvChargingState;
    evChargingStateObservedAtMs?: number;
};

/**
 * Temperature observed field cluster (temperature-observed slice of the
 * discriminated-types refactor — the observer-snapshot twin of the plan layer's
 * `TemperatureKind`).
 *
 * Like the EV cluster, this is ORTHOGONAL to every other axis and is NOT a union
 * member; it is the intersection the `hasObservedTemperature` type-guard
 * (`packages/shared-domain/src/temperatureObservedState.ts`) adds onto a
 * snapshot. `temperature` is OMITTED from `ObservedDeviceState`, so an
 * un-narrowed `snapshot.temperature` read is a hard compile error
 * (TS2339); consumers must pass through `hasObservedTemperature` (or hold an
 * already-narrowed value) first.
 *
 * The narrowed facet carries both a finite current measurement and the exact
 * finite `target_temperature` value. Neither can appear independently.
 */
export type TemperatureTargetCapabilitySnapshot = Omit<TargetCapabilitySnapshot, 'id' | 'value'> & {
    id: 'target_temperature';
    value: number;
};

/**
 * Which way a setpoint write moves this device's demand.
 *
 * `'heating'` means raising the setpoint adds load; `'cooling'` means lowering
 * it does. TOTAL, never absent: every device PELS writes a setpoint to is doing
 * one or the other right now, and a consumer that had to handle a third
 * "unknown" arm would have to invent a direction anyway.
 *
 * Not an observation — it is the observer's resolution OF one
 * (`resolveThermalDirection`, `lib/observer/thermalDirection.ts`), the way
 * `currentOn` is resolved from the raw binary axis. The observation it reads is
 * `thermostatMode` below. `'cooling'` only on positive evidence, so a water
 * heater, a panel radiator, and every device with no mode axis resolve
 * `'heating'` — correct for them, and the behaviour that predates this type.
 */
export type ThermalDirection = 'heating' | 'cooling';

/**
 * The device's raw reported `thermostat_mode`, lower-cased and trimmed — absent
 * when the device declares no mode axis, or has never reported one.
 *
 * Deliberately the RAW string and not a direction: this is an observation, and
 * the vocabulary that maps `cool`/`cooling`/`heat`/`auto`/... onto a
 * `ThermalDirection` is the observer's (`resolveThermalDirection`). The
 * transport reports what the device said in its last conforming read.
 *
 * A plain probe with no companion guard, unlike `TemperatureObservedProbe`:
 * there is no cluster to keep whole and no narrowing to do, because absence is
 * meaningful and the resolver is total. The probe exists for the OTHER half of
 * the pattern — keeping the field off the base so nothing can read it without
 * saying it wants the raw mode.
 */
export type ThermostatModeObservedProbe = {
    thermostatMode?: string;
};

/** Atomic, producer-validated temperature-control observation. */
export type TemperatureObservation = {
    currentTemperature: number;
    target: TemperatureTargetCapabilitySnapshot;
};

export type TemperatureObservedFields = {
    temperature: TemperatureObservation;
};

/**
 * Optional only at the facet level: a device may not support temperature
 * control, but a present facet is complete.
 */
export type TemperatureObservedProbe = {
    temperature?: TemperatureObservation;
};

/**
 * State-of-charge observed field cluster (SoC-observed slice of the
 * discriminated-types refactor). Observer-side only — the battery level is an
 * observation and never rides the plan device; the settings UI reads it through
 * `getObservedStateOfCharge`.
 *
 * Like the other observed clusters, this is ORTHOGONAL and NOT a union member;
 * it is the intersection the `hasObservedStateOfCharge` type-guard
 * (`packages/shared-domain/src/stateOfChargeObservedState.ts`) adds onto a
 * snapshot. `stateOfCharge` is OMITTED from `ObservedDeviceState`, so an
 * un-narrowed `snapshot.stateOfCharge` read is a hard compile error (TS2339);
 * consumers must pass through `hasObservedStateOfCharge` (or hold an
 * already-narrowed value) first.
 *
 * IMPORTANT — the guard proves the snapshot object is PRESENT, and nothing
 * more. It does not say the charger has a level: that is `level.kind`, which a
 * narrowed consumer still has to read. The guard only removes the outer
 * `?.`/`if (!stateOfCharge)`. (`report.percent` finiteness IS guaranteed by the
 * producer's `normalizeStateOfChargePercent`, so this is a pure type-tightening
 * slice with no boundary bug — but a finite raw report is not a usable level.)
 */
export type StateOfChargeObservedFields = {
    stateOfCharge: DeviceStateOfChargeSnapshot;
};

/**
 * The state of charge as everything OUTSIDE the observation layer sees it: the
 * level, and nothing else.
 *
 * `DeviceStateOfChargeSnapshot` is the transport's working state — it also
 * carries `report`, `capabilityId`, the session pair and `source`, which exist
 * for carry-forward and change detection and answer no question a consumer has.
 * This is what the observer resolves it to (`readObservedStateOfCharge`), and it
 * is what crosses to the settings UI.
 *
 * Note what this type does and does not buy. It does NOT stop the bag being
 * assigned here: `DeviceStateOfChargeSnapshot` carries `level` plus extras, so it
 * is structurally assignable and any non-literal path would take it. What closes
 * the seam is `withResolvedStateOfCharge`, which BUILDS the value rather than
 * forwarding a field. What this type buys is the other half — a consumer holding
 * it cannot reach `report`.
 */
export type ObservedStateOfCharge = {
    level: DeviceStateOfChargeSnapshot['level'];
};

/** The consumer-side carrier: present for a device that reports a charge. */
export type ObservedStateOfChargeProbe = {
    stateOfCharge?: ObservedStateOfCharge;
};
/**
 * State-of-charge observed cluster as a plain optional: the "might have an
 * observed state-of-charge" loose shape the OWNER seams carry (transport
 * stores/mutates it in place; the observer projection and the debug snapshot
 * copy it before consumers narrow). Those producer-side surfaces widen with this
 * probe (`TargetDeviceSnapshot & StateOfChargeObservedProbe`) instead of
 * re-adding the field to the base. Consumer code must NOT take this shape; it
 * narrows through `hasObservedStateOfCharge`.
 */
export type StateOfChargeObservedProbe = {
    stateOfCharge?: DeviceStateOfChargeSnapshot;
};

/**
 * Measured-power observed field cluster (measured-power-observed slice of the
 * discriminated-types refactor). Like the other observed clusters, this is
 * ORTHOGONAL and NOT a union member; it is the intersection the
 * `hasObservedMeasuredPower` type-guard
 * (`packages/shared-domain/src/measuredPowerObservedState.ts`) adds onto a
 * snapshot. `measuredPowerKw`/`measuredPowerObservedAtMs` are OMITTED from
 * `ObservedDeviceState`, so an un-narrowed `snapshot.measuredPowerKw` read is a
 * hard compile error (TS2339); consumers pass through `hasObservedMeasuredPower`
 * (or hold an already-narrowed value) first.
 *
 * The fields travel together (a measurement, the time it was observed, and
 * what kind of measurement it is), so they are kept in one cluster. The guard
 * gates on `measuredPowerKw` only — `measuredPowerObservedAtMs` stays optional
 * on the narrowed shape. `measuredPowerKw` is REQUIRED on the narrowed shape, AND
 * present implies finite + non-negative: every producer write seam
 * (`managerMeasuredPower` at parse, `managerObservation` at refresh, the
 * `measure_power` branch of `applyFreshnessOnlyCapabilityUpdate` at realtime)
 * writes the field only for a `Number.isFinite` reading. So a narrowed consumer
 * reads a usable `number` without re-checking finiteness. The device layer's
 * projection publishes `measuredPowerIsDirectMeasurement` with every reading,
 * so it is required on the narrowed shape too.
 */
export type MeasuredPowerObservedFields = {
    measuredPowerKw: number;
    measuredPowerObservedAtMs?: number;
    /**
     * The reading is a live figure of the device's draw: its own
     * `measure_power`, or Homey Energy's live figure for it, which is the same
     * measurement reached another way. False for a rate the device layer
     * derived from a cumulative energy counter, which trails by the device
     * app's report interval. Resolved by the device layer, which alone knows
     * where a reading came from.
     */
    measuredPowerIsDirectMeasurement: boolean;
};

/**
 * Measured-power observed cluster as a plain optional: the "might have an
 * observed measured power" loose shape the OWNER seams carry (transport
 * stores/mutates it in place; the observer projection and the debug snapshot copy
 * it before consumers narrow). Those producer-side surfaces widen with this probe
 * (`TargetDeviceSnapshot & MeasuredPowerObservedProbe`) instead of re-adding the
 * fields to the base. Consumer code must NOT take this shape; it narrows through
 * `hasObservedMeasuredPower`.
 */
export type MeasuredPowerObservedProbe = {
    measuredPowerKw?: number;
    measuredPowerObservedAtMs?: number;
    measuredPowerIsDirectMeasurement?: boolean;
};

/**
 * Stepped-load descriptor cluster (stepped slice of the discriminated-types
 * refactor — the snapshot-level twin of the plan layer's `SteppedLoadKind`).
 *
 * `steppedLoadProfile` is THE kind discriminant: `SteppedLoadProfile` carries no
 * tag of its own (see its docblock), so its presence on a snapshot is what means
 * the device is a stepped load. It is OMITTED from `DeviceDescriptor`, so an un-narrowed
 * `snapshot.steppedLoadProfile` read is a hard compile error (TS2339); consumers
 * pass through `isSteppedLoadSnapshot`
 * (`packages/shared-domain/src/steppedLoadObservedState.ts`) — the snapshot-shaped
 * mirror of `lib/plan`'s `isSteppedLoadDevice` — or hold an already-narrowed value
 * first. `targetPowerConfig` is stepped-only descriptor config that travels with
 * the profile (optional even on a stepped device until configured), so it rides
 * the same cluster.
 */
export type SteppedLoadDescriptorFields = {
    steppedLoadProfile: SteppedLoadProfile;
    targetPowerConfig?: TargetPowerSteppedLoadConfig;
};

/**
 * Stepped-load descriptor cluster as a plain optional: the "might be a stepped
 * load" loose shape the OWNER seams carry (transport stores/mutates the snapshot;
 * the projection and debug snapshot copy these before consumers narrow). Those
 * producer-side surfaces widen with this probe
 * (`TargetDeviceSnapshot & SteppedLoadDescriptorProbe`) instead of re-adding the
 * fields to the base. Consumer code must NOT take this shape; it narrows through
 * `isSteppedLoadSnapshot`.
 */
export type SteppedLoadDescriptorProbe = {
    steppedLoadProfile?: SteppedLoadProfile;
    targetPowerConfig?: TargetPowerSteppedLoadConfig;
};

/**
 * Reported-step observed cluster (stepped-observed slice of the discriminated-types
 * refactor), as the owner-seam carrier (`TargetDeviceSnapshot &
 * ReportedStepObservedProbe`). `reportedStepId` is the observed id of the step a
 * stepped device last reported via a native/flow capability; it is OMITTED from
 * `ObservedDeviceState`, so a base-typed read is a hard compile error (TS2339).
 * Absent until a report lands: a non-stepped device never reports a step.
 */
export type ReportedStepObservedProbe = {
    reportedStepId?: string;
    /** Exact target-power observation retained before rung matching. */
    reportedStepPowerW?: number;
    /**
     * When the device was seen at `reportedStepId`, not general snapshot
     * freshness. Every producer sets it with the step: a realtime report that
     * moves or re-reads the step at receipt, a read by the capability's own
     * `lastUpdated`, a Flow report by its report time. With no step, it may
     * date the step's removal.
     */
    reportedStepObservedAtMs?: number;
    /**
     * The step the device echoes as its accepted setting, separate from the
     * settled `reportedStepId`: an integration publishes it when the device
     * acknowledges a level before its own draw reports catch up. Proof that a
     * command was heard, never that its draw arrived. Absent until a device
     * that publishes one does so.
     */
    acknowledgedStep?: AcknowledgedStepObservation;
};

/** A device's echo of its accepted step setting, dated by its source. */
export type AcknowledgedStepObservation = {
    stepId: string;
    observedAtMs: number;
};

/**
 * The capability that hands a home battery over to Homey (and so to PELS): the
 * standard `target_power_mode` enum set to `homey`, or Sessy's custom
 * `control_strategy` enum set to `POWER_STRATEGY_API` (Sessy declares no
 * `target_power_mode`).
 */
export type HomeBatteryClaimCapabilityId = 'target_power_mode' | 'control_strategy' | 'battery_group_charge_mode';

/** What a rejected write to a home battery's claim capability means (`HomeBatteryControlSurface`). */
export type HomeBatteryClaimRejection = 'app_refuses_control' | 'unanswered';

/**
 * The signed `target_power` range a home battery accepts, in watts: positive
 * charges, negative discharges, and `minW < 0 < maxW`. A write strictly inside
 * the exclude band is coerced to 0 by Homey; the band always contains 0, and a
 * device that declares no band resolves both edges to 0 (an empty band).
 */
export type HomeBatterySetpointRange = {
    minW: number;
    maxW: number;
    stepW: number;
    excludeMinW: number;
    excludeMaxW: number;
};

/** Why a home battery is observed only, never commanded. */
export type HomeBatteryObserveOnlyReason =
    | 'no_target_power'
    | 'target_power_not_setable'
    | 'not_signed_range'
    | 'no_claim_capability'
    | 'claim_value_missing'
    | 'device_only'
    | 'controlled_through_local_device';

/**
 * How PELS could drive a home battery, resolved once at parse from its declared
 * capabilities (`resolveBatteryControlSurface`, `lib/device/batteryControlWiring.ts`).
 * `setpoint` names the claim capability and the signed range; `observe_only`
 * says why there is none. `app_actions`: its integration drives it through the
 * app's own Flow action cards with the owner's Homey API key; there is no claim
 * capability, and whether the actions can run now is read when asked
 * (`lib/device/homeBatteryAppActions.ts`). The transport resolves the
 * actuator's storage intents against it; a battery that is `observe_only`
 * refuses them.
 */
/**
 * The claim capability's values a battery that follows the meter holds while
 * PELS drives it, one per kind of command: it discharges to cover the house's
 * import (`discharge`), holds (`hold`), charges from surplus only
 * (`chargeSurplus`), or charges at its one fixed grid-charge power
 * (`chargeGrid`, `gridChargeW`).
 */
export type HomeBatteryMeterModes = {
    discharge: string;
    hold: string;
    chargeSurplus: string;
    chargeGrid: string;
    gridChargeW: number;
    /**
     * The claim values whose own behaviour may charge from the grid, at the
     * grid-charge power: `chargeGrid`, and any of the battery's own modes that
     * plan grid charging themselves. Every other value only follows the meter
     * and imports nothing.
     */
    gridChargingModes: readonly string[];
};

/**
 * How a home battery answers PELS's command, resolved with its control surface.
 *
 * - `delivers_setpoint`: PELS writes `claimValue` to the claim capability to
 *   take it over, then a signed `target_power`, and the battery delivers it:
 *   its own power is the evidence a command landed.
 * - `follows_meter`: the battery has no power setpoint. The claim capability
 *   itself is the command: PELS writes one of `modes`, and the battery then
 *   follows the whole-home meter in that mode, so its own power says nothing
 *   about the command. The battery reporting the mode PELS wrote is the
 *   evidence it landed.
 */
export type HomeBatteryResponse =
    | {
        kind: 'delivers_setpoint';
        claimValue: string;
        /** Declared mode the battery reports when PELS zeroes it during hand-back. */
        releaseZeroMode?: string;
    }
    | { kind: 'follows_meter'; modes: HomeBatteryMeterModes };

export type HomeBatteryControlSurface =
    | {
        kind: 'setpoint';
        response: HomeBatteryResponse;
        claim: {
            capabilityId: HomeBatteryClaimCapabilityId;
            /** Every value the claim capability declares. */
            values: readonly string[];
            /**
             * What a write to the claim capability that the battery's app
             * rejected tells PELS. `app_refuses_control`: the app refuses
             * control in its current setup and will refuse every claim (a
             * Sessy connected through its cloud login), so the battery owner
             * stops claiming it (`lib/battery/batteryControlOwner.ts`).
             * `unanswered`: no more than an unanswered setpoint, judged and
             * backed off like one.
             */
            rejection: HomeBatteryClaimRejection;
        };
        range: HomeBatterySetpointRange;
    }
    | { kind: 'app_actions' }
    | { kind: 'observe_only'; reason: HomeBatteryObserveOnlyReason };

/**
 * Whether PELS can drive a home battery now, in the words its Overview card,
 * device page, device list and Flow cards share:
 *
 * - `drivable`: a `setpoint` control surface PELS may claim.
 * - `watch_only`: a `setpoint` surface whose app refused PELS's claim for now
 *   (the battery control owner's `isWatchOnly`, a Sessy on its cloud login).
 * - `observe_only`: no setpoint surface (mode-only or on/off), or app actions
 *   the installed app does not offer: PELS reads the battery and never
 *   commands it.
 * - `needs_homey_api_key`: PELS drives it through its app's Flow action cards,
 *   which need the owner's Homey API key with Flow permission, and none that
 *   may run Flow actions is saved. PELS only watches it until one is.
 *
 * Only a `drivable` battery has a Power-limit control and a place in the
 * priority order that protects anything.
 */
export type HomeBatteryControlCapability =
  | 'drivable' | 'watch_only' | 'observe_only' | 'not_reporting' | 'needs_local_api'
  | 'controlled_through_local_device' | 'device_only' | 'needs_homey_api_key';

/**
 * Home-battery descriptor cluster. Present exactly on a device whose class key
 * is `battery`, so its presence IS the "is a home battery" test
 * (`isHomeBatterySnapshot`, `lib/device/transport/homeBatteryObservation.ts`).
 * Omitted from `DeviceDescriptor`, so a base-typed read is a compile error.
 */
export type HomeBatteryDescriptorFields = {
    homeBattery: { controlSurface: HomeBatteryControlSurface };
};

/**
 * Home-battery descriptor cluster as the OWNER seams carry it (transport stores
 * the snapshot). Owner code narrows through `isHomeBatterySnapshot`.
 */
export type HomeBatteryDescriptorProbe = {
    homeBattery?: HomeBatteryDescriptorFields['homeBattery'];
};

/** A home battery's own signed power reading: positive charging, negative discharging. */
export type HomeBatteryPowerObservation = { signedW: number; observedAtMs: number };

/** A home battery's own charge level (`measure_battery`), 0-100 %. Shown on its card; nothing decides on it. */
export type HomeBatteryLevelObservation = { percent: number; observedAtMs: number };

/**
 * The last value a home battery's claim capability reported. It is always read
 * off the claim capability of the same snapshot's `controlSurface`; the parse
 * drops it when a battery is reclassified onto another capability.
 */
export type HomeBatteryClaimObservation = { value: string; observedAtMs: number };

/**
 * Home-battery observations as the OWNER seams carry them (transport, observer
 * projection). Omitted from `ObservedDeviceState`; the planner input reads them
 * as the storage cluster (`lib/planInput/storageProjection.ts`) and the
 * executor's storage lane verifies setpoints against `batteryPower`.
 * `batteryPower` keeps the sign the device reported; `measuredPowerKw` is the
 * draw view of the same reading, 0 while the battery discharges.
 * `batteryClaim` is observed only for a battery whose control surface is
 * `setpoint`, once it reports a value. `batteryLevel` is for display only: no
 * PELS decision reads a battery's level (owner ruling, 2026-10-05).
 */
export type HomeBatteryObservedProbe = {
    batteryPower?: HomeBatteryPowerObservation;
    batteryClaim?: HomeBatteryClaimObservation;
    batteryLevel?: HomeBatteryLevelObservation;
};

/** Native device telemetry for comparing a relay command to the electrical result. */
export type NativeRelayMeter = {
    watts?: { value: number; atMs: number; sourceDated: boolean };
    energy?: { kwh: number; atMs: number };
};

/** Observer-maintained value after transport has projected every observed cluster. */
export type ProjectedObservedDeviceState = ObservedDeviceState
    & { nativeRelayMeter?: NativeRelayMeter }
    & { inverterObservation?: import('./inverterControl.js').InverterObservation }
    & ChargerPhaseCurrentsObservedProbe
    & EvObservedProbe
    & ThermostatModeObservedProbe
    & TemperatureObservedProbe
    & StateOfChargeObservedProbe
    & MeasuredPowerObservedProbe
    & ReportedStepObservedProbe
    & HomeBatteryObservedProbe
    & { steppedLoadProfile?: SteppedLoadProfile };

/**
 * Step-command / planning state the app-layer decorator
 * (`setup/appDeviceControlHelpers.decorateSnapshotWithDeviceControl`)
 * resolves for stepped-load devices and writes ON TOP of a
 * `TargetDeviceSnapshot` after transport produces it. These fields do NOT
 * originate in the transport-parsed snapshot; they are launders into the
 * planner via `toPlanDevice` (which independently declares them on
 * `PlanInputDevice`) and read by the settings-UI off the decorated carrier.
 * Kept separate from `TargetDeviceSnapshot` so the raw observed-snapshot type
 * carries no decoration the transport pipeline never writes.
 */
export type SteppedLoadDecoration = {
    /**
     * Producer-resolved command-authority override. Raw temperature targets
     * remain on the snapshot for observation, but PELS may issue binary
     * commands only while this marker is present.
     */
    temperatureControlDisabled?: true;
    selectedStepId?: string;
    planningPowerKw?: number;
    desiredStepId?: string;
    previousStepId?: string;
    lastStepCommandIssuedAt?: number;
    nextStepCommandRetryAtMs?: number;
    stepCommandStatus?: SteppedLoadCommandStatus;
    /** The step the device's last level command asked for, when the device refused it. */
    refusedStepId?: string;
};

/**
 * The decoration carrier: a transport snapshot with the app-layer
 * step-command/planning decoration applied. Returned by the decorator and
 * consumed by the planner producer + settings-UI. Lives here in contracts so
 * the settings-UI (which imports only from `packages/contracts`) can type the
 * decorated device list it receives.
 *
 * Intersects the stepped-descriptor + reported-step probes because the decorator
 * (`decorateSnapshotWithDeviceControl`) is the OWNER seam that re-resolves the
 * effective `steppedLoadProfile` and writes it (with `reportedStepId`) onto the
 * carrier — the base type omits those fields. Consumers (flowCards, settings-UI)
 * narrow through `isSteppedLoadSnapshot`; the probes are all-optional, so they
 * widen the carrier without changing its runtime shape.
 */
/**
 * Applied by the settings-UI devices composer, not by transport: the association
 * is resolved from live probe state at read time (see `AssociatedCarSnapshot`),
 * so it decorates the payload rather than living on the device snapshot.
 */
export type AssociatedCarDecoration = {
    carConfirmation?: CarConfirmation;
    associatedCar?: AssociatedCarSnapshot;
};

export type DecoratedDeviceSnapshot = TargetDeviceSnapshot & SteppedLoadDecoration
    & SteppedLoadDescriptorProbe & ReportedStepObservedProbe & AssociatedCarDecoration
    & MeasuredPowerObservedProbe;

/**
 * A device as a consumer that asks about its IDENTITY and CONFIG sees it —
 * surface 2 of the observer/transport split
 * (`notes/state-management/snapshot-decomposition.md`), which the split's staging
 * needed and never named.
 *
 * Descriptor fields never fresher-wins merge, which is the split's own
 * discriminator: they answer "what is this device and how is it set up", not
 * "what is it doing now". A caller holding this cannot read `currentOn`,
 * `temperature`, `stateOfCharge`, `measuredPowerKw` or any other observation —
 * those come from the observer, resolved, through their own named reads.
 *
 * Carries the stepped-descriptor probe because that cluster IS descriptor
 * (`steppedLoadProfile` is the kind discriminant; `targetPowerConfig` rides with
 * it), and the predicates that select devices for a Flow card read exactly those.
 *
 * The narrowing is DECLARATIVE: the objects served still physically carry the
 * observed fields, because they are the transport's snapshot. What changes is
 * that a consumer typed to this cannot reach them — which is what lets
 * `getSnapshot()` eventually be sealed inside transport (stage 7), since most of
 * its external callers only ever wanted this.
 */
export type DeviceDescriptorRead = DeviceDescriptor & SteppedLoadDescriptorProbe;

export type SettingsUiLogLevel = 'info' | 'warn' | 'error';

/**
 * What the settings page saw around a Homey API call that failed for good, so a
 * report can tell a phone, network or WebView gap from an app that did not
 * answer. Times are milliseconds; `failedAt` is the page's clock. An absent
 * `sinceVisibleMs` means the page has been visible since it loaded; an absent
 * `sinceApiSuccessMs` means no call had succeeded yet; an absent `online` means
 * the WebView does not report it.
 */
export type SettingsUiCallFailure = {
    method: string;
    uri: string;
    attempts: number;
    elapsedMs: number;
    lastAttemptMs: number;
    failedAt: number;
    pageAgeMs: number;
    visibility: 'visible' | 'hidden';
    sinceVisibleMs?: number;
    online?: boolean;
    sinceApiSuccessMs?: number;
};

export type SettingsUiLogEntry = {
    level: SettingsUiLogLevel;
    message: string;
    detail?: string;
    context?: string;
    failure?: SettingsUiCallFailure;
    timestamp: number;
};

/**
 * Who may start a managed device. `'unrestricted'` is the default and what every
 * device did before the `device_start_policies` key existed; `'pels_only'` gives
 * the device a standing OFF baseline that only PELS lifts.
 *
 * Declared here because the planner input and the settings UI both need the
 * type; the read/write POLICY lives with the key's owner,
 * `packages/shared-domain/src/settings/deviceStartPolicy.ts`, so the runtime and
 * the settings UI can never disagree on what a junk value means.
 */
export type DeviceStartPolicy = 'unrestricted' | 'pels_only';
