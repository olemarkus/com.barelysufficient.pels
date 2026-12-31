export const qs = (selector: string) => document.querySelector(selector) as HTMLElement;

// Minimal structural types for Material Web 3 elements used in the settings UI.
// We keep them narrow to what the device detail handlers actually touch
// (value/selected/disabled) so callers don't depend on Lit / @material/web
// internals.
export type MdSwitchElement = HTMLElement & {
  selected: boolean;
  disabled: boolean;
};

export type MdFilledTextFieldElement = HTMLElement & {
  value: string;
  label: string;
  readonly validity: ValidityState;
  reportValidity(): boolean;
  setCustomValidity(message: string): void;
  disabled: boolean;
  min: string;
  max: string;
};

export type MdFilledSelectElement = HTMLElement & {
  value: string;
  disabled: boolean;
  /** Whether the select's menu is currently open (md-select property). */
  open: boolean;
};


export type MdButtonElement = HTMLElement & {
  disabled: boolean;
};

export type MdTabsElement = HTMLElement & {
  activeTabIndex: number;
};

export type MdTabElement = HTMLElement & {
  active: boolean;
  selected: boolean;
};

export type MdTabListEntry = {
  tabList: MdTabsElement;
  tabs: HTMLElement[];
};

export const toastEl = qs('#toast');
export const deviceCardList = document.querySelector<HTMLElement>('#device-card-list');
export const emptyState = qs('#empty-state');
export const noHomeyDevices = qs('#no-homey-devices');
export const missingDeviceCard = qs('#missing-device-card');
export const refreshButton = document.querySelector('#refresh-button') as MdButtonElement;
export const powerList = qs('#power-list');
export const powerEmpty = qs('#power-empty');
export const powerWeekPrev = document.querySelector('#power-week-prev') as MdButtonElement;
export const powerWeekNext = document.querySelector('#power-week-next') as MdButtonElement;
export const powerWeekLabel = qs('#power-week-label');
export const powerWeekReadout = document.getElementById('power-week-readout');
export const dailyList = qs('#daily-list');
export const dailyEmpty = qs('#daily-empty');
export const dailyHistoryReadout = document.getElementById('daily-history-readout');
export const usageToday = qs('#usage-today');
export const usageWeek = qs('#usage-week');
export const usageMonth = qs('#usage-month');
export const usageWeekdayAvg = qs('#usage-weekday-avg');
export const usageWeekendAvg = qs('#usage-weekend-avg');
export const hourlyPattern = qs('#hourly-pattern');
export const hourlyPatternMeta = qs('#hourly-pattern-meta');
export const hourlyPatternReadout = document.getElementById('hourly-pattern-readout');
export const usageDayTitle = qs('#usage-day-title');
export const usageDayLabel = qs('#usage-day-label');
export const usageDayStatusPill = qs('#usage-day-status-pill');
export const usageDayTotal = qs('#usage-day-total');
export const usageDayPeak = qs('#usage-day-peak');
export const usageDayOverCap = qs('#usage-day-over-cap');
export const usageDayChart = qs('#usage-day-chart');
export const usageDayBars = qs('#usage-day-bars');
export const usageDayLabels = qs('#usage-day-labels');
export const usageDayEmpty = qs('#usage-day-empty');
export const usageDayMeta = qs('#usage-day-meta');
export const usageDayReadout = document.getElementById('usage-day-readout');
export const usageHero = document.getElementById('usage-hero');
export const usageHeroHeadline = document.getElementById('usage-hero-headline');
export const usageHeroComparison = document.getElementById('usage-hero-comparison');
export const usageHeroSolar = document.getElementById('usage-hero-solar');
export const usageHeroDelta = document.getElementById('usage-hero-delta');
export const usageHeroProjection = document.getElementById('usage-hero-projection');
export const tabs = Array.from(document.querySelectorAll<HTMLElement>('.tab'));
export const tabListEntries: MdTabListEntry[] = Array
  .from(document.querySelectorAll<MdTabsElement>('md-tabs.tabs'))
  .map((tabList) => ({
    tabList,
    tabs: Array.from(tabList.querySelectorAll<HTMLElement>('.tab')),
  }));
export const panels = Array.from(document.querySelectorAll<HTMLElement>('.panel'));
export const settingsGridImportEnabledInput = document.querySelector<MdSwitchElement>('#settings-grid-import-enabled');
export const settingsGridImportLimitInput = document.querySelector<MdFilledTextFieldElement>(
  '#settings-grid-import-limit',
);
export const settingsGridImportField = document.getElementById('settings-grid-import-field');
export const settingsGridImportHint = document.getElementById('settings-grid-import-hint');
export const settingsMainFuseEnabledInput = document.querySelector<MdSwitchElement>('#settings-main-fuse-enabled');
export const settingsMainFuseFields = document.getElementById('settings-main-fuse-fields');
export const settingsMainFuseSupplySelect = document.querySelector<MdFilledSelectElement>('#settings-main-fuse-supply');
export const settingsMainFuseAmpsInput = document.querySelector<MdFilledTextFieldElement>('#settings-main-fuse-amps');
export const settingsMainFuseHint = document.getElementById('settings-main-fuse-hint');
export const settingsMainFuseUnitSelect = document.querySelector<MdFilledSelectElement>('#settings-main-fuse-unit');
export const settingsMainFuseUnitSegmented = document.getElementById('settings-main-fuse-unit-segmented');
export const settingsMainFuseSizeLabel = document.getElementById('settings-main-fuse-amps-label');
export const settingsMainFuseKvaSelect = document.querySelector<MdFilledSelectElement>('#settings-main-fuse-kva');
export const settingsCapacityEnabledInput = document.querySelector<MdSwitchElement>('#settings-capacity-enabled');
export const settingsCapacityFields = document.getElementById('settings-capacity-fields');
export const settingsLimitsForm = document.querySelector<HTMLFormElement>('#settings-limits-form');
export const settingsCapacityLimitInput = document.querySelector<MdFilledTextFieldElement>(
  '#settings-capacity-limit',
);
export const settingsCapacityMarginInput = document.querySelector<MdFilledTextFieldElement>(
  '#settings-capacity-margin',
);
export const settingsCapacityPeriodSelect = document.querySelector<MdFilledSelectElement>(
  '#settings-capacity-period',
);
export const settingsCapacityChoice = document.getElementById('settings-capacity-choice');
export const settingsCapacityChoiceText = document.getElementById('settings-capacity-choice-text');
export const settingsCapacityKeepButton = document.getElementById('settings-capacity-keep');
export const settingsCapacityReactionHint = document.querySelector<HTMLElement>(
  '#settings-capacity-reaction',
);
export const settingsCapacityReactionLabel = document.getElementById('settings-capacity-reaction-label');
export const settingsCapacityReactionNote = document.getElementById('settings-capacity-reaction-note');
export const settingsCapacityMonthlyPeak = document.querySelector<HTMLElement>(
  '#settings-capacity-monthly-peak',
);
export const settingsCapacityMonthlyPeakValue = document.querySelector<HTMLElement>(
  '#settings-capacity-monthly-peak-value',
);
export const settingsCapacityMonthlyPeakState = document.getElementById('settings-capacity-monthly-peak-state');
export const settingsCapacityMonthlyPeakNote = document.querySelector<HTMLElement>(
  '#settings-capacity-monthly-peak-note',
);
export const settingsCapacityFollowMonthPeakRow = document.getElementById('settings-capacity-follow-month-peak-row');
export const settingsCapacityFollowMonthPeakInput = document.querySelector<MdSwitchElement>(
  '#settings-capacity-follow-month-peak',
);
export const settingsCapacityMarginAlert = document.querySelector<HTMLElement>(
  '#settings-capacity-margin-alert',
);
/**
 * The select's placeholder while no source has been chosen (`index.html`).
 * Unset runs as Flow, but showing "Flow card" there made the choice look made,
 * and picking the option already on screen fired no change, so Flow could not
 * be saved. A persisted source paints over it; it is never posted.
 */
export const POWER_SOURCE_NOT_SET_VALUE = '__pels_power_source_unset__';
export const settingsPowerSourceSelect = document.querySelector<MdFilledSelectElement>(
  '#settings-power-source',
);
export const settingsHomeyEnergyMeterField = document.querySelector<HTMLElement>(
  '#settings-homey-energy-meter-field',
);
export const settingsHomeyEnergyMeterSelect = document.querySelector<MdFilledSelectElement>(
  '#settings-homey-energy-meter',
);
export const settingsHomeyEnergyMeterRetry = document.querySelector<MdButtonElement>(
  '#settings-homey-energy-meter-retry',
);
export const settingsHomeyEnergyMeterHint = document.querySelector<HTMLElement>(
  '#settings-homey-energy-meter-hint',
);
export const settingsSimulationModeInput = document.querySelector<MdSwitchElement>(
  '#settings-simulation-mode',
);
export const dryRunBanner = qs('#dry-run-banner');
export const dryRunBannerText = document.querySelector<HTMLElement>('#dry-run-banner-text');
export const simulationDisableButton = document.querySelector<MdButtonElement>('#simulation-disable-button');
export const simulationHomeScopeNote = document.querySelector<HTMLElement>('#simulation-home-scope-note');
export const staleDataBanner = qs('#stale-data-banner');
export const staleDataBannerText = qs('#stale-data-text');
export const staleDataBannerAction = document.querySelector<MdButtonElement>('#stale-data-action');
export const resetStatsButton = document.querySelector('#reset-stats-button') as MdButtonElement;
export const modeSelect = document.querySelector('#mode-select') as MdFilledSelectElement;
export const modeNewInput = document.querySelector('#mode-new') as MdFilledTextFieldElement;
export const addModeButton = document.querySelector('#add-mode-button') as MdButtonElement;
export const deleteModeButton = document.querySelector('#delete-mode-button') as MdButtonElement;
export const renameModeButton = document.querySelector('#rename-mode-button') as MdButtonElement;
export const modeNameEditor = document.querySelector<HTMLElement>('#mode-name-editor');
export const modeNameConfirm = document.querySelector<MdButtonElement>('#mode-name-confirm');
export const modeNameCancel = document.querySelector<MdButtonElement>('#mode-name-cancel');
export const modeDeleteDialog = document.querySelector<
  HTMLElement & { open: boolean; returnValue: string; show: () => void; close: (value?: string) => void }
>('#mode-delete-dialog');
export const modeDeleteMessage = document.querySelector<HTMLElement>('#mode-delete-message');
export const priorityForm = document.querySelector('#priority-form') as HTMLFormElement;
export const priorityList = qs('#priority-list');
export const priorityEmpty = qs('#priority-empty');
export const priorityBatteryNote = document.getElementById('priority-battery-note');

export const electricityPricesSurface = document.querySelector('#electricity-prices-surface') as HTMLElement;
export const priceAwareDevicesSurface = document.querySelector('#price-aware-devices-surface') as HTMLElement;
export const advancedDeviceSelect = document.querySelector('#advanced-device-select') as MdFilledSelectElement;
export const advancedDeviceLoadError = document.querySelector('#advanced-device-load-error') as HTMLElement;
export const advancedDeviceClearButton = document.querySelector('#advanced-device-clear') as MdButtonElement;
export const advancedDeviceClearMissingButton = document.querySelector(
  '#advanced-device-clear-missing',
) as MdButtonElement;
export const advancedApiDeviceSelect = document.querySelector('#advanced-api-device-select') as MdFilledSelectElement;
export const advancedApiDeviceRefreshButton = document.querySelector(
  '#advanced-api-device-refresh',
) as MdButtonElement;
export const advancedApiDeviceLogButton = document.querySelector('#advanced-api-device-log') as MdButtonElement;

export const deviceDetailOverlay = qs('#device-detail-overlay');
export const deviceDetailTitle = qs('#device-detail-title');
export const deviceDetailClose = qs('#device-detail-close') as MdButtonElement;
export const deviceDetailNativeWiringRow = qs('#device-detail-native-wiring-row');
export const deviceDetailNativeWiring = document.querySelector('#device-detail-native-wiring') as MdSwitchElement;
export const deviceDetailSetupDisclosure = document.querySelector<HTMLDetailsElement>(
  '#device-detail-setup-disclosure',
);
export const deviceDetailFlowConflictNotice = qs('#device-detail-flow-conflict-notice');
export const deviceDetailFlowConflictTitle = qs('#device-detail-flow-conflict-title');
export const deviceDetailControlContestNotice = qs('#device-detail-control-contest-notice');
export const deviceDetailControlContestTitle = qs('#device-detail-control-contest-title');
export const deviceDetailControlContestBody = qs('#device-detail-control-contest-body');
export const deviceDetailFlowConflictBody = qs('#device-detail-flow-conflict-body');
export const deviceDetailFlowConflictCheck = document.querySelector(
  '#device-detail-flow-conflict-check',
) as MdButtonElement;
export const deviceDetailManaged = document.querySelector('#device-detail-managed') as MdSwitchElement;
export const deviceDetailControllable = document.querySelector('#device-detail-controllable') as MdSwitchElement;
export const deviceDetailPriceOpt = document.querySelector('#device-detail-price-opt') as MdSwitchElement;
export const deviceDetailBudgetExempt = document.querySelector('#device-detail-budget-exempt') as MdSwitchElement;
export const deviceDetailSocRow = qs('#device-detail-soc-row');
export const deviceDetailSocValue = qs('#device-detail-soc-value');
export const deviceDetailSocUpdated = qs('#device-detail-soc-updated');
export const deviceDetailControlModelRow = qs('#device-detail-control-model-row');
export const deviceDetailControlModel = document.querySelector('#device-detail-control-model') as MdFilledSelectElement;
export const deviceDetailControlModelLabel = document.getElementById('device-detail-control-model-label');
export const deviceDetailExpectedPowerRow = qs('#device-detail-expected-power-row');
export const deviceDetailExpectedPower = document.querySelector(
  '#device-detail-expected-power',
) as MdFilledTextFieldElement;
export const deviceDetailExpectedPowerSource = qs('#device-detail-expected-power-source');
export const deviceDetailModesSection = qs('#device-detail-modes-section');
export const deviceDetailModes = qs('#device-detail-modes');
export const deviceDetailDeltaSection = qs('#device-detail-delta-section');
export const deviceDetailDeltaGateHint = qs('#device-detail-delta-gate-hint');
export const deviceDetailDeltaFields = qs('#device-detail-delta-fields');
export const deviceDetailSurplusGateHint = qs('#device-detail-surplus-gate-hint');
export const deviceDetailSurplusTemperature = qs('#device-detail-surplus-temperature');
export const deviceDetailSurplusFields = qs('#device-detail-surplus-fields');
export const deviceDetailCheapDelta = document.querySelector('#device-detail-cheap-delta') as MdFilledTextFieldElement;
export const deviceDetailExpensiveDelta = document.querySelector(
  '#device-detail-expensive-delta',
) as MdFilledTextFieldElement;
export const deviceDetailSurplusSection = qs('#device-detail-surplus-section');
export const deviceDetailPriceOptRow = qs('#device-detail-price-opt-row');
export const deviceDetailSurplusOptRow = qs('#device-detail-surplus-opt-row');
export const deviceDetailSurplusOpt = document.querySelector('#device-detail-surplus-opt') as MdSwitchElement;
export const deviceDetailSurplusDelta = document.querySelector(
  '#device-detail-surplus-delta',
) as MdFilledTextFieldElement;
export const deviceDetailDumpLoadRow = qs('#device-detail-dump-load-row');
export const deviceDetailDumpLoadOpt = document.querySelector('#device-detail-dump-load-opt') as MdSwitchElement;
export const deviceDetailDumpLoadPowerLimitHint = qs('#device-detail-dump-load-power-limit-hint');
export const deviceDetailSurplusTrackRow = qs('#device-detail-surplus-track-row');
export const deviceDetailSolarPendingHint = qs('#device-detail-solar-pending-hint');
export const deviceDetailSurplusTrackOpt = document.querySelector(
  '#device-detail-surplus-track-opt',
) as MdSwitchElement;
export const deviceDetailSurplusTrackLabel = qs('#device-detail-surplus-track-label');
export const deviceDetailSurplusTrackSmartTaskNote = qs('#device-detail-surplus-track-smart-task-note');
export const deviceDetailSurplusTrackHint = qs('#device-detail-surplus-track-hint');
export const deviceDetailSurplusTrackPowerLimitHint
  = qs('#device-detail-surplus-track-power-limit-hint');
export const deviceDetailSurplusGridRow = qs('#device-detail-surplus-grid-row');
export const deviceDetailSurplusGridOpt = document.querySelector(
  '#device-detail-surplus-grid-opt',
) as MdSwitchElement;
export const deviceDetailSurplusGridLabel = qs('#device-detail-surplus-grid-label');
export const deviceDetailSurplusGridHint = qs('#device-detail-surplus-grid-hint');
export const deviceDetailSurplusGridUnreadableHint = qs('#device-detail-surplus-grid-unreadable-hint');
export const deviceDetailShedAction = document.querySelector('#device-detail-overshoot') as MdFilledSelectElement;
export const deviceDetailShedSegmented = qs('#device-detail-overshoot-segmented');
export const deviceDetailShedSegmentedLabel = qs('#device-detail-overshoot-segmented-label');
export const deviceDetailShedStatement = qs('#device-detail-shed-statement');
export const deviceDetailShedHint = qs('#device-detail-shed-hint');
export const deviceDetailShedTempRow = qs('#device-detail-overshoot-temp-row');
export const deviceDetailShedTemp = document.querySelector(
  '#device-detail-overshoot-temp',
) as MdFilledTextFieldElement;
export const deviceDetailShedTempLabel = document.getElementById('device-detail-overshoot-temp-label');
export const deviceDetailShedTempHint = qs('#device-detail-overshoot-temp-hint');
export const deviceDetailShedCoolingTempRow = qs('#device-detail-overshoot-cooling-temp-row');
export const deviceDetailShedCoolingTempHint = qs('#device-detail-overshoot-cooling-temp-hint');
export const deviceDetailShedCoolingTemp = document.querySelector(
  '#device-detail-overshoot-cooling-temp',
) as MdFilledTextFieldElement;
export const deviceDetailShedStepRow = qs('#device-detail-overshoot-step-row');
export const deviceDetailShedStep = document.querySelector(
  '#device-detail-overshoot-step',
) as MdFilledSelectElement;
export const deviceDetailChargingSection = qs('#device-detail-charging-section');
export const deviceDetailSheddingSection = qs('#device-detail-shedding-section');
export const deviceDetailSteppedSection = qs('#device-detail-stepped-section');
export const deviceDetailSteppedHint = qs('#device-detail-stepped-hint');
export const deviceDetailSteppedIntro = qs('#device-detail-stepped-intro');
export const deviceDetailSteppedLockedNote = qs('#device-detail-stepped-locked-note');
export const deviceDetailSteppedHeader = qs('#device-detail-stepped-header');
export const deviceDetailSteppedClimbNote = qs('#device-detail-stepped-climb-note');
export const deviceDetailSteppedSteps = qs('#device-detail-stepped-steps');
export const deviceDetailTargetPowerConfig = qs('#device-detail-target-power-config');
export const deviceDetailTargetPowerFields = qs('#device-detail-target-power-fields');
export const deviceDetailTargetPowerMin = document.querySelector(
  '#device-detail-target-power-min',
) as MdFilledTextFieldElement;
export const deviceDetailTargetPowerMax = document.querySelector(
  '#device-detail-target-power-max',
) as MdFilledTextFieldElement;
export const deviceDetailTargetPowerStep = document.querySelector(
  '#device-detail-target-power-step',
) as MdFilledTextFieldElement;
export const deviceDetailTargetPowerExcludeMin = document.querySelector(
  '#device-detail-target-power-exclude-min',
) as MdFilledTextFieldElement;
export const deviceDetailTargetPowerExcludeMax = document.querySelector(
  '#device-detail-target-power-exclude-max',
) as MdFilledTextFieldElement;
export const deviceDetailTargetPowerSave = document.querySelector(
  '#device-detail-target-power-save',
) as MdButtonElement;
export const deviceDetailTargetPowerClear = document.querySelector(
  '#device-detail-target-power-clear',
) as MdButtonElement;
export const deviceDetailTemperatureBoost = qs('#device-detail-temperature-boost');
export const deviceDetailTemperatureBoostEnabled = document.querySelector(
  '#device-detail-temperature-boost-enabled',
) as MdSwitchElement;
export const deviceDetailTemperatureBoostBelowRow = qs('#device-detail-temperature-boost-below-row');
export const deviceDetailTemperatureBoostBelow = document.querySelector(
  '#device-detail-temperature-boost-below',
) as MdFilledTextFieldElement;
export const deviceDetailChargeTarget = qs('#device-detail-charge-target');
export const deviceDetailChargeTargetEnabled = document.querySelector(
  '#device-detail-charge-target-enabled',
) as MdSwitchElement;
export const deviceDetailChargeTargetPercent = document.querySelector(
  '#device-detail-charge-target-percent',
) as MdFilledTextFieldElement;
export const deviceDetailChargeTargetPercentRow = qs('#device-detail-charge-target-percent-row');
export const deviceDetailChargeTargetStatus = qs('#device-detail-charge-target-status');
export const deviceDetailChargeTargetUnknown = document.querySelector(
  '#device-detail-charge-target-unknown',
) as MdSwitchElement;
export const deviceDetailChargeTargetUnknownHint = qs('#device-detail-charge-target-unknown-hint');
export const deviceDetailEvBoost = qs('#device-detail-ev-boost');
export const deviceDetailEvBoostEnabled = document.querySelector(
  '#device-detail-ev-boost-enabled',
) as MdSwitchElement;
export const deviceDetailEvBoostBelow = document.querySelector(
  '#device-detail-ev-boost-below',
) as MdFilledTextFieldElement;
export const deviceDetailEvBoostBelowRow = qs('#device-detail-ev-boost-below-row');
export const deviceDetailEvBoostStatus = qs('#device-detail-ev-boost-status');
export const deviceDetailCarSection = qs('#device-detail-car-section');
export const deviceDetailCarIntro = qs('#device-detail-car-intro');
export const deviceDetailCarList = qs('#device-detail-car-list');
export const deviceDetailCarStatus = qs('#device-detail-car-status');
export const deviceDetailCarFlowNote = qs('#device-detail-car-flow-note');
export const deviceDetailSteppedAddStep = document.querySelector(
  '#device-detail-stepped-add-step',
) as MdButtonElement;
export const deviceDetailSteppedSave = document.querySelector(
  '#device-detail-stepped-save',
) as MdButtonElement;
export const deviceDetailSteppedReset = document.querySelector(
  '#device-detail-stepped-reset',
) as MdButtonElement;
export const deviceDetailDiagnosticsDisclosure = document.querySelector<HTMLDetailsElement>(
  '#device-detail-diagnostics-disclosure',
);
export const deviceDetailDiagnosticsStatus = qs('#device-detail-diagnostics-status');
export const deviceDetailDiagnosticsCards = qs('#device-detail-diagnostics-cards');
export const deviceDetailActivityLogDisclosure = document.querySelector<HTMLDetailsElement>(
  '#device-detail-activity-log-disclosure',
);
export const deviceDetailActivityLogBody = qs('#device-detail-activity-log-body');
