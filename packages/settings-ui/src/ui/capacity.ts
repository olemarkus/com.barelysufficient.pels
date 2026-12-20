import { SETTINGS_UI_POWER_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { checkOperatingMode, readMainOperatingMode } from './operatingMode.ts';
import { currentSetupJourney, trackSetupSave } from './setupJourneyState.ts';
import {
  isGridImportLimitIncomplete,
  readPowerLimitSettings,
  refreshPowerLimitControls,
  syncPowerLimitSwitches,
  syncCapacityLimitControls,
  syncHardCapChoice,
  syncCapacityTariffReadout,
  syncMonthlyQuarterPeak,
  validatePowerLimitSettings,
} from './powerLimitControls.ts';
export { refreshLimitsValidationHints } from './powerLimitControls.ts';
export { isGridImportLimitIncomplete, refreshPowerLimitControls } from './powerLimitControls.ts';
import { syncSettingsHubChips } from './settingsHubChips.ts';
import { readMainFuseForm, readSavedMainFuse, syncMainFuseControls } from './mainFuseControls.ts';
import { allowLimitsSave, publishLimitUsagePower } from './limitUsageAlerts.ts';
import {
  settingsGridImportLimitInput,
  settingsCapacityFollowMonthPeakInput,
  settingsPowerSourceSelect,
  settingsSimulationModeInput,
  dryRunBanner,
  dryRunBannerText,
  simulationDisableButton,
  type MdSwitchElement,
} from './dom.ts';
import { isValidGridImportLimitKw } from '../../../shared-domain/src/settings/powerLimits.ts';
import { resolveGridImportCeiling } from '../../../shared-domain/src/settings/mainFuse.ts';
import { resolveCapacityTariffPowerRead } from './capacityTariffRead.ts';
import { getSetting, invalidateApiCache, invalidateApiCacheForAllHomes } from './homey.ts';
import { state } from './state.ts';
import { getPowerReadModel } from './power.ts';
import {
  mergeMeterAreaSimulation,
  readAreaSimulationFlag,
  readHomesConfigScope,
  resolveSavedMeterAreas,
  resolveHasMeterAreas,
} from './meterAreaPosture.ts';
import {
  CAPACITY_DRY_RUN,
  HOMEY_ENERGY_METER_DEVICE_ID,
  HOMES_CONFIG,
  HOMES_CONFIG_INITIALIZED,
  POWER_SOURCE,
  PRICE_SCHEME,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  WHOLE_HOME_METER_CHANGED,
  syncHomeyEnergyMeterSelection,
  syncHomeyEnergyMeterVisibility,
} from './homeyEnergyMeter.ts';
import { renderPowerReadingsBanner } from './powerReadingsBanner.ts';
import { DEFAULT_CAPACITY_PERIOD_MINUTES } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import type { CapacityScalarSettings } from '../../../contracts/src/capacitySettings.ts';
import {
  resolveSimulationBannerContent,
  type SimulationBannerScope,
} from '../../../shared-domain/src/simulationPosture.ts';
import { syncSimulationHomeScopeNote } from './simulationScopeNote.ts';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power.ts';
import {
  classifyPowerReadingsFact,
  type PowerReadingsFact,
} from '../../../shared-domain/src/powerReadingsBanner.ts';
import { logSettingsError } from './logging.ts';
import { showToast, showToastError } from './toast.ts';
import {
  readCurrentCapacitySettings,
  resolveCapacityScalars,
  resolveSavedMainFuse,
  writeCapacityCommand,
  type CapacitySettingsCommand,
  type CurrentCapacitySettings,
} from './capacitySettingsPersistence.ts';
import { refreshPlanSurface } from './planSurfaceRefresh.ts';
import { FOLLOW_MONTH_PEAK_SAVE_FAILED_TOAST, followMonthPeakSavedToast } from './homeLimitsCopy.ts';
import { onPlanMeasurementChange } from './planMeasurementSignal.ts';
import {
  isSimulationCarriedBySetupPath,
  onSetupPathChange,
  publishSetupHardCapRead,
  publishSetupMainFuse,
  publishSetupHardCapUnavailable,
  publishSetupPowerUnavailable,
} from './setupPathFacts.ts';

export type PowerSource = 'flow' | 'homey_energy';

// Mirrors the runtime snapshot's lifecycle: simulation is the boot default,
// then only a resolved read or successful save replaces it.
let lastGoodCapacityScalars: CapacityScalarSettings = {
  capacityEnabled: true,
  gridImportLimitKw: null,
  gridImportCeiling: { kind: 'off' },
  limitKw: 10,
  marginKw: 0.2,
  dryRun: true,
  periodMinutes: DEFAULT_CAPACITY_PERIOD_MINUTES,
  followMonthPeak: false,
};

// Whether the owner has saved a hard cap decides both the setup path's Limits
// step and the page's offer to keep the built-in one, so they move together.
let lastHardCapConfigured: boolean | undefined;

const publishHardCapRead = (configured: boolean, scalars: CapacityScalarSettings): void => {
  lastHardCapConfigured = configured;
  publishSetupHardCapRead(configured, scalars);
  syncHardCapChoice(configured, scalars);
};

const commitCapacityScalars = (scalars: CapacityScalarSettings): void => {
  lastGoodCapacityScalars = scalars;
  state.dryRun = scalars.dryRun;
};

/** The capacity block the page last accepted, read or saved. */
export const readAcceptedCapacityScalars = (): CapacityScalarSettings => lastGoodCapacityScalars;

export const normalizePowerSource = (raw: unknown): PowerSource => (
  raw === 'homey_energy' ? 'homey_energy' : 'flow'
);

// null means the outer settings boundary could not classify the saved homes
// roster. In that case the banner uses the narrower Main-home claim: it remains
// truthful even when malformed state hides a meter area from this WebView.
let hasMeterAreas: boolean | null = null;

const renderDryRunBannerText = (text: string): void => {
  if (!dryRunBannerText) return;
  const noBreakSuffix = 'as-is';
  const prefix = text.endsWith(noBreakSuffix)
    ? text.slice(0, -noBreakSuffix.length)
    : text;
  const noBreak = document.createElement('span');
  noBreak.className = 'banner__no-break';
  noBreak.textContent = text.endsWith(noBreakSuffix) ? noBreakSuffix : '';
  dryRunBannerText.replaceChildren(prefix, noBreak);
};

// Exported pure for tests. The Simulation-mode settings page suppresses only
// the banners whose remedy its own Main switch already duplicates (`all` /
// `main` scope — a duplicate control on one screen reads as confusing
// chrome). The area-scoped line survives there: that page holds Main's
// switch, which is OFF in that posture, so hiding the only warning naming the
// simulating area would present an apparently all-live screen at the end of
// the "Partly on" chip's trail — with no route to the area's own control on
// Limits & safety.
export const isSimulationBannerSuppressedOnPanel = (
  scope: SimulationBannerScope,
  activePanel: string,
  guidedSetup = false,
): boolean => (guidedSetup || activePanel === 'simulation' || activePanel === 'setup-review') && scope !== 'areas';

// The global simulation banner shows on every tab; the Simulation-mode
// settings page suppresses only the Main-remedy variants (see
// `isSimulationBannerSuppressedOnPanel`). Reads live `state.dryRun`
// + `state.meterAreaSimulation` + `state.activePanel`, so the dry-run toggle,
// tab navigation, and the posture refresh below all call it.
export const syncDryRunBannerVisibility = (): void => {
  const content = resolveSimulationBannerContent({
    hasMeterAreas,
    mainSimulating: state.dryRun,
    // Only areas KNOWN to simulate are named; an unknown flag (`null`) never
    // puts words in the banner's mouth.
    simulatingAreaNames: state.meterAreaSimulation
      .filter((area) => area.simulating === true)
      .map((area) => area.name),
  });
  if (content !== null) {
    renderDryRunBannerText(content.text);
    if (simulationDisableButton) {
      simulationDisableButton.textContent = content.actionLabel ?? '';
      simulationDisableButton.hidden = content.actionLabel === null;
    }
  }
  if (dryRunBanner) {
    if (content !== null) dryRunBanner.dataset.homeScope = content.scope;
    dryRunBanner.hidden = content === null
      || isSimulationBannerSuppressedOnPanel(content.scope, state.activePanel, currentSetupJourney() !== null)
      // An unread roster is not "no meter areas": only a known single home stands down.
      || isSimulationCarriedBySetupPath(hasMeterAreas === false);
  }
  // Honest Simulation-page scope note (multi-home): synced here because every
  // input it depends on (the active-area roster) already drives this function.
  syncSimulationHomeScopeNote(state.meterAreaSimulation.length > 0);
};

// The meter area the banner's button opens, or `null` while the button is
// about Main's setup. Same precedence as the banner: a simulating Main comes
// first. With several areas it opens the first; turning that one on moves the
// banner to the next.
export const readSimulationBannerAreaId = (): string | null => (
  state.dryRun ? null : state.meterAreaSimulation.find((area) => area.simulating === true)?.homeId ?? null
);

// Generation fence, mirroring `refreshHomeScope`: rapid suffixed-flag or
// roster writes each start an async refresh, and an older one — carrying a
// pre-change cached flag for another area — could finish last and overwrite
// the newest answer for the rest of the session. Only the newest started
// refresh may commit.
let postureRefreshGeneration = 0;

export const refreshDryRunBannerHomeScope = async (): Promise<void> => {
  postureRefreshGeneration += 1;
  const generation = postureRefreshGeneration;
  const scopeRead = await readHomesConfigScope();
  const rosterRead = resolveSavedMeterAreas(scopeRead);
  if (rosterRead.status === 'unavailable') {
    if (generation !== postureRefreshGeneration) return;
    // Abandon-grace: an unclassifiable roster read keeps the last-good
    // snapshot — wiping it would hide the one banner naming a simulating
    // area (and flip the chip) on a single transient or suspect read. The
    // scope claim cannot contradict it: every read the roster refuses claims
    // areas or nothing (`resolveHasMeterAreas`), so only a RESOLVED roster
    // claims this install has none.
    hasMeterAreas = resolveHasMeterAreas(scopeRead);
    refreshSetupBanners();
    return;
  }
  const flags = await Promise.all(
    rosterRead.areas.map((area) => readAreaSimulationFlag(area.homeId)),
  );
  // A newer refresh started while this one was awaiting; its answer wins and
  // will paint the banner and chip.
  if (generation !== postureRefreshGeneration) return;
  hasMeterAreas = resolveHasMeterAreas(scopeRead);
  state.meterAreaSimulation = mergeMeterAreaSimulation(rosterRead.areas, flags, state.meterAreaSimulation);
  refreshSetupBanners();
};

/**
 * Realtime `settings.set`/`settings.unset` hook for every key the aggregate
 * posture derives from. Two families qualify:
 *
 * - The SUFFIXED per-area control flags: the exact-key routing table cannot
 *   match `capacity_dry_run:<homeId>` (the Limits page control toggle, or a
 *   second WebView), yet that write flips the posture the banner and the
 *   Settings hub chip render.
 * - The roster keys: an area added, removed, or renamed rewrites
 *   `homes_config`, changing which flags belong in the posture at all. On
 *   `settings.set` this overlaps with `loadCapacitySettings`' own refresh —
 *   benign under the generation fence — but the posture must not lean on that
 *   panel loader's side effect, and `settings.unset` has no other posture
 *   route.
 */
export const notifyAreaSimulationSettingChanged = (key: string): void => {
  const isAreaFlagKey = key.startsWith(`${CAPACITY_DRY_RUN}:`);
  if (!isAreaFlagKey && key !== HOMES_CONFIG && key !== HOMES_CONFIG_INITIALIZED) return;
  void refreshDryRunBannerHomeScope()
    .then(() => { syncSettingsHubChips(); })
    .catch((caught: unknown) => logSettingsError('Failed to refresh the simulation posture', caught, 'capacity'));
};

const syncSimulationModeControl = (dryRun: boolean): void => {
  if (settingsSimulationModeInput) settingsSimulationModeInput.selected = dryRun;
};

const hasUnchangedGridDraft = (scalars: CapacityScalarSettings): boolean => (
  scalars.gridImportLimitKw === lastGoodCapacityScalars.gridImportLimitKw && isGridImportLimitIncomplete()
);

const syncLoadedLimits = (
  current: CurrentCapacitySettings, scalars: CapacityScalarSettings, tariff?: SettingsUiPowerPayload['capacityTariff'],
): void => {
  const preserveGridDraft = hasUnchangedGridDraft(scalars);
  if (!preserveGridDraft && settingsGridImportLimitInput && isValidGridImportLimitKw(current.gridImportLimitKw)) {
    settingsGridImportLimitInput.value = String(current.gridImportLimitKw);
  }
  syncCapacityTariffReadout(tariff);
  syncCapacityLimitControls(scalars, preserveGridDraft);
  syncSimulationModeControl(scalars.dryRun);
};

const resolveCapacitySettingsCommand = (
  stored: CapacityScalarSettings,
  command: CapacitySettingsCommand,
): CapacityScalarSettings => {
  if (command.kind === 'limits') return {
    ...stored,
    capacityEnabled: command.capacityEnabled,
    gridImportLimitKw: command.gridImportLimitKw,
    gridImportCeiling: command.gridImportCeiling,
    limitKw: command.limitKw,
    marginKw: command.marginKw,
    periodMinutes: command.periodMinutes,
  };
  if (command.kind === 'main-fuse') {
    return { ...stored, gridImportCeiling: resolveGridImportCeiling(stored.gridImportLimitKw, command.mainFuse) };
  }
  if (command.kind === 'grid-import-limit') return {
    ...stored,
    gridImportLimitKw: command.gridImportLimitKw,
    gridImportCeiling: resolveGridImportCeiling(command.gridImportLimitKw, readSavedMainFuse()),
  };
  if (command.kind === 'margin') return { ...stored, marginKw: command.marginKw };
  if (command.kind === 'peak-target') return { ...stored, limitKw: command.limitKw, marginKw: command.marginKw };
  if (command.kind === 'period') return { ...stored, periodMinutes: command.periodMinutes };
  if (command.kind === 'follow-month-peak') return { ...stored, followMonthPeak: command.followMonthPeak };
  if (command.kind === 'capacity-enabled') return { ...stored, capacityEnabled: command.capacityEnabled };
  return { ...stored, dryRun: command.dryRun };
};

const publishCapacitySave = (command: CapacitySettingsCommand): void => {
  const committed = resolveCapacitySettingsCommand(lastGoodCapacityScalars, command);
  const preserveGridDraft = command.kind !== 'grid-import-limit' && hasUnchangedGridDraft(committed);
  const dryRunChanged = state.dryRun !== committed.dryRun;
  commitCapacityScalars(committed);
  if (command.kind === 'main-fuse' || command.kind === 'limits') publishSetupMainFuse(command.mainFuse);
  if (command.kind === 'simulation') syncSimulationModeControl(committed.dryRun);
  else if (command.kind !== 'main-fuse') {
    const confirmed = command.kind === 'limits' || command.kind === 'peak-target' ? true : lastHardCapConfigured;
    if (confirmed !== undefined) publishHardCapRead(confirmed, committed);
    syncCapacityLimitControls(committed, preserveGridDraft);
  }
  syncDryRunBannerVisibility();
  syncSettingsHubChips();
  if (dryRunChanged) refreshPlanSurface();
};

type CapacityPowerRead =
  | { state: 'resolved'; payload: SettingsUiPowerPayload }
  | { state: 'unavailable' };

const readCapacityPowerModel = async (): Promise<CapacityPowerRead> => {
  try {
    const payload = await getPowerReadModel();
    const scheme = await getSetting(PRICE_SCHEME).catch(() => undefined);
    return { state: 'resolved', payload: resolveCapacityTariffPowerRead(payload, scheme) };
  } catch (caught) {
    await logSettingsError('Failed to load runtime capacity state', caught, 'capacity');
    return { state: 'unavailable' };
  }
};

// Newer loads supersede the entire older snapshot. Power-source saves have a
// narrower generation: they fence stale source-dependent paint without
// discarding unrelated capacity values read from a realtime refresh.
let capacitySettingsLoadGeneration = 0;
let capacitySettingsAppliedGeneration = 0;
let capacitySettingsMutationRevision = 0;
// Writes of one save land key by key, so a load finishing among them reads a half-written store.
let capacitySettingsSavesInFlight = 0;
let powerSourcePaintGeneration = 0;
let confirmedPowerSourcePaintGeneration = 0;

export const supersedeCapacityPowerSourcePaints = (): number => {
  powerSourcePaintGeneration += 1;
  return confirmedPowerSourcePaintGeneration;
};

export const hasConfirmedPowerSourcePaintSince = (generation: number): boolean => (
  confirmedPowerSourcePaintGeneration !== generation
);

const recordConfirmedPowerSourcePaint = (powerSource: unknown): void => {
  if (powerSource === 'flow' || powerSource === 'homey_energy') {
    confirmedPowerSourcePaintGeneration += 1;
  }
};

const updateStaleDataBanner = (readings: PowerReadingsFact | null): boolean => (
  renderPowerReadingsBanner(readings, normalizePowerSource(settingsPowerSourceSelect?.value), hasMeterAreas === false)
);

export const refreshStaleDataBanner = (): void => {
  updateStaleDataBanner(null);
};
// The plan render reports whether the current plan was measured; a flip
// re-renders the banner at once rather than on the next refresh tick.
onPlanMeasurementChange(refreshStaleDataBanner);
document.addEventListener(WHOLE_HOME_METER_CHANGED, refreshStaleDataBanner);
// Both global banners stand down where the setup path card speaks for them, and
// the facts that decide it (the device list above all) land after the first
// banner sync, so re-judge whenever the path moves.
const refreshSetupBanners = (): void => {
  syncDryRunBannerVisibility();
  refreshStaleDataBanner();
};
onSetupPathChange(refreshSetupBanners);

export const loadStaleDataStatus = async () => {
  const read = await readCapacityPowerModel();
  if (state.activePanel === 'limits') publishLimitUsagePower(read.state === 'resolved' ? read.payload : null);
  syncCapacityTariffReadout(read.state === 'resolved' ? read.payload.capacityTariff : undefined, false);
  if (read.state === 'unavailable') {
    publishSetupPowerUnavailable();
    publishSetupHardCapUnavailable();
    return;
  }
  const power = read.payload;
  syncMonthlyQuarterPeak(power.capacityPeak);
  // Producer-resolved fact, classified ONCE at this transport seam (the GET
  // response is untrusted): a junk payload keeps the last-known fact rather
  // than fabricating `never` — and before any render, resolves to `never`.
  const fact = classifyPowerReadingsFact(power.readings);
  if (!updateStaleDataBanner(fact)) publishSetupPowerUnavailable();
  if (power.hardCapConfiguration.state === 'resolved' && power.capacityScalars.state === 'resolved') {
    publishHardCapRead(power.hardCapConfiguration.configured, power.capacityScalars.scalars);
  } else {
    publishSetupHardCapUnavailable();
  }
};

export const updateStaleDataStatusFromPowerPayload = (power: SettingsUiPowerPayload | null) => {
  // The payload may be a realtime push (an untrusted transport): classify the
  // fact once here. A push carrying no valid fact keeps the last-known one —
  // it must never fabricate `never` over a real stamp.
  updateStaleDataBanner(classifyPowerReadingsFact(power?.readings));
};

const syncLoadedPowerSource = (powerSource: unknown): void => {
  const sourceResolved = powerSource === 'flow' || powerSource === 'homey_energy';
  if (sourceResolved) {
    if (settingsPowerSourceSelect) settingsPowerSourceSelect.value = powerSource;
    syncHomeyEnergyMeterVisibility(powerSource);
    recordConfirmedPowerSourcePaint(powerSource);
    return;
  }
  // An unavailable read preserves the last-good source paint instead of
  // fabricating Flow over a save rollback or another WebView's write.
};

const syncLoadedPowerSourceForGeneration = (
  sourceGeneration: number,
  powerSource: unknown,
): void => {
  if (sourceGeneration === powerSourcePaintGeneration) syncLoadedPowerSource(powerSource);
};

const syncAcceptedMainFuse = (current: Awaited<ReturnType<typeof readCurrentCapacitySettings>>): void => {
  const mainFuse = resolveSavedMainFuse(current);
  syncMainFuseControls(mainFuse, current.mainFuseAmps);
  publishSetupMainFuse(mainFuse);
};

export const loadCapacitySettings = async () => {
  capacitySettingsLoadGeneration += 1;
  const generation = capacitySettingsLoadGeneration;
  const mutationRevision = capacitySettingsMutationRevision;
  const sourceGeneration = powerSourcePaintGeneration;
  // Publish the home scope first and independently. A transient roster/marker
  // read failure must narrow the banner to Main even if another settings read
  // later rejects and aborts the rest of the capacity refresh.
  await refreshDryRunBannerHomeScope();
  const current = await readCurrentCapacitySettings();
  // The power payload carries two runtime-owned facts settings values cannot
  // establish: last-good running scalars and whether the hard-cap key exists.
  const powerRead = await readCapacityPowerModel();
  const [powerSource, meterDeviceId] = [await getSetting(POWER_SOURCE), await getSetting(HOMEY_ENERGY_METER_DEVICE_ID)];
  // Persisted first, then the running app's own block, then the last good.
  const runtime = powerRead.state === 'resolved'
    ? powerRead.payload.capacityScalars
    : { state: 'unavailable' } as const;
  const resolved = resolveCapacityScalars(
    current,
    runtime.state === 'resolved' ? runtime.scalars : lastGoodCapacityScalars,
  );
  // Only a successfully completed newer load supersedes this snapshot. A load
  // that merely STARTED later but failed must not discard valid settings with
  // no remaining refresh guaranteed.
  if (capacitySettingsSavesInFlight > 0
    || generation < capacitySettingsAppliedGeneration
    || mutationRevision !== capacitySettingsMutationRevision) return;
  capacitySettingsAppliedGeneration = generation;
  syncLoadedLimits(current, resolved, powerRead.state === 'resolved' ? powerRead.payload.capacityTariff : undefined);
  syncAcceptedMainFuse(current);
  publishLimitUsagePower(powerRead.state === 'resolved' ? powerRead.payload : null);
  // Meter selection is independently persisted. A power-source save may fence
  // source-owned paint while this load is in flight, but it must not discard a
  // concurrent Whole-home meter refresh that this snapshot already read.
  const trimmedMeterId = typeof meterDeviceId === 'string' ? meterDeviceId.trim() : '';
  syncHomeyEnergyMeterSelection(trimmedMeterId === '' ? null : trimmedMeterId);
  syncLoadedPowerSourceForGeneration(sourceGeneration, powerSource);
  const dryRunChanged = state.dryRun !== resolved.dryRun;
  commitCapacityScalars(resolved);
  if (powerRead.state === 'resolved') {
    const configuration = powerRead.payload.hardCapConfiguration;
    if (configuration.state === 'resolved') publishHardCapRead(configuration.configured, resolved);
    else publishSetupHardCapUnavailable();
    syncMonthlyQuarterPeak(powerRead.payload.capacityPeak);
  } else publishSetupHardCapUnavailable();
  syncDryRunBannerVisibility();
  syncSettingsHubChips();
  // The banner may already have rendered from the template's defaults while
  // this load was in flight (the boot-time power read runs in parallel):
  // re-render it against the source and meter selection just painted. No-op
  // until the first power read has handed the banner a timestamp.
  refreshStaleDataBanner();
  // Refresh house-level framing from the newly loaded posture. The settings
  // event router separately refetches producer-owned device statuses.
  if (dryRunChanged) refreshPlanSurface();
};

export const refreshCapacityAfterPriceSourceChange = async (): Promise<void> => {
  invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  await loadCapacitySettings();
};

const settleCapacitySave = (): void => {
  capacitySettingsSavesInFlight -= 1;
  capacitySettingsMutationRevision += 1;
};

// Started writes have settled, and each one that landed is already in the
// settings cache. Reconcile the switches from it, as a load would, before the
// next queued save can start; keep the typed fields available for correction.
const reconcileAfterFailedCapacitySave = async (): Promise<void> => {
  const after = await readCurrentCapacitySettings().catch(() => null);
  if (after !== null) {
    const effective = resolveCapacityScalars(after, lastGoodCapacityScalars);
    const preserveGridDraft = hasUnchangedGridDraft(effective);
    commitCapacityScalars(effective);
    syncPowerLimitSwitches(effective, preserveGridDraft);
    syncDryRunBannerVisibility();
    syncSettingsHubChips();
  }
  // The Simulation page hides the banner, so its switch is the only thing
  // there that says whether PELS is simulating: it goes back to the value in force.
  syncSimulationModeControl(lastGoodCapacityScalars.dryRun);
};

const readCapacityBeforePeriodSave = async (periodMinutes: 15 | 60): Promise<CapacityScalarSettings> => {
  invalidateApiCache(SETTINGS_UI_POWER_PATH);
  const power = await readCapacityPowerModel();
  const { capacityScalars, capacityTariff } = power.state === 'resolved' ? power.payload : {};
  const scalars = capacityScalars?.state === 'resolved' ? capacityScalars.scalars : lastGoodCapacityScalars;
  if (periodMinutes === 15 && (scalars.capacityTariff || capacityTariff?.kind === 'peakHours')) {
    await loadCapacitySettings().catch((error) =>
      logSettingsError('Failed to refresh capacity settings', error, 'capacity'));
    throw new Error('Peak-hours tariffs use hourly averages.');
  }
  return scalars;
};

const saveCapacitySettingsCommand = async (
  command: CapacitySettingsCommand,
  successMessage = 'Capacity settings saved.',
) => {
  capacitySettingsMutationRevision += 1;
  const current = await readCurrentCapacitySettings();
  const stored = resolveCapacityScalars(current, command.kind === 'period'
    ? await readCapacityBeforePeriodSave(command.periodMinutes) : lastGoodCapacityScalars);
  const resolved = resolveCapacitySettingsCommand(stored, command);
  validatePowerLimitSettings(resolved);
  if (command.kind === 'peak-target' || command.kind === 'margin') {
    const checked = { ...resolved, mainFuse: readSavedMainFuse() };
    if (!await allowLimitsSave(checked, stored, hasUnchangedGridDraft(stored))) return;
  }

  capacitySettingsSavesInFlight += 1;
  try {
    // Never power_source: a hard-cap/margin/simulation save must not materialize
    // the 'flow' default for a user who never chose a source, and the select's
    // own change goes through the guarded seam (`savePowerSourceSetting`).
    await writeCapacityCommand(command, current, stored, resolved);
  } catch (caught) {
    await reconcileAfterFailedCapacitySave();
    throw caught;
  } finally {
    // A load that started while these writes were landing read a store this save
    // was still changing; settling the save retires it. The writes' own change
    // events start fresh loads, which read the settled store.
    settleCapacitySave();
  }
  // A save commits only the fields named by its command. Another save or a
  // realtime settings refresh may have established newer values for the other
  // fields while these writes were in flight; merge into that latest trusted
  // snapshot rather than restoring the pre-write read.
  publishCapacitySave(command);
  await showToast(successMessage, 'ok');
};

let limitsSaveQueue: Promise<void> = Promise.resolve();

// Each save of the block waits for the one before it, so their writes never interleave.
const queueCapacitySave = (command: CapacitySettingsCommand, successMessage: string): Promise<void> => {
  const previous = limitsSaveQueue;
  const setupKey = command.kind === 'margin' || command.kind === 'limits' ? 'peak-target' : command.kind;
  const save = trackSetupSave(setupKey, () => previous.then(
    () => saveCapacitySettingsCommand(command, successMessage),
  ));
  limitsSaveQueue = save.catch(() => undefined);
  return save;
};

export const saveSettingsLimitsSettings = async () => {
  try {
    const mainFuse = readMainFuseForm();
    const command: CapacitySettingsCommand = {
      kind: 'limits',
      mainFuse,
      ...readPowerLimitSettings(lastGoodCapacityScalars, mainFuse),
    };
    if (!(await allowLimitsSave(command, lastGoodCapacityScalars))) return;
    await queueCapacitySave(command, 'Limits & safety saved.');
  } catch (caught) {
    // A failed save must not leave a switch claiming a different control posture.
    syncPowerLimitSwitches(lastGoodCapacityScalars);
    throw caught;
  }
};

export const autoSaveSettingsLimits = async (): Promise<void> => {
  // The field's own hint says what is missing; a save now would only fail.
  if (isGridImportLimitIncomplete()) { refreshPowerLimitControls(); return; }
  try {
    await saveSettingsLimitsSettings();
  } catch (error) {
    await logSettingsError('Failed to save limits and safety settings', error, 'autoSaveSettingsLimits');
    await showToastError(error, 'Failed to save limits and safety settings.');
  }
};

/**
 * Queue a scoped Limits command behind earlier writes. The peak target command
 * records an explicit choice and shares validation with the other saves.
 */
export const saveCapacityFieldCommand = async (
  command: Exclude<CapacitySettingsCommand, { kind: 'limits' | 'simulation' }>,
  successMessage: string,
): Promise<void> => {
  try {
    await queueCapacitySave(command, successMessage);
  } catch (error) {
    // A typed field keeps its value for correction, as a form save leaves it;
    // only the switches go back to the posture in force.
    const gridSave = command.kind === 'grid-import-limit';
    if (gridSave || command.kind === 'margin' || command.kind === 'peak-target') {
      syncPowerLimitSwitches(lastGoodCapacityScalars, !gridSave && isGridImportLimitIncomplete());
    } else syncCapacityLimitControls(lastGoodCapacityScalars);
    throw error;
  }
};

export const saveCapacityPeriodSettings = (periodMinutes: 15 | 60): Promise<void> => (
  saveCapacityFieldCommand({ kind: 'period', periodMinutes }, 'Averaging period saved.')
);

// The month-peak switch saves itself, bound here beside its command like the plan-measurement subscription above.
settingsCapacityFollowMonthPeakInput?.addEventListener('change', (event) => {
  const followMonthPeak = (event.currentTarget as MdSwitchElement).selected;
  const savedToast = followMonthPeakSavedToast(followMonthPeak);
  void saveCapacityFieldCommand({ kind: 'follow-month-peak', followMonthPeak }, savedToast)
    .catch((error) => showToastError(error, FOLLOW_MONTH_PEAK_SAVE_FAILED_TOAST));
});

export const saveCapacityEnabledSettings = (capacityEnabled: boolean): Promise<void> => saveCapacityFieldCommand(
  { kind: 'capacity-enabled', capacityEnabled },
  capacityEnabled ? 'Peak demand target turned on.' : 'Peak demand target turned off.',
);

export const saveSimulationModeSettings = async (
  enabled = settingsSimulationModeInput ? settingsSimulationModeInput.selected : true,
  validatePreview?: () => void,
) => {
  if (!enabled) {
    syncSimulationModeControl(state.dryRun);
    await checkOperatingMode(readMainOperatingMode());
  }
  validatePreview?.();
  await saveCapacitySettingsCommand({ kind: 'simulation', dryRun: enabled }, 'Simulation mode updated.');
};
