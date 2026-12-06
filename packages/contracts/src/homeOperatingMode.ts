/** Main's selected control basis. A generation identifies one owner's choice across restarts. */
export type HomeOperatingMode = 'metered' | 'price_only';

export type HomeOperatingModeState = {
  readonly mode: HomeOperatingMode;
  readonly generation: number;
};

export type MeteredHandoffRefusal =
  | 'metered_load_limited' | 'metered_command_pending' | 'live_metered_plan_required' | 'solar_control_active';
