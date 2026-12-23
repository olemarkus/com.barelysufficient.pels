/** Standard Homey solar production cap. Resolved by the device owner. */
export type InverterControlBinding = {
  maxW: number;
  stepW: number;
} & ({ mode: 'direct' } | { mode: 'switchable'; modeValues: readonly string[] });

/**
 * An inverter PELS limits in watts. A retained binding authorizes hand-back,
 * never another production cap.
 */
export type InverterWattSurface = InverterControlBinding & {
  kind: 'watts';
  authority: 'limit_and_release' | 'release_only';
};

/**
 * An inverter whose own app holds export at zero. PELS only switches that mode;
 * the inverter follows its meter itself.
 */
export type InverterZeroExportSurface = {
  kind: 'zero_export';
  /**
   * `reported`: the inverter reports the setting the mode replaces, which
   * confirms each command and shows an outside change. `accepted_command`: it
   * reports nothing, so an accepted command is the confirmation, and the mode
   * can end unseen, so PELS sends it again every `renewEveryMs`.
   */
  confirmation: { kind: 'reported' } | { kind: 'accepted_command'; renewEveryMs: number };
};

export type InverterControlSurface = InverterWattSurface | InverterZeroExportSurface;

/** What puts the setting from before zero export back, saved before the first command. */
export type ZeroExportRestore =
  /** The app's own off action restores it. */
  | { kind: 'app' }
  /** PELS writes the export limit back. */
  | { kind: 'export_limit'; limitW: number };

/** The export setting as the integration reads it. */
export type ZeroExportSetting =
  /** Zero export is off and PELS can put this setting back. */
  | { kind: 'restorable'; restore: ZeroExportRestore }
  | { kind: 'zero_export' }
  /** Another limit applies, from the owner or the grid operator. PELS leaves it alone. */
  | { kind: 'other_limit' };

export type InverterZeroExportObservation = {
  kind: 'zero_export';
  setting: ZeroExportSetting;
  observedAtMs: number;
};

/** Independently dated reports; a successful command never updates these. */
export type InverterWattObservation = {
  kind: 'watts';
  production: { value: number; observedAtMs: number };
  limit: { value: number; observedAtMs: number };
  mode: { kind: 'direct' }
    | { kind: 'controlled' | 'autonomous'; value: string; observedAtMs: number };
};

export type InverterObservation = InverterWattObservation | InverterZeroExportObservation;

/** What an inverter's own app still needs before PELS can switch its zero export. */
export type InverterSetupNeed = 'none' | 'homey_api_key' | 'flow_permission' | 'app_action';

/** One inverter the owner can turn on for negative export prices. */
export type InverterControlOption = {
  id: string;
  name: string;
  /** Its commands run on the owner's Homey API key. */
  usesHomeyApiKey: boolean;
  setupNeed: InverterSetupNeed;
};

