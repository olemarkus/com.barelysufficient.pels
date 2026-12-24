import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
import { SETTINGS_UI_HOMES_PATH } from '../../contracts/src/settingsUiHomes';
import { DEVICE_HOME_ASSIGNMENTS, HOMES_CONFIG } from '../../shared-domain/src/settings/settingsKeys';
import { createHomeyMock } from './helpers/homeyApiMock';
import { mockDeviceListCollaborators } from './helpers/deviceListCollaborators.ts';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../shared-domain/src/settings/continuousBatteryPlan.ts';

/* Meter-area badges on Devices, and owner filtering on the Modes list. */

const flushPromises = () => new Promise<void>((resolve) => {
  setTimeout(() => resolve(), 0);
});

const RENTAL = 'h_11111111';
const ANNEX = 'h_22222222';

const buildHomesPayload = (overrides: Record<string, unknown> = {}) => ({
  homes: [
    {
      homeId: RENTAL, name: 'Leilighet i underetasjen', rootZoneId: 'z_rental', meterDeviceId: 'm1',
    },
    {
      homeId: ANNEX, name: 'Annex', rootZoneId: 'z_annex', meterDeviceId: 'm2',
    },
  ],
  membershipByDeviceId: {
    'dev-rental': { homeId: RENTAL, source: 'zone' },
    'dev-annex': { homeId: ANNEX, source: 'pin' },
    'dev-main': { homeId: 'main', source: 'fallback' },
  },
  zoneTree: null,
  hasSubHomes: true,
  configDegraded: false,
  ...overrides,
});

const buildDevice = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => (withDescriptorIdentity<SettingsUiDeviceSnapshot>({ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
  id: 'dev-main',
  name: 'Hall heater',
  deviceClass: 'heater',
  deviceType: 'temperature',
  targets: [{ id: 'target_temperature', value: 20, unit: '°C', step: 0.5 }],
  binaryControl: { on: true },
  ...overrides,
}));

const THREE_DEVICES = [
  buildDevice({ id: 'dev-rental', name: 'Rental panel' }),
  buildDevice({ id: 'dev-annex', name: 'Annex panel' }),
  buildDevice({ id: 'dev-main', name: 'Hall heater' }),
];

const setupDevicesDom = () => {
  document.body.innerHTML = `
    <div id="device-card-list"></div>
    <p id="empty-state" hidden></p><p id="no-homey-devices" hidden></p><div id="missing-device-card"></div>
    <button id="refresh-button"></button>
  `;
};

const setupModesDom = () => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <md-filled-select id="mode-select" data-test-value="Home"></md-filled-select>
    <md-filled-select id="active-mode-select"></md-filled-select>
    <div id="priority-list"></div>
    <p id="priority-empty" hidden></p>
    <md-filled-text-field id="mode-new"></md-filled-text-field>
  `;
};

/** Wire the Homey client and prime the badge index from a `ui_homes` payload. */
const primeBadges = async (homes: unknown) => {
  const homey = createHomeyMock({ uiState: { homes } });
  const homeyModule = await import('../src/ui/homey.ts');
  homeyModule.setHomeyClient(homey);
  const { refreshHomeBadges } = await import('../src/ui/homeBadges.ts');
  await refreshHomeBadges();
  return homey;
};

describe('home badge index resolution', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('badges nothing on a single-home install', async () => {
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    expect(resolveHomeBadgeRead({
      homes: [], membershipByDeviceId: {}, hasSubHomes: false, configDegraded: false,
    })).toEqual({
      status: 'resolved',
      index: { areaNameByHomeId: {}, areaHomeIdByDeviceId: {} },
    });
  });

  it('classifies a degraded snapshot as unavailable rather than an empty index', async () => {
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    // `configDegraded` payloads may carry empty/stale homes data the runtime
    // cannot vouch for (suspect store read, boot window) — resolving one would
    // let it replace a good index. Only a literal `false` is a vouch, so a
    // flagless payload is unavailable too.
    expect(resolveHomeBadgeRead(buildHomesPayload({ configDegraded: true }))).toEqual({ status: 'unavailable' });
    expect(resolveHomeBadgeRead(buildHomesPayload({ configDegraded: undefined }))).toEqual({ status: 'unavailable' });
  });

  it('classifies a vouched payload with a missing or junk flag as unavailable, not an empty index', async () => {
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    // `configDegraded: false` vouches for the snapshot, but a MISSING or
    // non-boolean `hasSubHomes` is a partial/malformed payload (truncated
    // serve) — not an affirmation that no areas are configured. Resolving it
    // to the empty index would clear every badge.
    expect(resolveHomeBadgeRead(buildHomesPayload({ hasSubHomes: undefined }))).toEqual({ status: 'unavailable' });
    expect(resolveHomeBadgeRead(buildHomesPayload({ hasSubHomes: 1 }))).toEqual({ status: 'unavailable' });
    // Boolean `false` remains a vouched no-badging read (single-home) and must
    // keep RESOLVING to the empty index — the gate narrows to a typed boolean
    // without breaking stale-badge clearing.
    expect(resolveHomeBadgeRead(buildHomesPayload({ hasSubHomes: false })).status).toBe('resolved');
  });

  it('classifies a malformed active badge collection as unavailable, not a cleared index', async () => {
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    // The flag vouches that meter areas exist, so the collections carrying
    // them have to be present. A truncated serve that drops `homes` would clear
    // every badge; one that drops `membershipByDeviceId` would re-badge every
    // device as Main home. Both state something the payload never carried, so
    // both take the same abandon-grace as a malformed flag.
    expect(resolveHomeBadgeRead(buildHomesPayload({ homes: undefined }))).toEqual({ status: 'unavailable' });
    expect(resolveHomeBadgeRead(buildHomesPayload({ homes: 'h_11111111' }))).toEqual({ status: 'unavailable' });
    expect(resolveHomeBadgeRead(buildHomesPayload({ membershipByDeviceId: undefined })))
      .toEqual({ status: 'unavailable' });
    // An array is not a membership map either — `{}`-shaped reads only.
    expect(resolveHomeBadgeRead(buildHomesPayload({ membershipByDeviceId: [] })))
      .toEqual({ status: 'unavailable' });
    // `hasSubHomes: true` promised at least one area, so a list that yields
    // none — empty, or every entry unusable — contradicts its own flags and is
    // the same defect as a missing list.
    expect(resolveHomeBadgeRead(buildHomesPayload({ homes: [] }))).toEqual({ status: 'unavailable' });
    expect(resolveHomeBadgeRead(buildHomesPayload({ homes: [{ homeId: '', name: 'Nameless id' }, 'junk'] })))
      .toEqual({ status: 'unavailable' });
    // An empty membership map is NOT malformed: with areas configured, every
    // device may still legitimately belong to the Main home.
    expect(resolveHomeBadgeRead(buildHomesPayload({ membershipByDeviceId: {} }))).toEqual({
      status: 'resolved',
      index: {
        areaNameByHomeId: { [RENTAL]: 'Leilighet i underetasjen', [ANNEX]: 'Annex' },
        areaHomeIdByDeviceId: {},
      },
    });
  });

  it('keeps the last-good index when a vouched payload drops the membership map', async () => {
    await primeBadges(buildHomesPayload());
    const { refreshHomeBadges, resolveHomeBadge } = await import('../src/ui/homeBadges.ts');
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(createHomeyMock({
      // Healthy flags, active areas, but the membership map never arrived. The
      // old fallback read that as "every device is Main home" and overwrote a
      // good index with it.
      uiState: { homes: buildHomesPayload({ membershipByDeviceId: undefined }) },
    }));

    await refreshHomeBadges();

    expect(resolveHomeBadge('dev-rental')?.label).toBe('Leilighet i underetasjen');
  });

  it('keeps the last-good index when a vouched payload arrives with a missing flag', async () => {
    await primeBadges(buildHomesPayload());
    const { refreshHomeBadges, resolveHomeBadge } = await import('../src/ui/homeBadges.ts');
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(createHomeyMock({
      // `configDegraded: false` but no `hasSubHomes`: a partial payload must
      // not overwrite the good index and re-badge every device as Main home.
      uiState: { homes: buildHomesPayload({ hasSubHomes: undefined }) },
    }));

    await refreshHomeBadges();

    expect(resolveHomeBadge('dev-rental')?.label).toBe('Leilighet i underetasjen');
  });

  it('drops malformed entries and memberships naming an unlisted home', async () => {
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    const read = resolveHomeBadgeRead(buildHomesPayload({
      homes: [
        { homeId: RENTAL, name: 'Rental unit', rootZoneId: 'z', meterDeviceId: null },
        { homeId: '', name: 'Nameless id' },
        { homeId: ANNEX, name: 42 },
      ],
      membershipByDeviceId: {
        'dev-rental': { homeId: RENTAL, source: 'zone' },
        'dev-annex': { homeId: ANNEX, source: 'zone' },
        'dev-broken': 'not-an-object',
      },
    }));
    expect(read).toEqual({
      status: 'resolved',
      index: {
        areaNameByHomeId: { [RENTAL]: 'Rental unit' },
        // The annex is not a listed area, so its device reads as Main home
        // rather than carrying a raw home id.
        areaHomeIdByDeviceId: { 'dev-rental': RENTAL },
      },
    });
  });

  it('resolves a blank-named area to the canonical "Meter area" label instead of dropping it', async () => {
    // Persisted areas may carry an empty or whitespace-only name; the
    // terminology contract renders those as "Meter area". Dropping the entry
    // would strip a valid area's badges; keeping raw whitespace would render
    // an invisible label.
    const { resolveHomeBadgeRead } = await import('../src/ui/homeBadges.ts');
    const read = resolveHomeBadgeRead(buildHomesPayload({
      homes: [
        { homeId: RENTAL, name: '', rootZoneId: 'z', meterDeviceId: null },
        { homeId: ANNEX, name: '   ', rootZoneId: 'z2', meterDeviceId: null },
      ],
      membershipByDeviceId: {
        'dev-rental': { homeId: RENTAL, source: 'zone' },
      },
    }));
    expect(read).toEqual({
      status: 'resolved',
      index: {
        areaNameByHomeId: {
          [RENTAL]: 'Meter area',
          [ANNEX]: 'Meter area',
        },
        areaHomeIdByDeviceId: { 'dev-rental': RENTAL },
      },
    });
  });

  it('keeps the last-good index when the ui_homes read fails', async () => {
    const logSettingsError = vi.fn().mockResolvedValue(undefined);
    vi.doMock('../src/ui/logging.ts', () => ({ logSettingsError, logSettingsWarn: vi.fn() }));
    await primeBadges(buildHomesPayload());
    const { refreshHomeBadges, resolveHomeBadge } = await import('../src/ui/homeBadges.ts');
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(createHomeyMock({
      apiHandlers: {
        [`GET ${SETTINGS_UI_HOMES_PATH}`]: () => {
          throw new Error('transport down');
        },
      },
    }));

    await refreshHomeBadges();

    // A blanked index would re-badge every device as Main home — a lie the
    // owner cannot distinguish from a real re-home.
    expect(resolveHomeBadge('dev-rental')?.label).toBe('Leilighet i underetasjen');
    expect(logSettingsError).toHaveBeenCalled();
  });

  it('keeps the last-good index when the homes snapshot is degraded', async () => {
    const homey = await primeBadges(buildHomesPayload());
    const { refreshHomeBadges, resolveHomeBadge } = await import('../src/ui/homeBadges.ts');
    // Suspect store read / boot window: the runtime serves `configDegraded`
    // over an empty cache while the real meter areas are still persisted.
    // Trusting it would re-badge every device as Main home — same abandon-grace
    // as the failed read above.
    homey.__uiState.homes = buildHomesPayload({
      homes: [], membershipByDeviceId: {}, hasSubHomes: false, configDegraded: true,
    });

    await refreshHomeBadges();

    expect(resolveHomeBadge('dev-rental')?.label).toBe('Leilighet i underetasjen');
  });

  it('discards an older ui_homes answer that settles after a newer one', async () => {
    // The device-list fetch and a homes_config notification can overlap; the
    // reads may settle out of order, and the older answer landing last must
    // not overwrite the newer index with a pre-edit membership view.
    const settlers: Array<(payload: unknown) => void> = [];
    const homey = createHomeyMock({
      apiHandlers: {
        [`GET ${SETTINGS_UI_HOMES_PATH}`]: () => new Promise((resolve) => {
          settlers.push(resolve);
        }),
      },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { refreshHomeBadges, resolveHomeBadge } = await import('../src/ui/homeBadges.ts');

    const older = refreshHomeBadges();
    const newer = refreshHomeBadges();
    expect(settlers).toHaveLength(2);
    // The newer read settles first, serving the post-rename roster...
    settlers[1]?.(buildHomesPayload({
      homes: [{
        homeId: RENTAL, name: 'Utleiedel', rootZoneId: 'z_rental', meterDeviceId: 'm1',
      }],
    }));
    await newer;
    // ...then the older, pre-rename answer lands last.
    settlers[0]?.(buildHomesPayload());
    await older;

    expect(resolveHomeBadge('dev-rental')?.label).toBe('Utleiedel');
  });
});

describe('home badge chip', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.replaceChildren();
  });

  it('names the area, names Main home for the complement, and bounds a long name', async () => {
    await primeBadges(buildHomesPayload());
    const { appendHomeBadge } = await import('../src/ui/homeBadges.ts');

    const host = document.createElement('div');
    appendHomeBadge(host, 'dev-rental');
    appendHomeBadge(host, 'dev-main');
    const [area, main] = Array.from(host.querySelectorAll<HTMLElement>('.pels-home-badge'));

    expect(area?.textContent).toBe('Leilighet i underetasjen');
    expect(area?.dataset.tone).toBe('outline');
    // The badge layers on the canonical chip primitive; `.pels-home-badge`
    // carries the width bound that keeps a long name inside a 320 px viewport.
    expect(area?.classList.contains('plan-chip')).toBe(true);
    expect(area?.getAttribute('data-tooltip')).toBe(
      'This device belongs to “Leilighet i underetasjen” and counts against that meter.',
    );
    expect(main?.textContent).toBe('Main home');
    expect(main?.getAttribute('data-tooltip')).toBe('This device belongs to the Main home.');
  });

  it('renders no badge at all on a single-home install', async () => {
    await primeBadges({
      homes: [], membershipByDeviceId: {}, zoneTree: null, hasSubHomes: false, configDegraded: false,
    });
    const { appendHomeBadge } = await import('../src/ui/homeBadges.ts');
    const host = document.createElement('div');
    appendHomeBadge(host, 'dev-main');
    expect(host.children.length).toBe(0);
  });
});

describe('devices list home badges', () => {
  beforeEach(() => {
    vi.resetModules();
    setupDevicesDom();
    mockDeviceListCollaborators();
  });

  it('badges every row after fetching membership independently of the device payload', async () => {
    const homey = createHomeyMock({ uiState: { homes: buildHomesPayload(), devices: THREE_DEVICES } });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices, renderDevices } = await import('../src/ui/devices.ts');
    const { state } = await import('../src/ui/state.ts');
    state.initialLoadComplete = true;
    state.budgetExemptMap = {};

    await getTargetDevices();
    await flushPromises();
    // Membership starts with the device read, but remains independent so it
    // cannot hold the device payload hostage.
    const homesCalls = () => (homey.api as ReturnType<typeof vi.fn>).mock.calls
      .filter((call) => call[0] === 'GET' && call[1] === '/ui_homes');
    expect(homesCalls()).toHaveLength(1);

    // Once resolved, membership changes arrive as settings events, so later
    // device reads do not read the meter areas again.
    homeyModule.invalidateApiCache('/ui_devices');
    await getTargetDevices();
    await flushPromises();
    expect(homesCalls()).toHaveLength(1);

    renderDevices(THREE_DEVICES);

    const badgeFor = (deviceId: string) => document
      .querySelector(`[data-device-id="${deviceId}"] .pels-home-badge`)?.textContent;
    expect(badgeFor('dev-rental')).toBe('Leilighet i underetasjen');
    expect(badgeFor('dev-annex')).toBe('Annex');
    expect(badgeFor('dev-main')).toBe('Main home');
  });

  it('returns devices when the optional badge request never settles', async () => {
    vi.doMock('../src/ui/homeBadges.ts', () => ({
      appendHomeBadge: vi.fn(),
      hasResolvedHomeBadges: () => false,
      refreshHomeBadges: vi.fn(() => new Promise<void>(() => {})),
    }));
    const homey = createHomeyMock({ uiState: { devices: THREE_DEVICES } });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices } = await import('../src/ui/devices.ts');

    try {
      await expect(getTargetDevices()).resolves.toEqual(THREE_DEVICES);
    } finally {
      vi.doUnmock('../src/ui/homeBadges.ts');
    }
  });

  it('keeps the last reported charger phase when the next API read is unavailable', async () => {
    let refreshes = 0;
    const homey = createHomeyMock({
      apiHandlers: {
        'GET /ui_devices': () => ({
          devices: THREE_DEVICES,
          inverterDevices: [], continuousBatteryPlans: {},
          chargerPhasePresets: {
            state: 'resolved', presets: { 'easee-1': 'ev_charger_3_phase' },
          },
        }),
        'POST /ui_refresh_devices': () => {
          refreshes += 1;
          return {
            devices: THREE_DEVICES,
            inverterDevices: [], continuousBatteryPlans: {},
            chargerPhasePresets: refreshes === 1
              ? { state: 'unavailable' }
              : { state: 'resolved', presets: { 'easee-1': 'invalid-preset' } },
          };
        },
      },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices, refreshDevices } = await import('../src/ui/devices.ts');
    const { state } = await import('../src/ui/state.ts');

    await getTargetDevices();
    await refreshDevices({ render: false });
    await refreshDevices({ render: false });

    expect(state.chargerPhasePresets).toEqual({ 'easee-1': 'ev_charger_3_phase' });
  });

  it('keeps a cold unavailable charger-phase read out of control-mode state', async () => {
    const homey = createHomeyMock({
      apiHandlers: {
        'GET /ui_devices': () => ({
          devices: THREE_DEVICES,
          inverterDevices: [], continuousBatteryPlans: {},
          chargerPhasePresets: { state: 'unavailable' },
        }),
      },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices } = await import('../src/ui/devices.ts');
    const { ensureChargerPhasePresetsRead } = await import('../src/ui/chargerPhasePresets.ts');
    const { state } = await import('../src/ui/state.ts');

    await getTargetDevices();

    await expect(ensureChargerPhasePresetsRead()).resolves.toEqual({ state: 'unavailable' });
    expect(state.chargerPhasePresets).toEqual({});
  });

  it.each([
    ['missing', undefined],
    ['non-boolean', 'yes'],
  ])('rejects a device whose availability is %s at the WebView boundary', async (_label, available) => {
    const malformedDevice = { ...buildDevice(), available } as unknown as SettingsUiDeviceSnapshot;
    const homey = createHomeyMock({ uiState: { devices: [malformedDevice] } });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices } = await import('../src/ui/devices.ts');
    const { state } = await import('../src/ui/state.ts');
    state.hasManagedSolarDevice = true;
    state.hasExhibitedExport = true;
    state.surplusPoolReachable = true;

    await expect(getTargetDevices()).rejects.toThrow('Invalid device list response.');
    expect(state.hasManagedSolarDevice).toBe(true);
    expect(state.hasExhibitedExport).toBe(true);
    expect(state.surplusPoolReachable).toBe(true);
  });

  // The resolved identity is REQUIRED on the wire: the charger, on/off and
  // observe-only checks and Overview membership read these fields straight, so
  // a device without them must be refused at this boundary rather than read as
  // "no".
  const omitField = (field: string): SettingsUiDeviceSnapshot => Object.fromEntries(
    Object.entries(buildDevice()).filter(([key]) => key !== field),
  ) as unknown as SettingsUiDeviceSnapshot;
  const withField = (field: string, value: unknown): SettingsUiDeviceSnapshot => (
    { ...buildDevice(), [field]: value } as unknown as SettingsUiDeviceSnapshot
  );

  it('accepts the fixture device, which carries every resolved identity field', async () => {
    const device = buildDevice();
    expect(device).toMatchObject({
      deviceClass: 'heater',
      deviceType: 'temperature',
      isEvCharger: false,
      binaryControllable: false,
      isBatteryOrSolar: false,
      managed: true,
    });
    const homey = createHomeyMock({ uiState: { devices: [device] } });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices } = await import('../src/ui/devices.ts');

    await expect(getTargetDevices()).resolves.toEqual([device]);
  });

  it.each([
    ['isEvCharger', 'missing', () => omitField('isEvCharger')],
    ['isEvCharger', 'non-boolean', () => withField('isEvCharger', 'yes')],
    ['binaryControllable', 'missing', () => omitField('binaryControllable')],
    ['binaryControllable', 'non-boolean', () => withField('binaryControllable', 1)],
    ['isBatteryOrSolar', 'missing', () => omitField('isBatteryOrSolar')],
    ['isBatteryOrSolar', 'non-boolean', () => withField('isBatteryOrSolar', 'false')],
    ['managed', 'missing', () => omitField('managed')],
    ['managed', 'non-boolean', () => withField('managed', 'true')],
    ['deviceClass', 'missing', () => omitField('deviceClass')],
    ['deviceClass', 'non-string', () => withField('deviceClass', 42)],
    ['deviceType', 'missing', () => omitField('deviceType')],
    ['deviceType', 'non-string', () => withField('deviceType', true)],
    ['deviceType', 'unknown', () => withField('deviceType', 'stepped')],
  ])('rejects a device whose %s is %s at the WebView boundary', async (_field, _label, buildMalformed) => {
    const homey = createHomeyMock({ uiState: { devices: [buildMalformed()] } });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { getTargetDevices } = await import('../src/ui/devices.ts');

    await expect(getTargetDevices()).rejects.toThrow('Invalid device list response.');
  });

  it('rejects malformed discovery data before rendering or caching it', async () => {
    const malformedDevice = { ...buildDevice(), available: undefined } as unknown as SettingsUiDeviceSnapshot;
    const homey = createHomeyMock({
      apiHandlers: {
        'POST /ui_refresh_devices': () => ({ devices: [malformedDevice] }),
      },
      uiState: { devices: THREE_DEVICES },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { refreshDevices } = await import('../src/ui/devices.ts');
    const { state } = await import('../src/ui/state.ts');
    const { showToast } = await import('../src/ui/toast.ts');
    state.latestDevices = THREE_DEVICES;

    await refreshDevices();

    expect(state.latestDevices).toEqual(THREE_DEVICES);
    expect(showToast).toHaveBeenCalledWith('Invalid device list response.', 'warn');
  });

  it('fetches badge membership on the discovery path so new devices render badged', async () => {
    // `refreshDevices` takes the direct branch when discovery returns devices,
    // bypassing `getTargetDevices` — the seam the badge fetch normally rides.
    // Without its own fetch there, every discovered device renders unbadged
    // until something else refetches. No priming here: the index must be
    // populated by the refresh itself.
    const homey = createHomeyMock({
      uiState: { homes: buildHomesPayload(), devices: THREE_DEVICES },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { refreshDevices } = await import('../src/ui/devices.ts');
    const { state } = await import('../src/ui/state.ts');
    state.initialLoadComplete = true;
    state.budgetExemptMap = {};

    await refreshDevices();
    await flushPromises();

    const badgeFor = (deviceId: string) => document
      .querySelector(`[data-device-id="${deviceId}"] .pels-home-badge`)?.textContent;
    expect(badgeFor('dev-rental')).toBe('Leilighet i underetasjen');
    expect(badgeFor('dev-main')).toBe('Main home');
  });

  it('keeps battery and inverter owner readouts in the shared cache after discovery', async () => {
    const battery = buildDevice({ id: 'battery', name: 'Battery', deviceClass: 'battery', isBatteryOrSolar: true });
    const plans = { battery: { status: 'disabled' as const, config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } };
    const homey = createHomeyMock({
      apiHandlers: {
        'POST /ui_refresh_devices': () => ({ devices: [battery], inverterDevices: [{ id: 'pv', name: 'Roof', usesHomeyApiKey: false, setupNeed: 'none' }],
          continuousBatteryPlans: plans, chargerPhasePresets: { state: 'resolved', presets: {} } }),
      },
    });
    const homeyModule = await import('../src/ui/homey.ts');
    homeyModule.setHomeyClient(homey);
    const { refreshDevices } = await import('../src/ui/devices.ts');
    await refreshDevices({ render: false });
    const { loadContinuousBatteryPlan } = await import('../src/ui/deviceDetail/continuousBatteryPlanTransport.ts');
    expect(await loadContinuousBatteryPlan('battery')).toEqual(plans.battery);
    expect(await homeyModule.getApiReadModel('/ui_devices')).toMatchObject({ inverterDevices: [{ id: 'pv', name: 'Roof', usesHomeyApiKey: false, setupNeed: 'none' }] });
    expect(homey.api.mock.calls.filter(([, uri]) => uri === '/ui_devices')).toHaveLength(0);
  });
});

describe('modes list meter-area filtering', () => {
  beforeEach(() => {
    vi.resetModules();
    // The devices suite doMock-ed modes.ts as a peer; this suite drives the
    // real one. (resetModules clears the module registry, not mock registrations.)
    vi.doUnmock('../src/ui/modes.ts');
    setupModesDom();
  });

  it('renders and saves only devices assigned to the selected meter area', async () => {
    const homey = await primeBadges(buildHomesPayload());
    const { refreshHomeScope, selectHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
    selectHomeScope(RENTAL);
    homey.__settingsStore[`operating_mode:${RENTAL}`] = 'Home';
    homey.__settingsStore[`capacity_priorities:${RENTAL}`] = { Home: { 'dev-rental': 1 } };
    homey.__settingsStore[`mode_device_targets:${RENTAL}`] = { Home: {} };
    homey.__settingsStore.managed_devices = {
      'dev-rental': true,
      'dev-annex': true,
      'dev-main': true,
    };
    const {
      loadModeAndPriorities,
      renderPriorities,
      savePriorities,
    } = await import('../src/ui/modes.ts');
    await loadModeAndPriorities();
    const { state } = await import('../src/ui/state.ts');
    state.activeMode = 'Home';
    state.editingMode = 'Home';
    state.capacityPriorities = { Home: { 'dev-rental': 1 } };
    state.modeTargets = { Home: {} };
    state.latestDevices = THREE_DEVICES;

    renderPriorities(THREE_DEVICES);

    const rows = Array.from(document.querySelectorAll<HTMLElement>('#priority-list .device-row'));
    expect(rows.map((row) => row.dataset.deviceId)).toEqual(['dev-rental']);
    expect(rows[0]?.querySelector('.pels-home-badge')).toBeNull();
    expect(rows[0]?.querySelector('.mode-row__name-text')?.textContent).toBe('Rental panel');

    await savePriorities();
    await flushPromises();

    const priorityWrites = (homey.set as ReturnType<typeof vi.fn>).mock.calls
      .filter((call) => call[0] === `capacity_priorities:${RENTAL}`);
    const written = priorityWrites[priorityWrites.length - 1]?.[1];
    expect(written).toEqual({ Home: { 'dev-rental': 1 } });

    selectHomeScope(ANNEX);
    await savePriorities();
    expect((homey.set as ReturnType<typeof vi.fn>).mock.calls
      .filter((call) => call[0] === `capacity_priorities:${ANNEX}`)).toHaveLength(0);
  });

  it('shows an honest unavailable state when the selected area catalog cannot be loaded', async () => {
    const homey = await primeBadges(buildHomesPayload());
    homey.__settingsStore.managed_devices = {
      'dev-rental': true,
      'dev-annex': true,
      'dev-main': true,
    };
    const { refreshHomeScope, selectHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
    const { loadModeAndPriorities, renderPriorities } = await import('../src/ui/modes.ts');
    await loadModeAndPriorities();
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = THREE_DEVICES;
    renderPriorities(THREE_DEVICES);
    expect(document.querySelectorAll('#priority-list .device-row')).toHaveLength(1);

    selectHomeScope(RENTAL);
    await expect(loadModeAndPriorities()).rejects.toThrow('Mode catalog unavailable');
    renderPriorities(THREE_DEVICES);

    expect(document.querySelector('#mode-select')).toHaveProperty('disabled', true);
    const empty = document.querySelector('#priority-empty') as HTMLElement;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toBe('Modes couldn’t be loaded. Reopen this page to try again.');
    expect(document.querySelectorAll('#priority-list .device-row')).toHaveLength(0);

    homey.__settingsStore[`operating_mode:${RENTAL}`] = 'Home';
    homey.__settingsStore[`capacity_priorities:${RENTAL}`] = { Home: {} };
    homey.__settingsStore[`mode_device_targets:${RENTAL}`] = { Home: {} };
    homey.__settingsStore.managed_devices = { 'dev-main': true };
    const { invalidateSettingCache } = await import('../src/ui/homey.ts');
    invalidateSettingCache(`operating_mode:${RENTAL}`);
    invalidateSettingCache(`capacity_priorities:${RENTAL}`);
    invalidateSettingCache(`mode_device_targets:${RENTAL}`);
    invalidateSettingCache('managed_devices');
    await loadModeAndPriorities();
    renderPriorities(THREE_DEVICES);

    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toBe(
      'No managed devices. Turn on Managed for a device under Devices to see it here.',
    );
  });

  it('clears an earlier catalog when refreshing the same area fails', async () => {
    const homey = await primeBadges(buildHomesPayload());
    homey.__settingsStore[`operating_mode:${RENTAL}`] = 'Home';
    homey.__settingsStore[`capacity_priorities:${RENTAL}`] = { Home: { 'dev-rental': 1 } };
    homey.__settingsStore[`mode_device_targets:${RENTAL}`] = { Home: {} };
    homey.__settingsStore.managed_devices = { 'dev-rental': true };
    const { refreshHomeScope, selectHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
    selectHomeScope(RENTAL);
    const { loadModeAndPriorities, renderPriorities } = await import('../src/ui/modes.ts');
    await loadModeAndPriorities();
    renderPriorities(THREE_DEVICES);
    expect(document.querySelectorAll('#priority-list .device-row')).toHaveLength(1);

    delete homey.__settingsStore[`capacity_priorities:${RENTAL}`];
    const { invalidateSettingCache } = await import('../src/ui/homey.ts');
    invalidateSettingCache(`capacity_priorities:${RENTAL}`);
    await expect(loadModeAndPriorities()).rejects.toThrow('Mode catalog unavailable');

    const { state } = await import('../src/ui/state.ts');
    expect(state.loadedModeHomeId).toBeNull();
    expect(document.querySelector('#mode-select')).toHaveProperty('disabled', true);
    expect(document.querySelectorAll('#priority-list .device-row')).toHaveLength(0);
  });
});

describe('badge refresh routing', () => {
  beforeEach(() => {
    vi.resetModules();
    // Earlier suites doMock-ed devices.ts's peers; this suite drives the real
    // settings-change router graph. (resetModules clears the module registry,
    // not mock registrations.)
    [
      '../src/ui/modes.ts',
      '../src/ui/priceOptimization.ts',
      '../src/ui/plan.ts',
      '../src/ui/toast.ts',
      '../src/ui/logging.ts',
    ].forEach((specifier) => {
      vi.doUnmock(specifier);
    });
    document.body.replaceChildren();
  });

  it.each([
    [HOMES_CONFIG],
    [DEVICE_HOME_ASSIGNMENTS],
  ])('a %s write refetches membership so badges track the saved areas', async (key) => {
    const homey = await primeBadges(buildHomesPayload());
    const { resolveHomeBadge } = await import('../src/ui/homeBadges.ts');
    expect(resolveHomeBadge('dev-rental')?.label).toBe('Leilighet i underetasjen');

    // The owner renames the rental area and deletes the annex; without the
    // router branch the badges would keep naming the pre-edit areas for the
    // rest of the WebView session (`loadDevicesOnce` only ever runs once).
    homey.__uiState.homes = buildHomesPayload({
      homes: [{
        homeId: RENTAL, name: 'Utleiedel', rootZoneId: 'z_rental', meterDeviceId: 'm1',
      }],
    });
    const { createSettingsSetHandler } = await import('../src/ui/settingsChangeRouter.ts');
    createSettingsSetHandler()(key);
    await flushPromises();
    await flushPromises();

    expect(resolveHomeBadge('dev-rental')?.label).toBe('Utleiedel');
    // The annex is no longer a listed area, so its device reads as Main home.
    expect(resolveHomeBadge('dev-annex')?.label).toBe('Main home');
  });
});
