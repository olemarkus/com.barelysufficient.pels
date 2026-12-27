import { loadEvSmartTaskSettings } from './deviceDetail/evSmartTaskSettings.ts';
import { scrollSettingsAnchorWhenVisible } from './settingsAnchor.ts';
import { initPowerHistoryRecovery } from './powerHistoryRecovery.ts';
import { loadEvCarCurrentLimits, loadEvChargerCurrentLimits } from './deviceDetail/chargingCurrentLimits.tsx';
import { initCapacityTariffControls } from './capacityTariffControls.ts';
import { bindMainFuseControls } from './mainFuseControls.ts';
import { initAreaSimulationBannerNavigation } from './simulationBannerNavigation.ts';
import { openSetupReview, initSetupJourney, retrySetupPathReads } from './setupJourney.ts';
import { openFirstSetupStep } from './setupIntentNavigation.ts';
import { setupJourneyFromSearch } from './setupJourneyState.ts';
import { showUsageDayToday } from './usageDayView.ts';
import { syncSettingsHubChips } from './settingsHubChips.ts';
import './materialWeb.ts';
import { installDecimalFieldInput } from './decimalField.ts';
import {
  emptyState,
  refreshButton,
  electricityPricesSurface,
  priceAwareDevicesSurface,
  settingsLimitsForm,
  settingsGridImportEnabledInput,
  settingsGridImportLimitInput,
  settingsCapacityEnabledInput,
  settingsCapacityLimitInput,
  settingsCapacityMarginInput,
  settingsCapacityPeriodSelect,
  settingsCapacityKeepButton,
  settingsPowerSourceSelect,
  settingsSimulationModeInput,
  simulationDisableButton,
  type MdSwitchElement,
  priorityForm,
  resetStatsButton,
  tabs,
} from './dom.ts';
import { type SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import {
  SETTINGS_UI_PLAN_PATH,
  SETTINGS_UI_POWER_PATH,
  SETTINGS_UI_PRICES_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import {
  applyBootstrapSettings,
  getSetting,
  invalidateApiCache,
  primeApiCache,
  setSetting,
  waitForHomey,
} from './homey.ts';
import { showToast, showToastError } from './toast.ts';
import { initDiagnosticsReportSwitches } from './diagnosticsReportSwitches.ts';
import { refreshDevices, renderDevices } from './devices.ts';
import { refreshPowerData } from './uiRefreshTasks.ts';
import {
  loadCapacitySettings,
  refreshCapacityAfterPriceSourceChange,
  loadStaleDataStatus,
  refreshLimitsValidationHints,
  refreshPowerLimitControls, isGridImportLimitIncomplete,
  refreshStaleDataBanner,
  autoSaveSettingsLimits,
  saveCapacityPeriodSettings,
  saveSimulationModeSettings,
  syncDryRunBannerVisibility,
} from './capacity.ts';
import { loadAdvancedSettings } from './debugLoggingSettings.ts';
import {
  autoSaveCapacityEnabled, autoSaveCapacityMargin, autoSaveCapacityTarget, autoSaveGridImportLimit, autoSaveMainFuse,
} from './limitsControlSaves.ts';
import { initHomeScope, selectHomeScope } from './homeScope.ts';
import { initCurrentModes } from './currentModes.ts';
import { initHomeyEnergyMeterHandlers } from './homeyEnergyMeter.ts';
import { savePowerSourceSetting } from './powerSourceSave.ts';
import {
  DEBUG_LOGGING_TOPICS as DEBUG_LOGGING_TOPICS_SETTING,
  MAIN_HOME_ID,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  DEBUG_LOGGING_SCENARIOS,
  type DebugLoggingScenarioId,
  type DebugLoggingTopic,
  isDebugLoggingScenarioId,
  normalizeDebugLoggingTopics,
  scenarioIdsToTopics,
  topicsToScenarioIds,
} from '../../../shared-domain/src/utils/debugLogging.ts';
import { removeLegacyTopicsHint, renderLegacyTopicsHint } from './debugLoggingHint.ts';
import {
  initModeHandlers,
  loadModeAndPriorities,
  renderModeOptions,
  renderPriorities,
} from './modes.ts';
import {
  initElectricityPricesView, initPriceAwareDevicesView, registerPriceSourceCapacityRefresh,
} from './priceConfig.ts';
import {
  initDailyBudgetHandlers,
  refreshDailyBudgetPlan, renderBootDailyBudget,
  updateBudgetPower,
} from './dailyBudget.ts';
import { loadBudgetAdjust } from './budgetAdjustController.ts';
import {
  dismissSettingsAdjustOnBudgetTab,
  setBudgetAdjustSettingsNavigator,
  setBudgetUsageNavigator,
} from './budgetRedesign.ts';
import { initWeatherInsight } from './weatherInsight.ts';
import {
  initDeviceDetailHandlers, closeDeviceDetail, openDeviceDetailAt,
  loadDeviceExpectedPowerOverrides,
  loadEvBoostSettings, loadEvChargingSessionSmoothingSettings,
  loadEvChargeTargetSettings, loadEvCarAssociations,
  loadShedBehaviors, loadTemperatureBoostSettings,
} from './deviceDetail/index.ts';
import {
  initRecommendationSurfaces, loadRecommendationData, refreshRecommendationSurfaces,
} from './recommendations.ts';
import { onOverviewSetupChange, readOverviewSetupAction } from './overviewSetup.ts';
import { loadDeferredObjectiveSettings, readSmartTaskReport } from './deferredObjectiveSettings.ts';
import { loadDeviceControlProfiles } from './deviceControlProfiles.ts';
import {
  initAdvancedDeviceCleanupHandlers,
  initAdvancedDeviceLoggerHandlers,
} from './advanced.ts';
import { state } from './state.ts';
import { notifySetupPathChange } from './setupPathFacts.ts';
import { flushSettingsLogs, logSettingsError, logSettingsWarn } from './logging.ts';
import { reportTimeZoneOffsetFailuresTo } from '../../../shared-domain/src/utils/dateUtils.ts';
import {
  markSettingsUi,
  markSettingsUiReady,
  measureSettingsUi,
  resetSettingsUiPerf,
} from './perf.ts';
import { initTooltips } from './tooltips.ts';
import { initWebAppAddressCopy, saveCloudHost } from './webAppLink.ts';
import { initExternalLinks } from './externalLinks.ts';
import { initSupportReportNavigation } from './supportReport.ts';
import { initSetupMessage } from './setupMessage.ts';
import { initDeviceSupportPicker } from './deviceSupportPicker.ts';
import { initDebouncedSaveFlush } from './utils.ts';
import { handleResetStats } from './resetStats.ts';
import { createSwitchField } from './components.ts';
import {
  initRealtimeListeners,
  showTab,
  startStaleDataRefreshInterval,
} from './realtime.ts';
import {
  initShellRouter,
  initialShellPanel,
  navigateBackFromActivity, navigateBackFromAlerts,
  navigateBackTo,
  renderPanel,
} from './tabNavigation.ts';
import { setActivityBackNavigator } from './activityHistory.ts';
import { initAlerts } from './alerts.ts';
import { panelFromSearch } from './shellRoutes.ts';
import { initDeadlinePlanRouter } from './deadlinePlanRouter.ts';
import { initSchedulesNavigation } from './schedules.ts';
import { initSmartTaskCreateController } from './smartTaskCreate.ts';
import { keepPriceSourceForSetupTask } from './setupGoalsRender.ts';
import { liveStatusOrNull } from './powerStatusRead.ts';

const initTabHandlers = () => {
  // The Budget header's Done button goes back to Settings like an app-bar back
  // arrow; the panel switch runs the same leave path (draft discard, referrer
  // reset, toast) as a tab-bar exit.
  setBudgetAdjustSettingsNavigator(() => navigateBackTo('settings'));
  // Activity has no Settings row: Back returns to the Overview or Devices page
  // that opened it, and a direct link falls back to the Overview.
  setActivityBackNavigator(navigateBackFromActivity);
  // Alerts opens from its Settings row and from the web app's bell on any page.
  initAlerts({ back: navigateBackFromAlerts, openPanel: showTab });
  setBudgetUsageNavigator(() => {
    // The recourse answers "what used the energy TODAY" — reset a lingering
    // Yesterday selection before the jump.
    showUsageDayToday();
    // The daily budget is a Main-home constraint (multi-home keeps budgets
    // whole-home), so the destination must show Main's history — a lingering
    // meter-area selection could never explain the overage. Same scope-first
    // precedent as the `data-settings-home-scope` deep links below.
    selectHomeScope(MAIN_HOME_ID);
    showTab('usage');
  });
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const tabId = tab.dataset.tab || 'devices';
      // A real Budget-tab tap must leave any settings-referred Daily-budget
      // editor (opened via the budget-adjust deep-link, which keeps the
      // Settings indicator lit) and land on the normal Budget overview.
      // showTab('budget') can't do this alone: discardBudgetAdjustOnLeave
      // early-returns for nextTabId 'budget', so the adjust sub-view + its
      // "back to Settings" exit would persist under a now-Budget-lit tab.
      if (tabId === 'budget' && dismissSettingsAdjustOnBudgetTab()) {
        // Mirror the notice a sibling tab-bar exit shows on an unconfirmed
        // discard (discardBudgetAdjustOnLeave in realtime.ts).
        void showToast('Discarded unsaved budget changes.');
      }
      showTab(tabId);
    });
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLElement>('[data-settings-target]');
    const target = trigger?.dataset.settingsTarget;
    if (!target) return;
    // An app-bar back arrow, or a button marked `data-settings-back` (a sent
    // report's Done), steps back through history when it returns to the page
    // this one was opened from, instead of adding an entry.
    if (trigger.classList.contains('pels-appbar__back') || 'settingsBack' in trigger.dataset) {
      navigateBackTo(target);
      return;
    }
    // 'budget-adjust' and 'budget-weather' match no data-panel: they are
    // routes for views on the Budget panel, which `showTab` opens (see
    // shellRoutes.ts), so they get URLs like every other page.
    // Some deep links promise a control that only exists in the Main home's
    // scope (Power source, the whole-home meter). Following one while a meter
    // area is selected would land the user on a page whose promised target is
    // hidden, so the link names the scope it needs and we switch first.
    if (trigger.dataset.settingsHomeScope === MAIN_HOME_ID) selectHomeScope(MAIN_HOME_ID);
    const setup = setupJourneyFromSearch(`setup=${trigger.dataset.setupJourney ?? ''}`);
    if (trigger.dataset.setupStatus === 'next' && (setup === 'power' || setup === 'devices')) {
      void openFirstSetupStep(target, setup);
      return;
    }
    showTab(target, setup ?? undefined);
    // Optional deep-link anchor: land on the field the trigger promised, not
    // the top of the target panel (e.g. the no-data banner's "Choose power
    // source" scrolls the Power source select into view on Limits & safety).
    // The selector is repo-authored markup; guard anyway so a typo degrades to
    // landing at the panel top instead of an uncaught DOMException.
    const anchor = trigger.dataset.settingsAnchor;
    if (anchor && !setup) scrollSettingsAnchorWhenVisible(anchor);
  });
  // Track the shown panel so the global simulation banner can suppress itself on
  // the Simulation-mode settings page (its own toggle is the single control
  // there). `showTab` already emits `pels:tab-shown`, so this stays off the
  // realtime module's line ceiling.
  document.addEventListener('pels:tab-shown', (event) => {
    const tabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
    // Coerce at the boundary: always overwrite `activePanel` (empty string on a
    // missing/non-string id) so a stale `'simulation'` can never stick and keep
    // the banner hidden after navigating away.
    state.activePanel = typeof tabId === 'string' ? tabId : '';
    syncDryRunBannerVisibility();
    // Same panel-dependence for the never-received no-readings banner, which
    // stands down only where the setup path card is on screen.
    refreshStaleDataBanner();
    // Managed, Limit and Simulation are toggled on other panels and written to
    // `state` by several controllers. A setup-path surface is only ever seen
    // after navigating to it, so re-resolving here covers every one of them.
    notifySetupPathChange();
  });
};

// Each switch and the grid import field save their own setting alone (`limitsControlSaves.ts`).
const initPowerLimitSwitchHandlers = (): void => {
  settingsGridImportEnabledInput?.addEventListener('change', () => {
    refreshPowerLimitControls();
    if (isGridImportLimitIncomplete()) { settingsGridImportLimitInput?.focus(); return; }
    void autoSaveGridImportLimit();
  });
  settingsGridImportLimitInput?.addEventListener('input', refreshPowerLimitControls);
  bindMainFuseControls(autoSaveMainFuse);
  settingsGridImportLimitInput?.addEventListener('change', () => autoSaveGridImportLimit());
  settingsCapacityEnabledInput?.addEventListener('change', () => {
    refreshPowerLimitControls();
    void autoSaveCapacityEnabled();
  });
};

const initLimitsAndSimulationHandlers = () => {
  initPowerLimitSwitchHandlers();
  initCapacityTariffControls(async () => {
    invalidateApiCache(SETTINGS_UI_POWER_PATH);
    await loadCapacitySettings();
  });
  settingsCapacityLimitInput?.addEventListener('input', refreshLimitsValidationHints);
  settingsCapacityMarginInput?.addEventListener('input', refreshLimitsValidationHints);
  settingsCapacityLimitInput?.addEventListener('change', () => autoSaveCapacityTarget());
  settingsCapacityMarginInput?.addEventListener('change', () => autoSaveCapacityMargin());
  settingsCapacityPeriodSelect?.addEventListener('change', () => {
    const period = settingsCapacityPeriodSelect?.value;
    if (settingsCapacityPeriodSelect?.disabled) return;
    if (period !== '15' && period !== '60') return;
    void saveCapacityPeriodSettings(period === '15' ? 15 : 60)
      .catch((error) => showToastError(error, 'Could not save the averaging period.'));
  });
  // Saving the form as shown writes the hard cap key, which is what makes the
  // built-in number the owner's own (`syncHardCapChoice`).
  settingsCapacityKeepButton?.addEventListener('click', () => autoSaveSettingsLimits());
  // The power-source select persists itself through the guarded ui_homes_save
  // seam (the runtime refuses Flow while meter areas run), so it never rides
  // the bulk limits save. The handler owns its own error/rollback path.
  settingsPowerSourceSelect?.addEventListener('change', () => {
    void savePowerSourceSetting();
  });
  // The meter select persists itself (its options load lazily, so routing it
  // through the bulk limits save could write an empty value before they load).
  initHomeyEnergyMeterHandlers();
  settingsLimitsForm?.addEventListener('submit', (event) => event.preventDefault());
  settingsSimulationModeInput?.addEventListener('change', async () => {
    try {
      await saveSimulationModeSettings();
    } catch (error) {
      await logSettingsError('Failed to save simulation mode setting', error, 'settingsSimulationModeInput');
      await showToastError(error, 'Failed to save simulation mode setting.');
    }
  });
  if (simulationDisableButton) {
    initAreaSimulationBannerNavigation(simulationDisableButton, openSetupReview);
  }
  priorityForm?.addEventListener('submit', (event) => {
    event.preventDefault();
  });
  refreshButton.addEventListener('click', () => {
    void refreshDevices();
  });
  if (resetStatsButton) {
    resetStatsButton.addEventListener('click', () => handleResetStats(resetStatsButton));
  } else {
    void logSettingsWarn('Reset stats button not found', undefined, 'initLimitsAndSimulationHandlers');
  }
};


const initDebugLoggingSwitches = () => {
  const mount = document.getElementById('debug-logging-checkboxes');
  if (!mount) return;
  mount.replaceChildren();
  removeLegacyTopicsHint();
  DEBUG_LOGGING_SCENARIOS.forEach(({ id, label, description }) => {
    const { element, input } = createSwitchField({
      id: `debug-scenario-${id}`,
      label,
      hint: description,
    });
    input.dataset.debugScenario = id;
    mount.appendChild(element);
  });
};

const readSelectedScenarioIds = (): DebugLoggingScenarioId[] => {
  const inputs = Array.from(document.querySelectorAll<MdSwitchElement>('[data-debug-scenario]'));
  const ids: DebugLoggingScenarioId[] = [];
  inputs.forEach((input) => {
    if (!input.selected) return;
    const raw = input.dataset.debugScenario;
    if (isDebugLoggingScenarioId(raw)) ids.push(raw);
  });
  return ids;
};

const readPersistedUnmatchedTopics = async (): Promise<DebugLoggingTopic[]> => {
  const raw = await getSetting(DEBUG_LOGGING_TOPICS_SETTING);
  const topics = normalizeDebugLoggingTopics(raw);
  return topicsToScenarioIds(topics).unmatched;
};

const initAdvancedHandlers = () => {
  let saveQueue: Promise<void> = Promise.resolve();
  const saveDebugTopics = (): Promise<void> => {
    saveQueue = saveQueue.then(async () => {
      try {
        const scenarioIds = readSelectedScenarioIds();
        const scenarioTopics = scenarioIdsToTopics(scenarioIds);
        const carriedLegacyTopics = await readPersistedUnmatchedTopics();
        const merged: DebugLoggingTopic[] = [...scenarioTopics];
        carriedLegacyTopics.forEach((topic) => {
          if (!merged.includes(topic)) merged.push(topic);
        });
        await setSetting(DEBUG_LOGGING_TOPICS_SETTING, merged);
        await setSetting('debug_logging_enabled', merged.length > 0);
        const mount = document.getElementById('debug-logging-checkboxes');
        if (mount) {
          const { unmatched } = topicsToScenarioIds(merged);
          renderLegacyTopicsHint(mount, unmatched);
        }
        await showToast(
          merged.length ? 'Debug logging updated.' : 'Debug logging disabled.',
          'ok',
        );
      } catch (error) {
        await logSettingsError('Failed to update debug logging setting', error, 'debugLoggingScenarios');
        await showToastError(error, 'Failed to update debug logging setting.');
      }
    }).catch(() => {});
    return saveQueue;
  };

  document.querySelectorAll<MdSwitchElement>('[data-debug-scenario]').forEach((input) => {
    input.addEventListener('change', () => {
      void saveDebugTopics();
    });
  });

  initPowerHistoryRecovery();
  initAdvancedDeviceCleanupHandlers();
  initAdvancedDeviceLoggerHandlers();
};

const loadBootstrapData = async (): Promise<SettingsUiBootstrap | null> => {
  try {
    const bootstrap = await readSmartTaskReport();
    if (!bootstrap || typeof bootstrap !== 'object') {
      return null;
    }
    if (bootstrap?.settings && typeof bootstrap.settings === 'object') {
      applyBootstrapSettings(bootstrap.settings);
    }
    primeApiCache(SETTINGS_UI_PLAN_PATH, { plan: bootstrap.plan ?? null });
    primeApiCache(SETTINGS_UI_POWER_PATH, bootstrap.power);
    // Seed the Budget price-level chip from cached power status so the chip
    // is visible on first render. Without this it stays hidden until the
    // first `power_updated` realtime push lands (gh-address-comments review
    // on PR #884; chatgpt-codex finding).
    updateBudgetPower(liveStatusOrNull(bootstrap.power?.status));
    primeApiCache(SETTINGS_UI_PRICES_PATH, bootstrap.prices);
    return bootstrap;
  } catch {
    return null;
  }
};

const loadInitialData = async (bootstrap: SettingsUiBootstrap | null) => {
  // Phase 1: Load mode/priorities FIRST to populate managedMap before any rendering
  // This prevents the race condition where users see empty checkboxes
  await loadModeAndPriorities();

  // Phase 2: Load remaining settings in parallel for faster load time
  await Promise.all([
    loadCapacitySettings(),
    loadBudgetAdjust(),
    loadStaleDataStatus(),
    loadDeviceControlProfiles(),
    loadShedBehaviors(),
    loadTemperatureBoostSettings(),
    loadEvBoostSettings(), loadEvChargingSessionSmoothingSettings(), loadEvSmartTaskSettings(),
    loadEvChargeTargetSettings(),
    loadDeviceExpectedPowerOverrides(),
    loadEvCarAssociations(),
    loadEvCarCurrentLimits(),
    loadEvChargerCurrentLimits(),
    // The recorder can still be starting during the first bootstrap read.
    state.smartTaskReport ?? loadDeferredObjectiveSettings().catch((error) => (
      logSettingsError('Failed to load the Smart task roster', error, 'boot')
    )),
    loadAdvancedSettings(),
    initWeatherInsight(),
  ]);
  // Recommendations are advisory. A slow or unavailable Homey device read
  // must never hold the core settings UI behind it.
  void loadRecommendationData();
  // Hub exception chips need the loads above (dry-run state, budget setting,
  // power/price payloads) — one sync after the parallel phase settles.
  syncSettingsHubChips();
  refreshRecommendationSurfaces();

  // Phase 3: Render everything once with all state populated
  // Device-dependent renders (renderPriorities, renderDevices)
  // are deferred to first tab open via lazy loading in showTab().
  //
  // Budget payload before the first power-stats render: the Usage tab's
  // daily-history chart sources its budget overlay from the active
  // daily-budget payload (`activeDailyBudget.ts`), so the mark line and
  // readout context are present from first paint.
  await renderBootDailyBudget(bootstrap?.dailyBudget);
  // The bootstrap Usage paint goes through the generation-fenced refresh, not
  // a directly captured read: handlers are interactive before this point, so a
  // scope pick made mid-boot has already painted the picked home via its own
  // `refreshPowerData` run — a separately captured Main payload rendered here
  // would overwrite that home's hourly chart with Main's entries while the
  // stats pass recomputes the hero for the picked scope, mixing two homes on
  // one panel. Routing through the same entry re-reads under the CURRENT
  // scope, and a pick landing mid-flight supersedes this run instead of racing
  // it.
  await refreshPowerData();
  renderModeOptions();

  // Phase 4: Mark initial load complete - enables save operations
  state.initialLoadComplete = true;
  // If devices were loaded mid-boot (user visited a device tab before loadInitialData finished),
  // re-render all device-dependent views so checkboxes are enabled and the loading notice is cleared.
  if (state.devicesLoaded) {
    renderDevices(state.latestDevices);
    renderPriorities(state.latestDevices);
  }
};

const initRecommendations = () => {
  initRecommendationSurfaces({
    openPanel: showTab,
    openDevice: openDeviceDetailAt,
    useQuarterHour: () => saveCapacityPeriodSettings(15),
  }, retrySetupPathReads, readOverviewSetupAction);
  onOverviewSetupChange(refreshRecommendationSurfaces);
};

const initializeBootHandlers = () => {
  initTooltips();
  initExternalLinks();
  initWebAppAddressCopy();
  initDebouncedSaveFlush();
  initRealtimeListeners();
  initRecommendations();
  initSmartTaskCreateController(showTab, keepPriceSourceForSetupTask);
  initSchedulesNavigation(showTab, closeDeviceDetail);
  initSetupJourney();
  initSetupMessage();
  renderPanel('overview');
  initTabHandlers();
  // Before the Smart task router: Back from its page is left to it.
  initShellRouter();
  // Register deep-link interception before awaited startup reads begin. The
  // overview can paint smart-task links while those reads are still pending;
  // without the capture handler, an early tap performs a full navigation.
  initDeadlinePlanRouter();
  // After initTabHandlers: the scope bar's visibility depends on the shown
  // panel, and that handler is what updates `state.activePanel` for the
  // `pels:tab-shown` event both listeners receive.
  initHomeScope();
  initCurrentModes();
  initDeviceDetailHandlers();
  initSupportReportNavigation(showTab, closeDeviceDetail);
  initDeviceSupportPicker({ openPanel: showTab, openDevice: openDeviceDetailAt });
  initModeHandlers();
  initLimitsAndSimulationHandlers();
  initDailyBudgetHandlers();
  if (electricityPricesSurface) {
    void initElectricityPricesView(electricityPricesSurface);
  }
  if (priceAwareDevicesSurface) {
    void initPriceAwareDevicesView(priceAwareDevicesSurface);
  }
  initDebugLoggingSwitches();
  initAdvancedHandlers();
  void initDiagnosticsReportSwitches();
  markSettingsUi('boot:handlers-ready');
};

const markBootComplete = () => {
  markSettingsUi('boot:data-loaded');
  measureSettingsUi('boot:homey-ready', 'boot:start', 'boot:homey-ready');
  measureSettingsUi('boot:bootstrap', 'boot:homey-ready', 'boot:bootstrap-loaded');
  measureSettingsUi('boot:handlers', 'boot:bootstrap-loaded', 'boot:handlers-ready');
  measureSettingsUi('boot:data-load', 'boot:handlers-ready', 'boot:data-loaded');
  measureSettingsUi('boot:total', 'boot:start', 'boot:data-loaded');
  markSettingsUiReady();
};

const startDailyBudgetRefreshInterval = () => {
  setInterval(() => {
    const budgetPanel = document.querySelector('#budget-panel');
    if (!budgetPanel || budgetPanel.classList.contains('hidden')) return;
    refreshDailyBudgetPlan().catch((error) => {
      void logSettingsError('Failed to refresh daily budget', error, 'dailyBudgetInterval');
    });
  }, 60 * 1000);
};

const prepareHomeySdk = async () => {
  const found = await waitForHomey(200, 100);
  if (found) {
    await found.ready();
    await flushSettingsLogs();
    markSettingsUi('boot:homey-ready');
    return true;
  }
  emptyState.hidden = false;
  emptyState.textContent = 'Homey SDK not available. Make sure you are logged in and opened the settings from Homey.';
  await showToast('Homey SDK not available. Check your Homey session/connection.', 'warn');
  return false;
};

// Boot shows the Overview first, whose activation settles what every page
// reads (the meter-area roster) and which the initial data load completes.
// The page the URL names opens after that load, unless the owner already
// went elsewhere.
const openInitialRoute = () => {
  const routeId = initialShellPanel();
  if (routeId === 'overview' || state.activePanel !== 'overview') return;
  if (panelFromSearch(window.location.search) !== routeId) return;
  renderPanel(routeId);
};

export const boot = async () => {
  resetSettingsUiPerf();
  markSettingsUi('boot:start');
  installDecimalFieldInput(document);
  try {
    const hasHomey = await prepareHomeySdk();
    if (!hasHomey) {
      return;
    }
    reportTimeZoneOffsetFailuresTo((failure) => {
      void logSettingsWarn(
        `Could not work out the time zone offset for ${failure.timeZone}`,
        failure.fallbackMessage,
        'dateUtils',
      );
    });
    const bootstrap = await loadBootstrapData();
    markSettingsUi('boot:bootstrap-loaded');
    registerPriceSourceCapacityRefresh(refreshCapacityAfterPriceSourceChange);
    initializeBootHandlers();
    await loadInitialData(bootstrap);
    openInitialRoute();
    // After the first data, off the page's critical path.
    void saveCloudHost();
    startStaleDataRefreshInterval();
    markBootComplete();
    startDailyBudgetRefreshInterval();
  } catch (error) {
    await logSettingsError('Settings UI failed to load', error, 'boot');
    await showToastError(error, 'Unable to load settings. Check Homey logs for details.');
  }
};
