import { render } from 'preact';
import type {
  SettingsUiAppliance, SettingsUiApplianceNeed, SettingsUiApplianceStatus,
} from '../../../contracts/src/settingsUi/appliances.ts';
import { asUnknownRecord, isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import {
  APPLIANCE_SETTINGS, DEFAULT_APPLIANCE_SETTINGS, isWritableApplianceSettings, readApplianceSettings,
  type ApplianceSettings, type ApplianceSettingsMap,
} from '../../../shared-domain/src/settings/applianceSettings.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { createIconToggle } from './components.ts';
import { buildNotApplicableCell, buildRedesignSwitchCell, createDeviceDetailButton } from './deviceCardCells.ts';
import { createSerializedAsyncRunner, writeFreshSetting } from './deviceDetail/settingsWrite.ts';
import { getHomeyTimezone, getSetting } from './homey.ts';
import { HomeyApiKeyAccessController } from './homeyApiKeyAccess.ts';
import { logSettingsWarn } from './logging.ts';
import { isMainPriceOnly } from './operatingMode.ts';
import { state } from './state.ts';
import { formatDayFirstInTimeZone, formatTimeInTimeZone } from './zonedDateFormat.ts';
import {
  ApplianceDetail, applianceNeedLine, applianceStatusText, needsHomeyApiKey,
} from './views/ApplianceDetail.tsx';

/** Fired when the appliances or their settings change, so the list and an open page repaint. */
export const APPLIANCES_UPDATED = 'appliances-updated';
const PAGE_MOUNT_ID = 'device-detail-appliance';
const PANEL_ID = 'device-detail-panel';

// Keyed by the contract's own unions, so a value the runtime starts sending
// cannot be missing here: an unknown value would reject the whole list.
type UnstartedReason = NonNullable<Extract<SettingsUiApplianceStatus, { kind: 'idle' }>['unstarted']>['reason'];
const NEEDS: readonly unknown[] = Object.keys({
  none: true,
  homey_api_key: true,
  flow_permission: true,
  app_action: true,
  remote_start: true,
  machine_not_ready: true,
  rearm_remote_start: true,
  unavailable: true,
} satisfies Record<SettingsUiApplianceNeed, true>);
const UNSTARTED_REASONS: readonly unknown[] = Object.keys({
  not_started: true, start_refused: true, cancelled: true, simulated_start: true,
} satisfies Record<UnstartedReason, true>);
const STATUS_KINDS: readonly unknown[] = Object.keys({
  idle: true, armed: true, starting: true, running: true, paused: true, done: true, unavailable: true,
} satisfies Record<SettingsUiApplianceStatus['kind'], true>);

const isOptionalUnstarted = (value: unknown): boolean => {
  const unstarted = asUnknownRecord(value);
  return value === undefined
    || (unstarted !== null && UNSTARTED_REASONS.includes(unstarted.reason) && Number.isFinite(unstarted.atMs));
};

const isOptionalTarget = (value: unknown): boolean => {
  const target = asUnknownRecord(value);
  return value === undefined
    || (target !== null && Number.isFinite(target.atMs) && typeof target.mayFinishLate === 'boolean');
};

const isArmedStart = (value: unknown): boolean => {
  const start = asUnknownRecord(value);
  return start !== null && (
    start.kind === 'choosing' || start.kind === 'waiting_for_prices' || start.kind === 'waiting_for_room'
    || (start.kind === 'planned' && Number.isFinite(start.atMs))
  );
};

type PausedBy = Extract<SettingsUiApplianceStatus, { kind: 'paused' }>['by'];
const PAUSED_BY: readonly unknown[] = Object.keys({ pels: true, machine: true } satisfies Record<PausedBy, true>);

const isStatus = (value: unknown): value is SettingsUiApplianceStatus => {
  const status = asUnknownRecord(value);
  if (!status || !STATUS_KINDS.includes(status.kind)) return false;
  switch (status.kind) {
    case 'done': return Number.isFinite(status.endedAtMs);
    case 'idle': return isOptionalUnstarted(status.unstarted);
    case 'starting': return isOptionalTarget(status.target);
    case 'running': return isOptionalTarget(status.target)
      && (status.startedAtMs === undefined || Number.isFinite(status.startedAtMs));
    case 'armed': return Number.isFinite(status.readyByMs) && isArmedStart(status.start);
    case 'paused': return PAUSED_BY.includes(status.by);
    default: return true;
  }
};

const isAppliance = (entry: unknown): entry is SettingsUiAppliance => {
  const appliance = asUnknownRecord(entry);
  return typeof appliance?.id === 'string' && appliance.id.length > 0 && typeof appliance.name === 'string'
    && typeof appliance.canPause === 'boolean' && NEEDS.includes(appliance.need) && isStatus(appliance.status);
};

const notifyAppliancesUpdated = (): void => {
  document.dispatchEvent(new CustomEvent(APPLIANCES_UPDATED));
};

const loadApplianceSettings = async (): Promise<void> => {
  try {
    state.applianceSettings = readApplianceSettings(await getSetting(APPLIANCE_SETTINGS));
  } catch (error) {
    // The last accepted settings stay; the next devices read tries again.
    await logSettingsWarn('Failed to read appliance settings', error, 'appliances');
  }
};

/**
 * Take the appliances from a `/ui_devices` payload. A scoped (sub-home) read
 * carries none and clears them; a malformed list keeps the last accepted one.
 * Their settings are read from `appliance_settings`, which the bootstrap serves.
 */
export async function acceptAppliancesPayload(payload: unknown): Promise<void> {
  const listedBefore = state.appliances.length > 0;
  const record = asUnknownRecord(payload);
  const appliances = record?.appliances;
  if (record?.homeScope !== undefined || appliances === undefined) {
    state.appliances = [];
  } else if (Array.isArray(appliances) && appliances.every(isAppliance)) {
    state.appliances = appliances;
  } else {
    await logSettingsWarn('Ignored a malformed appliance list', undefined, 'appliances');
  }
  // A save in flight owns the shown settings until it commits or rolls back.
  if (state.appliances.length > 0 && savesInFlight === 0) await loadApplianceSettings();
  if (listedBefore || state.appliances.length > 0) notifyAppliancesUpdated();
}

export const findAppliance = (deviceId: string): SettingsUiAppliance | undefined => (
  state.appliances.find(({ id }) => id === deviceId)
);

const settingsFor = (deviceId: string): ApplianceSettings => (
  state.applianceSettings[deviceId] ?? DEFAULT_APPLIANCE_SETTINGS
);

const formatHomeTime = (atMs: number, withDate = false): string => {
  const at = new Date(atMs);
  const zone = getHomeyTimezone();
  const time = formatTimeInTimeZone(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, zone);
  return withDate ? `${formatDayFirstInTimeZone(at, { day: 'numeric', month: 'short' }, zone)} ${time}` : time;
};

/** One appliance's settings with a patch applied; a cleared Maximum power leaves the key out. */
const patched = (entry: ApplianceSettings, patch: Partial<ApplianceSettings>): ApplianceSettings => {
  const { maximumW, ...rest } = { ...entry, ...patch };
  return maximumW === undefined ? rest : { ...rest, maximumW };
};

const runSerialized = createSerializedAsyncRunner();
let savesInFlight = 0;


/** Write one appliance's settings into the fresh map: shown at once, put back when the write fails. */
export async function saveApplianceSettings(deviceId: string, patch: Partial<ApplianceSettings>): Promise<void> {
  const previous = state.applianceSettings;
  state.applianceSettings = { ...previous, [deviceId]: patched(settingsFor(deviceId), patch) };
  notifyAppliancesUpdated();
  savesInFlight += 1;
  await runSerialized(async () => writeFreshSetting<ApplianceSettingsMap>({
    key: APPLIANCE_SETTINGS,
    context: 'appliances',
    logMessage: 'Failed to update appliance settings',
    toastMessage: 'Failed to save the appliance settings.',
    fallbackValue: previous,
    readFresh: (value) => (isUnknownRecord(value) ? readApplianceSettings(value) : null),
    mutate: (current) => {
      const next = { ...current, [deviceId]: patched(current[deviceId] ?? DEFAULT_APPLIANCE_SETTINGS, patch) };
      if (!isWritableApplianceSettings(next)) throw new Error('These appliance settings cannot be saved.');
      return next;
    },
    commit: (settings) => {
      state.applianceSettings = settings;
      notifyAppliancesUpdated();
    },
    rollback: () => {
      state.applianceSettings = previous;
      notifyAppliancesUpdated();
    },
  })).finally(() => { savesInFlight -= 1; });
}

// --- Devices list --------------------------------------------------------

/** A line in the row's reason list; `supporting` sets it at the card's supporting size. */
const rowLine = (text: string, data: 'applianceStatus' | 'applianceNeed', supporting = false): HTMLElement => {
  const line = document.createElement('p');
  line.className = supporting ? 'pels-device-card__reasons pels-text-card-supporting' : 'pels-device-card__reasons';
  line.dataset[data] = '';
  line.textContent = text;
  return line;
};

const buildNameCell = (appliance: SettingsUiAppliance, name: string, enabled: boolean): HTMLElement => {
  const nameCell = document.createElement('div');
  nameCell.className = 'pels-device-card__name device-row__name entity-name';
  const title = document.createElement('span');
  title.className = 'device-row__title';
  title.textContent = name;
  nameCell.append(title, rowLine(applianceStatusText(appliance.status, formatHomeTime), 'applianceStatus', true));
  const need = applianceNeedLine(appliance, enabled);
  if (need !== null) nameCell.appendChild(rowLine(need, 'applianceNeed'));
  return nameCell;
};

const buildApplianceRow = (appliance: SettingsUiAppliance): HTMLElement => {
  const { id } = appliance;
  const name = formatDisplayDeviceName(appliance.name);
  const { enabled } = settingsFor(id);
  const row = document.createElement('div');
  row.className = 'pels-device-card__row';
  row.dataset.deviceId = id;
  row.dataset.applianceId = id;
  const startToggle = createIconToggle({
    iconTemplateId: 'pels-icon-managed',
    title: `Let PELS start ${name}`,
    checked: enabled,
    onChange: (checked) => saveApplianceSettings(id, { enabled: checked }),
  });
  row.append(
    buildNameCell(appliance, name, enabled),
    buildRedesignSwitchCell(startToggle, false, `Let PELS start ${name}`),
    buildNotApplicableCell(appliance.canPause
      ? 'PELS pauses an appliance only as a last resort, set on its page.'
      : 'PELS does not limit this appliance.'),
    buildNotApplicableCell('PELS starts the program at the cheapest time.'),
    createDeviceDetailButton(id, appliance.name),
  );
  return row;
};

/** The Devices list's Appliances group, after the class groups; `null` when none was found. */
export function buildApplianceGroupCard(): HTMLElement | null {
  if (state.appliances.length === 0) return null;
  const card = document.createElement('section');
  card.className = 'pels-surface-card plan-card pels-device-card';
  card.dataset.deviceClass = 'appliances';
  const header = document.createElement('header');
  header.className = 'plan-card__header pels-device-card__header';
  const titleWrap = document.createElement('div');
  titleWrap.className = 'plan-card__title-wrap';
  const heading = document.createElement('h3');
  heading.className = 'pels-text-card-title';
  heading.textContent = 'Appliances';
  titleWrap.appendChild(heading);
  header.appendChild(titleWrap);
  const grid = document.createElement('div');
  grid.className = 'pels-device-card__grid';
  [...state.appliances].sort((a, b) => a.name.localeCompare(b.name))
    .forEach((appliance) => grid.appendChild(buildApplianceRow(appliance)));
  card.append(header, grid);
  return card;
}

/** Append the Appliances group; `false` when no appliance was found. */
export function appendApplianceGroup(parent: Node): boolean {
  const card = buildApplianceGroupCard();
  if (card) parent.appendChild(card);
  return card !== null;
}

// --- Device page -----------------------------------------------------------

let openApplianceId: string | null = null;
let keyAccess: HomeyApiKeyAccessController | null = null;
let keyAccessLoaded = false;

const paintPage = (): void => {
  const mount = document.getElementById(PAGE_MOUNT_ID);
  if (!mount || openApplianceId === null || keyAccess === null) return;
  const appliance = findAppliance(openApplianceId);
  if (!appliance) return;
  const deviceId = appliance.id;
  if (!keyAccessLoaded && needsHomeyApiKey(appliance)) {
    keyAccessLoaded = true;
    void keyAccess.load();
  }
  render(
    <ApplianceDetail
      key={deviceId}
      appliance={appliance}
      settings={settingsFor(deviceId)}
      priceOnly={isMainPriceOnly()}
      keyAccess={keyAccess.props()}
      formatTime={formatHomeTime}
      onChange={(patch) => { void saveApplianceSettings(deviceId, patch); }}
    />,
    mount,
  );
};

/**
 * Show an appliance on the device page: the panel is marked so every section
 * of a managed device stays hidden, and the one appliance section is painted.
 * The caller has already cleared the previous device's page.
 */
export function openApplianceDetail(deviceId: string): boolean {
  const appliance = findAppliance(deviceId);
  const mount = document.getElementById(PAGE_MOUNT_ID);
  if (!appliance || !mount) return false;
  openApplianceId = deviceId;
  keyAccess = new HomeyApiKeyAccessController(paintPage);
  keyAccessLoaded = false;
  document.getElementById(PANEL_ID)?.setAttribute('data-appliance-page', '');
  mount.hidden = false;
  render(null, mount);
  paintPage();
  return true;
}

export function closeApplianceDetail(): void {
  if (openApplianceId === null) return;
  openApplianceId = null;
  keyAccess = null;
  document.getElementById(PANEL_ID)?.removeAttribute('data-appliance-page');
  const mount = document.getElementById(PAGE_MOUNT_ID);
  if (mount) {
    render(null, mount);
    mount.hidden = true;
  }
}

/**
 * Repaint an open appliance page after the appliances changed. `false` when
 * the open appliance is no longer listed, so the caller closes the page.
 */
export function refreshApplianceDetail(): boolean {
  if (openApplianceId === null) return true;
  if (!findAppliance(openApplianceId)) return false;
  paintPage();
  return true;
}
