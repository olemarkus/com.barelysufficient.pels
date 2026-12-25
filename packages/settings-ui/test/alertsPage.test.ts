import type { AlertsTimelineEntry } from '../../contracts/src/alertsTimeline.ts';

// The Alerts page against the runtime's `alerts_timeline` setting: its rows,
// newest first, where each leads, the empty state and the Settings hub row.

const getSetting = vi.fn();
const dispatchOpenDeviceDetail = vi.fn();
const followDeadlineHref = vi.fn();
const selectHomeScope = vi.fn();
let areas: { homeId: string; name: string }[] = [];

vi.mock('../src/ui/homey.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ui/homey.ts')>()),
  getSetting: (...args: unknown[]) => getSetting(...args),
  getHomeyTimezone: () => 'Europe/Oslo',
}));
vi.mock('../src/ui/homeScope.ts', () => ({
  getHomeScope: () => ({ selectedHomeId: 'main', areas, membershipByDeviceId: new Map() }),
  areMeterAreasInUse: () => areas.length > 0,
  subscribeToHomeScope: () => undefined,
  selectHomeScope: (homeId: string) => selectHomeScope(homeId),
}));
vi.mock('../src/ui/cardActivation.ts', () => ({
  dispatchOpenDeviceDetail: (...args: unknown[]) => dispatchOpenDeviceDetail(...args),
}));
vi.mock('../src/ui/deadlineUrls.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ui/deadlineUrls.ts')>()),
  followDeadlineHref: (href: string) => followDeadlineHref(href),
}));
vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
}));

const NOW = Date.UTC(2026, 11, 25, 11, 0);
const HOUR = 3_600_000;

const timeline: AlertsTimelineEntry[] = [
  { id: 'task-missed:h-1', atMs: NOW - 30 * HOUR, kind: 'smart_task_missed', deviceId: 'heater', deviceName: 'Water heater', historyId: 'h-1' },
  { id: 'peak:garage:1', atMs: NOW - HOUR, kind: 'peak_demand_breach', homeId: 'garage', homeName: 'Garage', namesHome: true },
  { id: 'readings-back:x', atMs: NOW - 2 * HOUR, kind: 'readings_back', cause: 'no_samples', directive: 'shed' },
  {
    id: 'contest:floor', atMs: NOW - 3 * HOUR, kind: 'control_contest', deviceId: 'floor', deviceName: 'Bathroom floor',
    setting: 'temperature', sinceMs: NOW - 4 * HOUR, count: 6, commanded: 22, observed: 19,
  },
  { id: 'gone-contest', atMs: NOW - 4 * HOUR, kind: 'control_contest', deviceId: 'gone', deviceName: 'Old heater',
    setting: 'on_off', sinceMs: NOW - 5 * HOUR, count: 3, commanded: false, observed: true },
  // Older than 7 days: not shown.
  { id: 'old', atMs: NOW - 8 * 24 * HOUR, kind: 'readings_back', cause: 'no_samples', directive: 'shed' },
];

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const rows = () => [...document.querySelectorAll<HTMLElement>('#alerts-root .alerts-row')];

const mount = async (stored: unknown) => {
  document.body.innerHTML = '<span id="alerts-nav-description"></span><div id="alerts-root"></div>';
  getSetting.mockResolvedValue(stored);
  const { state } = await import('../src/ui/state.ts');
  state.latestDevices = [{ id: 'floor' }, { id: 'heater' }] as typeof state.latestDevices;
  const alerts = await import('../src/ui/alerts.ts');
  const nav = { back: vi.fn(), openPanel: vi.fn() };
  alerts.initAlerts(nav);
  await flush();
  return { alerts, nav };
};

describe('Alerts page', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    areas = [{ homeId: 'garage', name: 'Garage' }];
    getSetting.mockReset();
    dispatchOpenDeviceDetail.mockReset();
    followDeadlineHref.mockReset();
    selectHomeScope.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('lists the last 7 days newest first with a headline, a sentence and a time', async () => {
    await mount(timeline);
    expect(rows().map((row) => row.dataset.alertId))
      .toEqual(['peak:garage:1', 'readings-back:x', 'contest:floor', 'gone-contest', 'task-missed:h-1']);
    const [peak] = rows();
    expect(peak.querySelector('[slot="headline"]')?.textContent).toBe('Manual action needed');
    expect(peak.querySelector('[slot="supporting-text"]')?.textContent)
      .toBe('Peak demand target breach imminent in Garage. PELS had no managed devices left to limit.');
    expect(peak.querySelector('[slot="overline"]')?.textContent).toBe('11:00');
    expect(rows()[4].querySelector('[slot="overline"]')?.textContent).toBe('24 Dec, 06:00');
    expect(rows()[1].classList.contains('alerts-row--positive')).toBe(true);
    expect(document.querySelector('.alerts-page__lede')?.textContent)
      .toBe('Alerts from the last 7 days. Kept when PELS restarts. Power reading alerts cover the Main home.');
    expect(document.getElementById('alerts-nav-description')?.textContent).toBe('Latest alert 11:00');
  });

  it('opens the home, the device and the task history, and leaves a row whose device is gone untappable', async () => {
    const { nav } = await mount(timeline);
    const [peak, back, contest, gone, task] = rows();

    peak.click();
    expect(selectHomeScope).toHaveBeenLastCalledWith('garage');
    expect(nav.openPanel).toHaveBeenLastCalledWith('overview');
    back.click();
    expect(selectHomeScope).toHaveBeenLastCalledWith('main');
    contest.click();
    expect(dispatchOpenDeviceDetail).toHaveBeenCalledWith('floor', 'control-contest');
    task.click();
    expect(followDeadlineHref).toHaveBeenCalledTimes(1);
    expect(followDeadlineHref.mock.calls[0][0]).toContain('h-1');

    // A row that opens something ends with the chevron; one that leads nowhere has none.
    expect([peak, back, contest, task].every((row) => row.querySelector('[slot="end"]') !== null)).toBe(true);
    expect(gone.querySelector('[slot="end"]')).toBeNull();

    expect(gone.getAttribute('type')).toBe('text');
    gone.click();
    expect(dispatchOpenDeviceDetail).toHaveBeenCalledTimes(1);
  });

  it('leaves a peak row for a removed meter area untappable', async () => {
    areas = [];
    await mount(timeline);
    expect(rows()[0].getAttribute('type')).toBe('text');
    expect(document.querySelector('.alerts-page__lede')?.textContent)
      .toBe('Alerts from the last 7 days. Kept when PELS restarts.');
  });

  it('shows the empty line on the page and the hub row', async () => {
    await mount(null);
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('.alerts-page__empty')?.textContent).toBe('No alerts in the last 7 days.');
    expect(document.getElementById('alerts-nav-description')?.textContent).toBe('No alerts in the last 7 days.');
  });

  it('shows the page with the problem, not the empty line, when the first read fails, and Try again reads again', async () => {
    document.body.innerHTML = '<span id="alerts-nav-description">Alerts from the last 7 days</span><div id="alerts-root"></div>';
    getSetting.mockRejectedValue(new Error('offline'));
    const alerts = await import('../src/ui/alerts.ts');
    alerts.initAlerts({ back: vi.fn(), openPanel: vi.fn() });
    await flush();
    expect(document.querySelector('#alerts-root .pels-appbar__title')?.textContent).toBe('Alerts');
    expect(document.querySelector('#alerts-root .pels-appbar__back')).not.toBeNull();
    expect(document.querySelector('.alerts-page__problem')?.textContent)
      .toContain('PELS could not read the alerts for this Homey.');
    expect(document.querySelector('.alerts-page__empty')).toBeNull();
    expect(document.getElementById('alerts-nav-description')?.textContent).toBe('Alerts from the last 7 days');

    getSetting.mockResolvedValue(timeline);
    document.querySelector<HTMLElement>('.alerts-page__retry')?.click();
    await flush();
    expect(document.querySelector('.alerts-page__problem')).toBeNull();
    expect(rows()).toHaveLength(5);
    expect(document.getElementById('alerts-nav-description')?.textContent).toBe('Latest alert 11:00');
  });

  it('keeps the list it has when a later read fails', async () => {
    const { alerts } = await mount(timeline);
    getSetting.mockRejectedValue(new Error('offline'));
    alerts.reloadAlertsIfChanged('alerts_timeline');
    await flush();
    expect(rows()).toHaveLength(5);
    expect(document.querySelector('.alerts-page__problem')).toBeNull();
    expect(document.getElementById('alerts-nav-description')?.textContent).toBe('Latest alert 11:00');
  });

  it('offers Notification settings only once the web app says that page exists', async () => {
    const { alerts } = await mount(timeline);
    expect(document.querySelector('.alerts-page__settings-link')).toBeNull();
    const open = vi.fn();
    alerts.offerAlertsNotificationSettings(open);
    const link = document.querySelector<HTMLElement>('.alerts-page__settings-link');
    expect(link?.textContent).toBe('Notification settings');
    link?.click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('reads the list again when the runtime writes it, and tells the bell the newest time', async () => {
    const { alerts } = await mount([]);
    const seen: (number | null)[] = [];
    document.addEventListener(alerts.ALERTS_READ_EVENT, (event) => {
      seen.push((event as CustomEvent<{ newestAtMs: number | null }>).detail.newestAtMs);
    });
    getSetting.mockResolvedValue(timeline);
    alerts.reloadAlertsIfChanged('some_other_key');
    alerts.reloadAlertsIfChanged('alerts_timeline');
    await flush();
    expect(seen).toEqual([NOW - HOUR]);
    expect(rows()).toHaveLength(5);
  });
});
