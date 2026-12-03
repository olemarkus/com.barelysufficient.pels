/** Public access status; the saved Homey credential never leaves its owner. */
export type ChargingAccessStatus = {
  configured: boolean;
  state: 'not_configured' | 'not_checked' | 'ready' | 'permission_denied' | 'unavailable';
};

export const CHARGING_ACCESS_PATH = '/ui_charging_access';
export const CHARGING_ACCESS_CHECK_PATH = '/ui_charging_access/check';

/**
 * Built-in control is always selected and reads `built_in`; `flow` remains only
 * as the route in effect while a Flow sets the same current. Saving a setup
 * records `confirmation`, the owner's scope consent.
 */
export type ChargingCurrentMethod = 'flow' | 'built_in';
export type ChargingCurrentSetup = {
  method: ChargingCurrentMethod;
  confirmation: 'none' | 'vehicle' | 'single_charger';
};
export type ChargingCurrentRead = {
  deviceId: string;
  name: string;
  setup: ChargingCurrentSetup;
  capabilityWritable: boolean;
  /** Whether built-in current control can use an app action through Homey access. */
  supportsAppAction: boolean;
  /** The route in effect runs the charger app’s action with the saved Homey API key. */
  usesHomeyApiKey: boolean;
  scope: 'installation' | 'vehicle' | 'charger';
  /** A shared installation where built-in current is not available through this charger. */
  sharedInstallation: boolean;
  /** Shared-installation members that must opt into task-only starting before PELS can set the current. */
  sharedInstallationStartPolicyRequiredBy?: { id: string; name: string }[];
  /** The shared installation PELS operates as one load, where a single charger sets the current. */
  chargingInstallation?: { role: 'main' | 'secondary'; mainName: string; automaticWatts: boolean };
  flowCheck: 'clear' | 'conflict' | 'unavailable';
  flowNames: string[];
  /**
   * The route in effect: `built_in` while PELS sets the current, otherwise
   * `flow`: a Flow sets it, or setup (key, scope consent, app update) is unfinished.
   */
  currentRoute: ChargingCurrentMethod;
  /**
   * A companion device the vehicle's app offers that would make PELS's control
   * more reliable and that the owner has not paired: `vehicle_location`, the
   * car's position, without which PELS cannot tell a home session from an AC
   * charger elsewhere. `none` for every other device.
   */
  missingCompanion: ChargingMissingCompanion;
};
export type ChargingMissingCompanion = 'none' | 'vehicle_location';
export const CHARGING_CURRENT_PATH = '/ui_charging_current';
