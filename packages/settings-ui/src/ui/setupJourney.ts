import {
  CAPACITY_TARIFF_DRAFT_CHANGED, CAPACITY_TARIFF_STATUS_CHANGED, hasBlockingTariffDraft, openPeakHoursTargetDraft,
  prepareTariffDraftForContinue,
} from './capacityTariffControls.ts';
import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';
import type { ContinuousBatteryPlanConfigs } from '../../../contracts/src/continuousBatteryPlan.ts';
import {
  markOptionalSetupVisit, optionalLimitsComeNext, optionalSwedishPricesComeNext,
  peakHoursComeNext, setupContinueLabel,
} from './setupOptionalVisits.ts';
import { initOperatingModeSettings } from './operatingModeSettings.ts';
import { isMainPriceOnly } from './operatingMode.ts';
import { getChosenWholeHomeMeterName, WHOLE_HOME_METER_CHANGED } from './homeyEnergyMeter.ts';
import { settingsCapacityLimitInput, settingsMainFuseEnabledInput, settingsPowerSourceSelect } from './dom.ts';
import { h, render } from 'preact';
import {
  CHARGING_SETUP_UPDATED, FINISH_CHARGING_SETUP, VEHICLE_CHARGING_SETUP_HINT, vehicleChargingConsentMissing,
} from './chargingSetupFacts.ts';
import { dispatchOpenDeviceDetail } from './cardActivation.ts';
import {
  hasOpenSmartTask, resolveHomeHasSolar, resolveSolarSurplusPending,
  resolveSolarSurplusPendingNote, state,
} from './state.ts';
import { supportsTemperatureControlDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import { showTab } from './tabNavigation.ts';
import { selectHomeScope, subscribeToHomeScope, getHomeScope } from './homeScope.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  readSetupReview, readSetupMarket, onSetupPathChange, notifySetupPathChange, readSetupLimitsInForce,
  isSetupDeviceLimitable,
} from './setupPathFacts.ts';
import { resolveSetupPriorityFraming, setupPriorityDetail, setupPriorityTitle } from './setupPriorityStep.ts';
import {
  isMainFuseMarket, nextSetupStep, resolveOptionalMainFuseOffer, type SetupStep, type SetupPath,
} from './setupPathModel.ts';
import {
  currentSetupJourney, setupSavePending, waitForSetupSaves, type SetupJourneyStep,
  acknowledgeSetupSaveFailures, TARIFF_DRAFT_ERROR,
} from './setupJourneyState.ts';
import {
  REVIEW_DEVICE_NO_JOB, SetupJourneyHeader, SetupReview, type SetupReviewDevice, type SetupJourneyHeaderProps,
  type SetupMainFuseOffer,
} from './views/SetupJourney.tsx';
import { renderDevices } from './devices.ts';
import { CHARGING_BREAKS_FACTS_UPDATED, loadChargingBreaksFacts } from './chargingBreaksRecommendation.ts';
import { refreshDevicesForUi } from './uiRefreshTasks.ts';
import { setEditingMode } from './modes.ts';
import { chargingPriorityGroup, orderModePriorityDevices, rankDisplayedModePriorities } from './modePriorityDisplay.ts';
import {
  loadCapacitySettings, loadStaleDataStatus, saveSimulationModeSettings, saveCapacityPeriodSettings,
  saveCapacityEnabledSettings,
} from './capacity.ts';
import { flushDebouncedSettingSaves } from './utils.ts';
import { offersPeakHoursSetup, resolveHardCapHeaderChoice } from './setupLimitsActions.ts';
import { turnOnMainFuse } from './mainFuseControls.ts';
import { resolveSolarSetupAction, retrySetupDeviceReads } from './setupDevices.ts';
import { getPowerReadModel } from './power.ts';
import { formatMeterReading, formatOptionalMainFuseDetail } from './setupPowerCopy.ts';
import { invalidateApiCache } from './homey.ts';
import {
  SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH, SETTINGS_UI_POWER_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import { loadDeferredObjectiveSettings, waitForDeferredObjectiveSettings } from './deferredObjectiveSettings.ts';
import { logSettingsError } from './logging.ts';
import {
  canStartFromPreview, loadFreshSetupPreview, loadSetupPreview, previewPrices, previewStatuses, priceJobPreviews,
  readReviewTarget, requireReviewedPricePeriod, reviewedPricePeriod, type SetupPreview,
} from './setupPreview.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { readSetupQuarterHourAdvice } from './setupQuarterHourAdvice.ts';
import { resolveSetupGoalChoices } from './setupGoals.ts';
import { setupGoalsHeaderDetail } from './setupGoalsRender.ts';
import { loadSetupIntent, readSetupIntent, SETUP_INTENT_CHANGED, SETUP_INTENT_LABELS } from './setupIntent.ts';
import { paintSetupIntentQuestion, saveAndContinueSetupIntent } from './setupIntentNavigation.ts';
import { followsPrices, readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import {
  acceptSetupBatteryPlans, countSetupBatteryPlansOn, describeSetupBatteryJob, loadSetupBatteryPlans,
  onSetupBatteryPlansChange, retrySetupBatteryPlans,
} from './setupBatteryPlan.ts';

let actionBusy = false;
let error: string | null = null;
let meterLine: string | null = null;
let setupPhaseLoad: SettingsUiPhaseLoad = { state: 'none' };
// Whether this visit has shown `Choose what PELS does`. Navigation, not
// completion: Continue offers the page once, then goes on to the review, so a
// step the page reopens (Prices, once a device follows them) does not lead
// back to it. Never persisted.
let goalsShown = false;
let prioritiesShown = false;
// The optional home limits offers appear once per visit.
// Whether this visit came from the simulation banner with setup unfinished.
// Only then is someone looking for the way out of simulation; guided setup
// itself keeps to its steps. Never persisted.
let simulationExitOffered = false;

const usesFlowMeter = (): boolean => settingsPowerSourceSelect?.value === 'flow';

const meterSummary = (): string | null => {
  const name = usesFlowMeter() ? 'Flow' : getChosenWholeHomeMeterName();
  return [name, meterLine].filter(Boolean).join(' · ') || null;
};
let preview: SetupPreview = { plan: null, prices: null, batteries: new Map() };
let liveReadGeneration = 0;

const PANEL_BY_STEP: Record<SetupJourneyStep, string> = {
  intent: 'setup-review', power: 'limits', devices: 'devices', hardCap: 'limits',
  prices: 'electricity-prices', goals: 'devices', priorities: 'modes', review: 'setup-review',
};

const currentStep = (): SetupJourneyStep | null => {
  const step = currentSetupJourney();
  return step && document.querySelector(`[data-panel="${PANEL_BY_STEP[step]}"]:not(.hidden)`) ? step : null;
};

const navigateStep = (step: SetupStep): void => {
  selectHomeScope(MAIN_HOME_ID);
  showTab(step.target.panel, step.id);
};

export const openSetupReview = (): void => {
  selectHomeScope(MAIN_HOME_ID);
  const path = readSetupReview();
  const next = path ? nextSetupStep(path) : undefined;
  simulationExitOffered = Boolean(next);
  if (optionalSwedishPricesComeNext(path, next)) showTab('electricity-prices', 'prices');
  else if (next) navigateStep(next);
  else if (peakHoursComeNext(path)) showTab('limits', 'hardCap');
  else showTab('setup-review', 'review');
};

const runAction = async (action: () => Promise<void>): Promise<void> => {
  if (actionBusy) return;
  actionBusy = true;
  error = null;
  paintJourney();
  try {
    await flushDebouncedSettingSaves();
    await waitForSetupSaves();
    await action();
  } catch (caught) {
    acknowledgeSetupSaveFailures();
    error = caught instanceof Error ? caught.message : 'Could not save your settings. Try again.';
  } finally {
    actionBusy = false;
    paintJourney();
  }
};

const openSetupGoals = (): void => { selectHomeScope(MAIN_HOME_ID); showTab('devices', 'goals'); };

// Once the required steps are done, optional choices come before the review.
const goalsComeNext = (): boolean => {
  if (goalsShown || isMainPriceOnly()) return false;
  const choices = resolveSetupGoalChoices();
  return choices.state === 'ready' && (choices.hasActions || choices.devices.some(({ battery }) => battery !== null));
};

const resolvePriorityFraming = () => resolveSetupPriorityFraming(readSetupLimitsInForce(), resolveHomeHasSolar());

const prioritiesComeNext = (): boolean => {
  if (isMainPriceOnly()) return false;
  const managed = readMainHomeManagedDevices();
  return !prioritiesShown && managed.state === 'ready' && managed.devices.length >= 2
    && resolvePriorityFraming() !== 'none';
};

const continueSetup = (): void => {
  void runAction(async () => {
    const review = readSetupReview();
    if (!review) throw new Error('Setup could not be read. Return to setup and try again.');
    prepareTariffDraftForContinue();
    if (currentStep() === 'priorities') prioritiesShown = true;
    const next = nextSetupStep(review);
    const beforePrices = next?.id === 'prices' && !review.pricesBeforeLimits;
    if (optionalSwedishPricesComeNext(review, next)) showTab('electricity-prices', 'prices');
    else if ((!next || beforePrices) && optionalLimitsComeNext(review, currentStep())) showTab('limits', 'hardCap');
    else if (next) navigateStep(next);
    else if (goalsComeNext()) openSetupGoals();
    else if (prioritiesComeNext()) showTab('modes', 'priorities');
    else showTab('setup-review', 'review');
  });
};

const startManaging = (): void => {
  const priceOnly = isMainPriceOnly();
  const period = priceOnly ? reviewedPricePeriod(preview) : null;
  void runAction(async () => {
    await waitForDeferredObjectiveSettings();
    const review = readSetupReview();
    if (!review || nextSetupStep(review)) throw new Error('Complete the remaining setup steps first.');
    if (priceOnly !== isMainPriceOnly()) throw new Error('Home control changed. Review setup and try again.');
    const fresh = priceOnly ? await loadFreshSetupPreview() : null;
    if (fresh) preview = fresh;
    await saveSimulationModeSettings(false, fresh ? () => requireReviewedPricePeriod(period, fresh) : undefined);
    showTab('overview');
  });
};

// Power-limit control has something to act on while a limit is in force, and
// a battery's also while there is solar to store. Until the limits have been
// read it is named as saved.
const limitControlActs = (device: SettingsUiDeviceListItem): boolean => !isMainPriceOnly() && (
  readSetupLimitsInForce() !== false || (isHomeBatteryClassKey(device.deviceClass) && resolveHomeHasSolar())
);

const solarChargingSetupMissing = (deviceId: string): boolean => (
  state.priceOptimizationSettings[deviceId]?.surplusWilling === true && vehicleChargingConsentMissing(deviceId)
);

// What PELS will do with the device once it manages it: each saved control
// that has something to act on. Price-based control acts while PELS responds to
// prices, as Power-limit control does while a limit is in force.
const describeDeviceJobs = (device: SettingsUiDeviceListItem): string | null => {
  if (state.loadedModeHomeId !== MAIN_HOME_ID) return null;
  if (!isMainPriceOnly() && solarChargingSetupMissing(device.id)) return REVIEW_DEVICE_NO_JOB;
  const solar = isMainPriceOnly() ? null : resolveSolarSetupAction(device);
  const jobs = [
    supportsTemperatureControlDevice(device) ? 'Follows mode temperatures' : null,
    isSetupDeviceLimitable(device.id) && limitControlActs(device) ? 'Power-limit control on' : null,
    describeSetupBatteryJob(device, isSetupDeviceLimitable(device.id)),
    followsPrices(device) ? 'Price-based control on' : null,
    hasOpenSmartTask(device.id) ? 'Smart task set' : null,
    solar?.configured ? solar.label : null,
  ].filter((job): job is string => job !== null);
  return jobs.length > 0 ? jobs.join(' · ') : REVIEW_DEVICE_NO_JOB;
};

const readReviewDevices = (): SetupReviewDevice[] => {
  const managed = readMainHomeManagedDevices();
  if (managed.state !== 'ready') return [];
  const mode = state.loadedModeHomeId === MAIN_HOME_ID ? state.activeMode : null;
  const statuses = previewStatuses(preview);
  const ordered = mode === null ? managed.devices
    : orderModePriorityDevices(state.modePriorityCatalog, mode, managed.devices);
  return rankDisplayedModePriorities(ordered, chargingPriorityGroup)
    .map(({ item: device, rank }) => ({
      id: device.id,
      name: formatDisplayDeviceName(device.name),
      control: describeDeviceJobs(device),
      status: statuses.get(device.id) ?? null,
      ...(!isMainPriceOnly() && solarChargingSetupMissing(device.id) ? {
        setupAction: { label: FINISH_CHARGING_SETUP, focus: 'charging-control' as const,
          hint: VEHICLE_CHARGING_SETUP_HINT },
      } : {}),
      configuration: [
        ...(mode === null || isMainPriceOnly() ? [] : [`Priority ${rank}`]),
        ...readReviewTarget(device, mode),
      ],
    }));
};

// Solar control on its way: the review and `Choose what PELS does` say so.
const solarPending = (): boolean => !isMainPriceOnly() && resolveSolarSurplusPending();

const resolveReviewSolarNote = (devices: readonly SetupReviewDevice[]): string | null => (
  solarPending() && !devices.some((device) => state.priceOptimizationSettings[device.id]?.surplusWilling)
    ? resolveSolarSurplusPendingNote(usesFlowMeter()) : null
);

const paintReview = (): void => {
  const root = document.getElementById('setup-review-root');
  if (!root) return;
  const path = readSetupReview();
  const devices = readReviewDevices();
  const goals = resolveSetupGoalChoices();
  const intent = readSetupIntent();
  const retryAvailable = state.devicesReadState === 'unavailable'
    || state.deferredObjectiveSettingsReadState === 'unavailable';
  render(h(SetupReview, {
    path,
    devices,
    intentLabel: intent === null || intent === 'general' ? undefined : SETUP_INTENT_LABELS[intent],
    activeMode: state.loadedModeHomeId === MAIN_HOME_ID ? state.activeMode : null,
    meterSummary: meterSummary(),
    pricePreview: previewPrices(preview.prices, Date.now()),
    previewPending: Boolean(path?.priceOnly) && !canStartFromPreview(preview),
    waitingDevices: [...priceJobPreviews(preview).values()].some(({ ready }) => !ready),
    busy: actionBusy || setupSavePending(),
    error,
    solarNote: resolveReviewSolarNote(devices),
    onRetry: retryAvailable ? () => { void runAction(retrySetupReview); } : undefined,
    onStart: startManaging,
    onContinue: continueSetup,
    hasGoalActions: goals.state === 'ready' && goals.hasActions,
    onChooseGoals: goals.state === 'ready' && goals.devices.length > 0 ? openSetupGoals : null,
    onOpenDevice: dispatchOpenDeviceDetail,
  }), root);
};

const headerTitle = (step: SetupJourneyStep): string => {
  if (step === 'power') return 'Connect your meter';
  if (step === 'devices') return 'Choose one device to start';
  if (step === 'hardCap') return 'Confirm your limits';
  if (step === 'goals') return 'Choose what PELS does';
  if (step === 'priorities') return setupPriorityTitle(resolvePriorityFraming());
  return 'Confirm your price source';
};

const mountHeader = (panelId: string): HTMLElement | null => {
  const panel = document.querySelector<HTMLElement>(`[data-panel="${panelId}"]`);
  if (!panel) return null;
  let mount = panel.querySelector<HTMLElement>(':scope > .setup-journey-root');
  if (!mount) {
    mount = document.createElement('div');
    mount.className = 'setup-journey-root';
    panel.prepend(mount);
  }
  return mount;
};

const headerDetail = (step: SetupJourneyStep, fact: SetupStep | undefined): string | null => {
  if (step === 'power') {
    const reading = fact?.status === 'done' ? meterSummary() : null;
    return reading ?? fact?.detail ?? 'Reading meter settings…';
  }
  if (step === 'goals' && !fact) return setupGoalsHeaderDetail();
  if (step === 'priorities') {
    return setupPriorityDetail(resolvePriorityFraming(), state.activeMode, countSetupBatteryPlansOn());
  }
  if (step === 'devices') return fact?.status === 'done' ? fact.detail : null;
  return fact?.detail ?? null;
};

// The optional Main fuse visit. A tariff with peak hours keeps its own detail;
// the fuse offer is a line of its own below it. Its action goes once the form's
// switch is on: the size field is then where the owner finishes it.
const readMainFuseOffer = (step: SetupJourneyStep, path: SetupPath | null): SetupMainFuseOffer | null => {
  if (step !== 'hardCap' || !path?.offersMainFuse) return null;
  const lead = resolveOptionalMainFuseOffer(readSetupMarket(), path);
  const onSet = settingsMainFuseEnabledInput?.selected === true ? null : turnOnMainFuse;
  return { text: formatOptionalMainFuseDetail(lead, setupPhaseLoad, Date.now()), onSet };
};

// The plain optional visit says only its offer; beside peak hours or a limit the step's detail stays above it.
const mainFuseVisitDetail = (
  step: SetupJourneyStep, path: SetupPath | null, fact: SetupStep | undefined,
): string | null => (
  step === 'hardCap' && path?.offersMainFuse && !path.mainFuseOfferBesideLimit ? null : headerDetail(step, fact)
);

// Dutch and French households pay by connection or subscription size, so the
// open Limits step offers the way out its detail explains, in one tap. A new
// install there starts with Capacity limit off; this is for one from before that
// default, still running the built-in 10 kW. Here the switch moves only when the
// owner taps.
const offersCapacityOff = (step: SetupJourneyStep, fact: SetupStep | undefined): boolean => {
  if (step !== 'hardCap' || fact === undefined || fact.status === 'done') return false;
  return isMainFuseMarket(readSetupMarket());
};

// Optional choices are outside the four setup stages, so they show no count.
const headerProgress = (step: SetupJourneyStep, path: SetupPath | null): string | null => {
  if ((step === 'goals' && !path?.priceOnly) || step === 'priorities') return null;
  if (!path) return 'Loading…';
  const index = path.steps.findIndex((candidate) => candidate.id === step);
  return index < 0 ? null : `Step ${index + 1} of ${path.steps.length}`;
};

// Every step done and managing started: the after-setup suggestion opens
// `Choose what PELS does` on its own, with no journey around it.
const setupFinished = (path: SetupPath | null): boolean => (
  path !== null && !nextSetupStep(path) && !path.simulating
);

const continueLabel = (path: SetupPath | null): string => setupContinueLabel(
  path, path ? nextSetupStep(path) : undefined, currentStep(), goalsComeNext() || prioritiesComeNext(),
);

const simulationExitStep = (path: SetupPath | null): string | null => {
  if (!simulationExitOffered || !state.dryRun) return null;
  return path ? nextSetupStep(path)?.title ?? null : null;
};

const canContinueSetup = (step: SetupJourneyStep, fact: SetupStep | undefined): boolean => (
  (step === 'goals' && !fact) || step === 'priorities' || fact?.status === 'done' || fact?.status === 'unchecked'
);

const startPeakHoursSetup = (): void => {
  void runAction(async () => {
    if (currentStep() !== 'hardCap' || !offersPeakHoursSetup(readSetupReview())) return;
    await saveCapacityEnabledSettings(true);
    openPeakHoursTargetDraft();
  });
};

const readReviewBatterySetupAction = (step: SetupJourneyStep): (() => void) | undefined => {
  if (step !== 'devices') return undefined;
  const choices = resolveSetupGoalChoices();
  if (choices.state === 'ready' && choices.devices.some(({ battery }) => battery !== null)) return openSetupGoals;
  return undefined;
};

const readPeakHoursSetupAction = (step: SetupJourneyStep, path: SetupPath | null): (() => void) | null => (
  step === 'hardCap' && offersPeakHoursSetup(path) ? startPeakHoursSetup : null
);

const headerProps = (step: SetupJourneyStep, path: SetupPath | null): SetupJourneyHeaderProps => {
  const fact = path?.steps.find((candidate) => candidate.id === step);
  const market = readSetupMarket();
  const hardCapChoice = resolveHardCapHeaderChoice(step, fact, market);
  const peakHoursSetupAction = readPeakHoursSetupAction(step, path);
  const mainFuseOffer = readMainFuseOffer(step, path);
  return {
    onReviewBatterySetup: readReviewBatterySetupAction(step),
    title: headerTitle(step),
    progress: headerProgress(step, path),
    detail: hardCapChoice?.detail ?? mainFuseVisitDetail(step, path, fact),
    mainFuseOffer,
    busy: actionBusy || setupSavePending(),
    // The optional page never holds the journey back.
    canContinue: canContinueSetup(step, fact),
    error,
    meterHelp: step === 'goals' && solarPending() && usesFlowMeter(),
    fluviusHelp: step === 'power' && fact?.status !== 'done' && market.state === 'resolved' && market.country === 'BE',
    continueLabel: peakHoursSetupAction ? 'Continue' : continueLabel(path),
    journeyActions: step !== 'goals' || !setupFinished(path),
    onContinue: continueSetup,
    onCheckMeter: () => showTab('limits', 'power'),
    ...readSetupQuarterHourAdvice(step, paintJourney),
    onQuarterHour: () => { void runAction(() => saveCapacityPeriodSettings(15)); },
    simulationExitStep: simulationExitStep(path),
    onOpenSimulation: () => showTab('simulation'),
    capacityOffAction: offersCapacityOff(step, fact),
    onCapacityOff: () => { void runAction(() => saveCapacityEnabledSettings(false)); },
    onEnablePeakHours: peakHoursSetupAction,
    hardCapChoice,
  };
};

const paintJourney = (): void => {
  const step = currentStep();
  for (const panel of document.querySelectorAll<HTMLElement>('[data-setup-journey-panel]')) {
    delete panel.dataset.setupJourneyPanel;
  }
  for (const mount of document.querySelectorAll<HTMLElement>('.setup-journey-root')) mount.hidden = true;
  if (!step) return;
  if (step === 'review') { paintReview(); return; }
  if (step === 'intent') {
    paintSetupIntentQuestion(actionBusy || setupSavePending(), error, (intent) => {
      void runAction(() => saveAndContinueSetupIntent(intent));
    });
    return;
  }
  if (step === 'goals') goalsShown = true;
  if (step === 'priorities') {
    if (state.loadedModeHomeId === MAIN_HOME_ID) prioritiesShown = true;
    // A prior Modes visit may still show another mode until its reload lands.
    if (state.editingMode !== state.activeMode) setEditingMode(state.activeMode);
  }
  const root = mountHeader(PANEL_BY_STEP[step]);
  if (!root) return;
  const path = readSetupReview();
  markOptionalSetupVisit(step, path);
  root.hidden = false;
  root.parentElement!.dataset.setupJourneyPanel = step;
  render(h(SetupJourneyHeader, headerProps(step, path)), root);
};

const repaintJourney = (): void => {
  if (error === TARIFF_DRAFT_ERROR && !hasBlockingTariffDraft()) error = null;
  paintJourney();
  const step = currentStep();
  if (step === 'goals' || step === 'devices') renderDevices(state.latestDevices);
};

const refreshLivePreview = async (): Promise<void> => {
  const step = currentStep();
  if (!step || step === 'intent') return;
  const generation = ++liveReadGeneration;
  const [power, nextPreview] = await Promise.all([
    isMainPriceOnly() ? null : getPowerReadModel().catch(() => null),
    isMainPriceOnly() && step === 'review' ? loadFreshSetupPreview() : loadSetupPreview(),
  ]);
  if (generation !== liveReadGeneration || currentStep() !== step) return;
  setupPhaseLoad = power?.phaseLoad ?? { state: 'none' };
  const kw = power?.status.state === 'live' ? power.status.status.powerNowKw : null;
  meterLine = power?.readings.state === 'received' && isFiniteNumber(kw)
    ? formatMeterReading(kw, power.readings.lastPowerUpdateMs) : null;
  preview = nextPreview;
  paintJourney();
};

export const retrySetupPathReads = async (): Promise<void> => {
  const reads = [loadStaleDataStatus(), retrySetupBatteryPlans()];
  if (state.deferredObjectiveSettingsReadState === 'unavailable') {
    invalidateApiCache(SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH);
    reads.push(loadDeferredObjectiveSettings().catch((error) => (
      logSettingsError('Failed to reload the Smart Task roster', error, 'setup')
    )));
  }
  await Promise.all(reads);
};

const retrySetupReview = async (): Promise<void> => {
  if (state.devicesReadState === 'unavailable') retrySetupDeviceReads();
  await retrySetupPathReads();
};

export const initSetupJourney = (): void => {
  initOperatingModeSettings();
  settingsCapacityLimitInput?.addEventListener('input', () => {
    if (currentStep() === 'hardCap') paintJourney();
  });
  settingsMainFuseEnabledInput?.addEventListener('change', () => {
    if (currentStep() === 'hardCap') paintJourney();
  });
  document.addEventListener(CHARGING_SETUP_UPDATED, repaintJourney);
  document.addEventListener(WHOLE_HOME_METER_CHANGED, () => {
    setupPhaseLoad = { state: 'none' };
    paintJourney();
  });
  void loadSetupBatteryPlans();
  document.addEventListener(SETUP_INTENT_CHANGED, repaintJourney);
  void loadSetupIntent();
  document.addEventListener('pels:tab-shown', () => {
    error = null;
    setupPhaseLoad = { state: 'none' };
    const step = currentStep();
    if (step === 'review' && isMainPriceOnly()) preview = { plan: null, prices: null, batteries: new Map() };
    if (step === 'hardCap' && readSetupReview()?.offersMainFuse) invalidateApiCache(SETTINGS_UI_POWER_PATH);
    if (step) {
      selectHomeScope(MAIN_HOME_ID);
      window.scrollTo(0, 0);
      if (step === 'goals' || step === 'review') void loadSetupBatteryPlans();
      if (step === 'devices') void loadChargingBreaksFacts();
    } else {
      simulationExitOffered = false;
      acknowledgeSetupSaveFailures();
    }
    paintJourney();
    if (state.devicesLoaded) renderDevices(state.latestDevices);
    void refreshLivePreview();
  });
  // A save starting or ending, or a setup fact arriving, changes what the page
  // offers and whether its controls are busy, not only its header.
  document.addEventListener('pels:setup-save', repaintJourney);
  document.addEventListener(CAPACITY_TARIFF_DRAFT_CHANGED, repaintJourney);
  document.addEventListener(CAPACITY_TARIFF_STATUS_CHANGED, () => {
    if (currentStep() === 'hardCap') paintJourney();
  });
  document.addEventListener('pels:recommendations-updated', paintJourney);
  // Whether a charger's card offers "Avoid charging breaks" follows the prices.
  document.addEventListener('prices-updated', () => {
    if (currentStep() === 'devices') void loadChargingBreaksFacts();
  });
  document.addEventListener(CHARGING_BREAKS_FACTS_UPDATED, () => {
    if (currentStep() === 'devices') renderDevices(state.latestDevices);
  });
  document.addEventListener('modes-loaded', () => { notifySetupPathChange(); paintJourney(); });
  document.addEventListener('devices-updated', () => {
    void retrySetupBatteryPlans();
    paintJourney();
    notifySetupPathChange();
  });
  document.addEventListener('device-detail-closed', () => {
    if (currentStep() === 'goals') {
      refreshDevicesForUi();
      void loadSetupBatteryPlans();
    }
    if (state.devicesLoaded) renderDevices(state.latestDevices);
    paintJourney();
  });
  document.addEventListener('plan-updated', () => { void refreshLivePreview(); });
  // A task created from `Choose what PELS does` lands after the page is back,
  // and a task can open the Prices step: the cards and the header both repaint.
  document.addEventListener('deferred-objectives-updated', () => {
    notifySetupPathChange();
    if (currentStep() === 'goals') renderDevices(state.latestDevices);
  });
  onSetupPathChange(repaintJourney);
  // The battery row and the review read the saved battery plans; a save on the
  // battery's own page changes them too.
  onSetupBatteryPlansChange(repaintJourney);
  document.addEventListener('continuous-battery-plan-changed', (event) => {
    acceptSetupBatteryPlans((event as CustomEvent<ContinuousBatteryPlanConfigs>).detail);
    void refreshLivePreview();
  });
  subscribeToHomeScope(() => {
    const step = currentStep();
    // Choosing an area leaves the Main-home journey and opens its ordinary settings.
    if (step && getHomeScope().selectedHomeId !== MAIN_HOME_ID) showTab(PANEL_BY_STEP[step]);
    else if (step === 'devices' || step === 'goals') renderDevices(state.latestDevices);
  });
  // Direct links into the review also need the accepted limits/provenance.
  if (currentSetupJourney()) void loadCapacitySettings().then(paintJourney);
  if (currentSetupJourney() === 'devices') void loadChargingBreaksFacts();
};
