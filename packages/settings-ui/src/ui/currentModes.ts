import {
  CAPACITY_PRIORITIES,
  MAIN_HOME_ID,
  MODE_CATALOG_INITIALIZED,
  MODE_DEVICE_TARGETS,
  OPERATING_MODE_SETTING,
  homeScopedSettingsKey,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { DEFAULT_MODE_NAME } from '../../../shared-domain/src/modeLabels.ts';
import { MAIN_HOME_NAME } from './homeScopeCopy.ts';
import { getSetting, setSetting } from './homey.ts';
import {
  areMeterAreasInUse,
  getHomeScope,
  readHomeMembership,
  subscribeToHomeScope,
} from './homeScope.ts';
import { logSettingsError } from './logging.ts';
import { showToast, showToastError } from './toast.ts';
import { parseModeNumberMap, readModeDeviceTargetsSetting } from './modeCatalogMaps.ts';
import {
  renderCurrentModesView,
  type CurrentModeRow,
} from './views/CurrentModesView.tsx';

const MOUNT_ID = 'current-modes-root';
const HUB_CHIP_ID = 'settings-nav-chip-modes';
let generation = 0;
let latestRows: readonly CurrentModeRow[] = [];
const activeModeWriteTails = new Map<string, Promise<void>>();
const persistedModes = new Map<string, string>();
const activeModeWriteVersions = new Map<string, number>();
let refreshAfterWritesScheduled = false;

const advanceWriteVersion = (homeId: string): void => {
  activeModeWriteVersions.set(homeId, (activeModeWriteVersions.get(homeId) ?? 0) + 1);
};

const scheduleRefreshAfterWrites = (): void => {
  if (refreshAfterWritesScheduled) return;
  refreshAfterWritesScheduled = true;
  const tails = [...new Set(activeModeWriteTails.values())];
  void Promise.allSettled(tails).then(() => {
    refreshAfterWritesScheduled = false;
    return refreshCurrentModes();
  });
};

const persistActiveModeInOrder = (
  homeId: string,
  task: () => Promise<void>,
): void => {
  const previous = activeModeWriteTails.get(homeId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (activeModeWriteTails.get(homeId) === next) activeModeWriteTails.delete(homeId);
    });
  activeModeWriteTails.set(homeId, next);
};

const readRow = async (homeId: string, homeName: string): Promise<CurrentModeRow> => {
  try {
    const [activeRaw, prioritiesRaw, targetsRaw, initializedRaw] = await Promise.all([
      getSetting(homeScopedSettingsKey(OPERATING_MODE_SETTING, homeId)),
      getSetting(homeScopedSettingsKey(CAPACITY_PRIORITIES, homeId)),
      getSetting(homeScopedSettingsKey(MODE_DEVICE_TARGETS, homeId)),
      getSetting(homeScopedSettingsKey(MODE_CATALOG_INITIALIZED, homeId)),
    ]);
    // A just-created meter area can appear in /ui_homes one settings event
    // before its runtime bundle persists the initial catalog. Treat the
    // completely unwritten state as the real default Home mode. A partial or
    // malformed catalog remains unavailable so we never hide corruption.
    const isAbsent = (value: unknown): boolean => value === null || value === undefined;
    const catalogUnwritten = homeId !== MAIN_HOME_ID
      && isAbsent(prioritiesRaw)
      && isAbsent(targetsRaw)
      && isAbsent(activeRaw)
      && isAbsent(initializedRaw);
    if (homeId !== MAIN_HOME_ID && !catalogUnwritten && initializedRaw !== true) {
      throw new Error('Mode catalog unavailable');
    }
    const priorities = catalogUnwritten
      ? { [DEFAULT_MODE_NAME]: {} }
      : parseModeNumberMap(prioritiesRaw, homeId === MAIN_HOME_ID);
    const targets = catalogUnwritten
      ? { [DEFAULT_MODE_NAME]: {} }
      : readModeDeviceTargetsSetting(targetsRaw, homeId === MAIN_HOME_ID);
    if (priorities === null || targets === null) throw new Error('Mode catalog unavailable');
    const modes = new Set([...Object.keys(priorities), ...Object.keys(targets)]);
    const active = typeof activeRaw === 'string' && activeRaw.trim()
      ? activeRaw.trim()
      : DEFAULT_MODE_NAME;
    modes.add(active);
    return {
      homeId,
      homeName,
      mode: active,
      modes: [...modes].sort((left, right) => left.localeCompare(right)),
      unavailable: false,
    };
  } catch {
    return {
      homeId,
      homeName,
      mode: DEFAULT_MODE_NAME,
      modes: [DEFAULT_MODE_NAME],
      unavailable: true,
    };
  }
};

/**
 * The Settings hub's Modes chip: the active mode, only while it is one honest
 * answer. That is one home, or every home on the same mode. A home whose
 * catalog could not be read carries a placeholder mode, so it voids the answer.
 */
export const resolveHubModeChipLabel = (rows: readonly CurrentModeRow[]): string | null => {
  const mode = rows[0]?.mode;
  if (mode === undefined || rows.some((row) => row.unavailable)) return null;
  return rows.every((row) => row.mode === mode) ? mode : null;
};

const syncHubModeChip = (rows: readonly CurrentModeRow[]): void => {
  const chip = document.getElementById(HUB_CHIP_ID);
  if (!chip) return;
  const label = resolveHubModeChipLabel(rows);
  chip.hidden = label === null;
  chip.textContent = label ?? '';
  // A long mode name ellipsizes in the chip; the full name stays readable.
  if (label === null) chip.removeAttribute('title');
  else chip.title = label;
};

// The rows hold every home: the hub chip, renames and write rollbacks need them
// all. The Modes page card shows only the home its picker selects, the same
// selection Edit mode reads; with no meter areas that is the Main home. The
// picker names the shown home, so the card names it only when there is none.
const renderRows = (rows: readonly CurrentModeRow[]): void => {
  latestRows = rows;
  syncHubModeChip(rows);
  const mount = document.getElementById(MOUNT_ID);
  if (!mount) return;
  const { selectedHomeId } = getHomeScope();
  renderCurrentModesView(mount, {
    row: rows.find((row) => row.homeId === selectedHomeId) ?? null,
    showHomeName: !areMeterAreasInUse(),
    onChange: (homeId, mode) => {
      advanceWriteVersion(homeId);
      renderRows(latestRows.map((row) => (
        row.homeId === homeId ? { ...row, mode } : row
      )));
      persistActiveModeInOrder(homeId, async () => {
        try {
          await setSetting(homeScopedSettingsKey(OPERATING_MODE_SETTING, homeId), mode);
        } catch (error) {
          advanceWriteVersion(homeId);
          const persistedMode = persistedModes.get(homeId);
          renderRows(latestRows.map((row) => (
            row.homeId === homeId && row.mode === mode && persistedMode
              ? { ...row, mode: persistedMode }
              : row
          )));
          await logSettingsError('Failed to set active mode', error, 'currentModes');
          void showToastError(error, 'Failed to set active mode.');
          return;
        }
        persistedModes.set(homeId, mode);
        advanceWriteVersion(homeId);
        void showToast(`Active mode set to ${mode}`, 'ok');
      });
    },
  });
};

export const applyCurrentModeRename = (
  homeId: string,
  oldName: string,
  newName: string,
): void => {
  if (persistedModes.get(homeId) === oldName) persistedModes.set(homeId, newName);
  renderRows(latestRows.map((row) => {
    if (row.homeId !== homeId) return row;
    return {
      ...row,
      mode: row.mode === oldName ? newName : row.mode,
      modes: row.modes
        .map((mode) => (mode === oldName ? newName : mode))
        .sort((left, right) => left.localeCompare(right)),
    };
  }));
};

export const refreshCurrentModes = async (): Promise<void> => {
  generation += 1;
  const run = generation;
  const homes = [
    { homeId: MAIN_HOME_ID, homeName: MAIN_HOME_NAME },
    ...getHomeScope().areas.map((area) => ({ homeId: area.homeId, homeName: area.name })),
  ];
  const writeVersions = new Map(homes.map(({ homeId }) => [
    homeId,
    activeModeWriteVersions.get(homeId) ?? 0,
  ]));
  const rows = await Promise.all(homes.map((home) => readRow(home.homeId, home.homeName)));
  if (run !== generation) return;
  const overlapsWrite = homes.some(({ homeId }) => (
    activeModeWriteTails.has(homeId)
    || (activeModeWriteVersions.get(homeId) ?? 0) !== writeVersions.get(homeId)
  ));
  if (overlapsWrite) {
    scheduleRefreshAfterWrites();
    return;
  }
  rows.forEach((row) => {
    if (!row.unavailable) persistedModes.set(row.homeId, row.mode);
  });
  renderRows(rows);
};

const refreshCurrentModesForMembership = (): void => {
  const membership = readHomeMembership();
  if (membership.state === 'resolved') {
    void refreshCurrentModes();
    return;
  }
  if (membership.state === 'unavailable') {
    renderRows([{
      homeId: MAIN_HOME_ID,
      homeName: MAIN_HOME_NAME,
      mode: DEFAULT_MODE_NAME,
      modes: [DEFAULT_MODE_NAME],
      unavailable: true,
    }]);
  }
};

export const initCurrentModes = (): void => {
  subscribeToHomeScope(() => {
    // Show the newly selected home at once: a refresh that overlaps a mode
    // write waits for the write before it renders.
    if (latestRows.length > 0) renderRows(latestRows);
    refreshCurrentModesForMembership();
  });
  refreshCurrentModesForMembership();
};
