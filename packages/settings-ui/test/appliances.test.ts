import { act } from 'preact/test-utils';
import type { SettingsUiAppliance } from '../../contracts/src/settingsUi/appliances.ts';

const homey = vi.hoisted(() => ({
  callApi: vi.fn(), getApiReadModel: vi.fn(), getSetting: vi.fn(), getSettingFresh: vi.fn(), setSetting: vi.fn(),
  invalidateApiCache: vi.fn(), invalidateSettingCache: vi.fn(), getHomeyTimezone: vi.fn(() => 'UTC'),
}));
vi.mock('../src/ui/homey.ts', () => homey);
const toast = vi.hoisted(() => ({
  showToast: vi.fn(async () => undefined), showToastError: vi.fn(async () => undefined),
  formatSettingsError: vi.fn((_error: unknown, fallback: string) => fallback),
}));
vi.mock('../src/ui/toast.ts', () => toast);
const {
  acceptAppliancesPayload, buildApplianceGroupCard, closeApplianceDetail, openApplianceDetail,
} = await import('../src/ui/appliances.tsx');
const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');

const HOUR = 3_600_000;
const MIDNIGHT = Date.UTC(2026, 0, 11, 0, 0);

const running: SettingsUiAppliance = {
  id: 'aeg', name: 'Kitchen dishwasher', canPause: true, need: 'none', status: { kind: 'running' },
};
const armed: SettingsUiAppliance = {
  id: 'hc', name: 'Cabin dishwasher', canPause: false, need: 'remote_start',
  status: {
    kind: 'armed', readyByMs: MIDNIGHT + 7 * HOUR,
    start: { kind: 'planned', atMs: MIDNIGHT + 2 * HOUR + 15 * 60_000 },
  },
};

const page = (): HTMLElement => document.getElementById('device-detail-appliance') as HTMLElement;
const switchNamed = (name: string): HTMLElement & { selected: boolean } => (
  page().querySelector(`md-switch[aria-label="${name}"]`) as HTMLElement & { selected: boolean }
);

async function accept(appliances: SettingsUiAppliance[] | undefined, settings: unknown = {}, extra = {}) {
  homey.getSetting.mockResolvedValue(settings);
  await act(async () => { await acceptAppliancesPayload({ devices: [], appliances, ...extra }); });
}

const rowFor = (id: string): HTMLElement => {
  const card = buildApplianceGroupCard() as HTMLElement;
  return card.querySelector<HTMLElement>(`[data-appliance-id="${id}"]`) as HTMLElement;
};

async function openPage(id: string) {
  await act(async () => { openApplianceDetail(id); });
}

beforeEach(() => {
  closeApplianceDetail();
  document.body.innerHTML = `<div id="device-detail-panel"><div class="slide-panel__content">
    <section id="device-detail-appliance" hidden></section><section id="device-detail-report-section"></section>
  </div></div>`;
  homey.getHomeyTimezone.mockReturnValue('UTC');
  homey.setSetting.mockResolvedValue(undefined);
  homey.getSettingFresh.mockResolvedValue(null);
});

const ON = { enabled: true, readyBy: '07:00', pauseEnabled: false };
const OFF = { ...ON, enabled: false };
const at = (hours: number, minutes = 0) => MIDNIGHT + hours * HOUR + minutes * 60_000;
const statusOf = (id: string) => rowFor(id).querySelector('[data-appliance-status]')?.textContent?.replace(/\u00a0/gu, ' ');
const needOf = (id: string) => rowFor(id).querySelector('[data-appliance-need]')?.textContent ?? null;

describe('Appliances group in the Devices list', () => {
  it('is absent when no appliance is found, and a scoped read clears the appliances', async () => {
    await accept(undefined);
    expect(buildApplianceGroupCard()).toBeNull();
    await accept([running]);
    expect(buildApplianceGroupCard()).not.toBeNull();
    await accept([running], {}, { homeScope: { homeId: 'cabin' } });
    expect(buildApplianceGroupCard()).toBeNull();
  });

  it.each([
    [{ kind: 'running' }, 'Running'],
    [{ kind: 'running', started: { atMs: at(2, 15), readyByMs: at(7) } }, 'Started 02:15 · Ready by 07:00'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'planned', atMs: at(2, 15) } }, 'Starts 02:15 · Ready by 07:00'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'choosing' } }, 'Ready by 07:00 · Start time not chosen yet'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'waiting_for_room' } },
      'Starts when there is room under your limit · Ready by 07:00'],
    [{ kind: 'idle' }, 'No run planned'],
    [{ kind: 'idle', unstarted: { reason: 'start_refused', atMs: at(4) } },
      'Did not start at 04:00. The machine refused the start.'],
    [{ kind: 'idle', unstarted: { reason: 'not_started', atMs: at(4) } }, 'Did not start by 04:00.'],
    [{ kind: 'idle', unstarted: { reason: 'cancelled', atMs: at(22, 10) } }, 'Planned run cancelled at 22:10.'],
    [{ kind: 'done', endedAtMs: at(5, 40) }, 'Done at 05:40'],
    [{ kind: 'paused', by: 'pels' }, 'Paused by PELS'],
    [{ kind: 'paused', by: 'machine' }, 'Paused'],
    [{ kind: 'unavailable' }, 'PELS starts no program. It cannot read its record of this appliance.'],
  ] as const)('shows the status %j as %s', async (status, text) => {
    await accept([{ ...running, status } as SettingsUiAppliance]);
    expect(statusOf('aeg')).toBe(text);
  });

  it('keeps the last list when a paused status does not say who paused it', async () => {
    await accept([running]);
    await accept([{ ...running, status: { kind: 'paused' } } as unknown as SettingsUiAppliance]);
    expect(statusOf('aeg')).toBe('Running');
  });

  it('shows what the machine needs only while PELS may start it, and a missing reading always', async () => {
    await accept([running, armed], { hc: ON });
    const card = buildApplianceGroupCard() as HTMLElement;
    expect(card.querySelector('.plan-card__title')?.textContent).toBe('Appliances');
    expect(card.querySelector('.pels-device-card__count-chip')).toBeNull();
    expect(needOf('aeg')).toBeNull();
    expect(needOf('hc')).toBe('Select a program and turn on remote start on the machine.');
    await accept([{ ...armed, need: 'rearm_remote_start' }], { hc: ON });
    expect(needOf('hc')).toBe('Turn remote start off and on again on the machine to plan the next run.');
    await accept([armed], { hc: OFF });
    expect(needOf('hc')).toBeNull();
    await accept([{ ...armed, need: 'unavailable' }], { hc: OFF });
    expect(needOf('hc')).toBe('Waiting for an update from this appliance.');
    expect(rowFor('hc').querySelector('.device-row__state-chip')).toBeNull();
  });

  it('shows the "—" placeholder under Limit and Price, and the shared chevron', async () => {
    await accept([running]);
    const cells = [...rowFor('aeg').querySelectorAll('.pels-device-card__cell')];
    expect(cells).toHaveLength(3);
    expect(cells[0].querySelector('[aria-label="Let PELS start Kitchen dishwasher"]')).not.toBeNull();
    expect(cells.slice(1).map((cell) => cell.textContent)).toEqual(['—', '—']);
    expect(rowFor('aeg').querySelector('.pels-device-card__detail-button')?.getAttribute('aria-label'))
      .toBe('Open settings for Kitchen dishwasher');
  });

  it('writes the start switch into appliance_settings, not managed_devices', async () => {
    await accept([armed], { other: { enabled: true, readyBy: '06:00', pauseEnabled: false } });
    homey.getSettingFresh.mockResolvedValue({ other: { enabled: true, readyBy: '06:00', pauseEnabled: false } });
    const toggle = rowFor('hc').querySelector('[aria-label="Let PELS start Cabin dishwasher"]') as HTMLElement;
    await act(async () => { toggle.click(); });
    await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith('appliance_settings', {
      other: { enabled: true, readyBy: '06:00', pauseEnabled: false },
      hc: { enabled: true, readyBy: '07:00', pauseEnabled: false },
    }));
    expect(homey.setSetting).not.toHaveBeenCalledWith('managed_devices', expect.anything());
  });
});

describe('Appliance device page', () => {
  it('leads with the status hero, then one settings card, with pause only where the machine can pause', async () => {
    await accept([running, armed], { aeg: ON, hc: ON });
    await openPage('aeg');
    expect(document.getElementById('device-detail-panel')?.hasAttribute('data-appliance-page')).toBe(true);
    expect(page().hidden).toBe(false);
    const hero = page().querySelector('.plan-hero.pels-hero') as HTMLElement;
    expect(hero.querySelector('.plan-hero__headline')?.textContent).toBe('Running');
    const cards = page().querySelectorAll('.settings-form-card');
    expect(cards).toHaveLength(1);
    expect([...cards[0].querySelectorAll('[data-appliance-field]')].map((field) => (field as HTMLElement).dataset.applianceField))
      .toEqual(['enabled', 'readyBy', 'maximumW', 'pauseEnabled']);
    expect(page().textContent).toContain('PELS starts the program once, at the cheapest time before Ready by. Turn this off to cancel a planned run.');
    expect(page().textContent).toContain('Used each time you turn on remote start on the machine. Changing it moves a planned run.');
    expect(page().textContent).toContain('at most once an hour. It resumes the program when there is room, at the latest by the end of the next hour. The program can then finish after Ready by.');
    expect(page().textContent).not.toContain('Run once');

    await openPage('hc');
    expect(page().querySelector('.plan-hero__headline')?.textContent).toBe('Starts 02:15');
    expect(page().querySelector('[data-appliance-status-detail]')?.textContent).toBe('Ready by 07:00');
    expect(page().querySelector('.plan-hero [data-appliance-need]')?.textContent)
      .toBe('Select a program and turn on remote start on the machine.');
    expect(switchNamed('Pause Cabin dishwasher when nothing else can be limited')).toBeNull();
    expect(page().querySelector('.battery-api-key')).toBeNull();

    closeApplianceDetail();
    expect(document.getElementById('device-detail-panel')?.hasAttribute('data-appliance-page')).toBe(false);
    expect(page().hidden).toBe(true);
  });

  it('asks for nothing while the switch is off', async () => {
    await accept([{ ...armed, need: 'homey_api_key' }], { hc: OFF });
    await openPage('hc');
    expect(page().querySelector('[data-appliance-need]')).toBeNull();
    expect(page().querySelector('[data-appliance-key]')).toBeNull();
  });

  it('puts the Homey API key block under the hero without repeating the need', async () => {
    homey.callApi.mockResolvedValue({ configured: false, state: 'not_configured' });
    await accept([{ ...armed, need: 'homey_api_key' }], { hc: ON });
    await openPage('hc');
    await vi.waitFor(() => expect(page().textContent).toContain('A Homey API key is needed for PELS to start this appliance.'));
    const sections = [...(page().firstElementChild as HTMLElement).children].map((child) => (
      child.matches('[data-appliance-hero]') ? 'hero' : child.matches('[data-appliance-key]') ? 'key' : 'settings'));
    expect(sections).toEqual(['hero', 'key', 'settings']);
    expect(page().querySelector('[data-appliance-need]')).toBeNull();
    expect(page().textContent).toContain('cars, chargers and appliances.');
  });

  describe('Maximum power', () => {
    const field = () => page().querySelector('[data-appliance-field="maximumW"]') as HTMLElement & {
      value: string; label: string; suffixText: string;
    };
    const help = () => page().querySelector('[data-appliance-maximum-help]')?.textContent;
    const enter = async (value: string) => {
      await act(async () => {
        field().value = value;
        field().dispatchEvent(new Event('input'));
        field().dispatchEvent(new Event('change'));
      });
    };

    it('says what an empty field means, and saves whole watts', async () => {
      await accept([running], { aeg: ON });
      homey.getSettingFresh.mockResolvedValue({ aeg: ON });
      await openPage('aeg');
      expect([field().label, field().suffixText]).toEqual(['Maximum power', 'W']);
      expect(help()).toBe('Without a Maximum power, PELS starts the program at the cheapest time without waiting for room under your limit.');
      await enter('2000');
      await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith('appliance_settings', {
        aeg: { ...ON, maximumW: 2000 },
      }));
      // The overlay repaints an open page on every change; here the page is painted again by hand.
      await openPage('aeg');
      expect(field().value).toBe('2000');
      expect(help()).toBe('Enter the highest power this appliance draws. PELS starts the program, and resumes it after a pause, only when there is room for that amount under your limit.');
    });

    it('saves nothing for a value that is not whole watts, and clears the key when emptied', async () => {
      await accept([running], { aeg: { ...ON, maximumW: 2000 } });
      homey.getSettingFresh.mockResolvedValue({ aeg: { ...ON, maximumW: 2000 } });
      await openPage('aeg');
      expect(field().value).toBe('2000');
      await enter('1.5');
      expect(help()).toBe('Enter the maximum power in whole watts.');
      expect(homey.setSetting).not.toHaveBeenCalled();
      await enter('');
      await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith('appliance_settings', { aeg: ON }));
    });

    it('is not offered under price-only control', async () => {
      acceptOperatingMode({ mode: 'price_only', generation: 1 });
      try {
        await accept([running], { aeg: ON });
        await openPage('aeg');
        expect(field()).toBeNull();
      } finally {
        acceptOperatingMode(null);
      }
    });
  });
});
