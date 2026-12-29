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
    [{ kind: 'running', startedAtMs: at(2, 15), target: { atMs: at(7), mayFinishLate: false } },
      'Started 02:15 · Target 11 Jan 07:00'],
    [{ kind: 'running', startedAtMs: at(6, 30), target: { atMs: at(7), mayFinishLate: true } },
      'Started 06:30 · May finish after the 11 Jan 07:00 target'],
    [{ kind: 'starting', target: { atMs: at(7), mayFinishLate: true } },
      'Starting · May finish after the 11 Jan 07:00 target'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'planned', atMs: at(2, 15) } }, 'Starts 11 Jan 02:15 · Ready by 11 Jan 07:00'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'choosing' } }, 'Ready by 11 Jan 07:00 · Start time not chosen yet'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'waiting_for_room' } },
      'Starts when there is room under your limit · Ready by 11 Jan 07:00'],
    [{ kind: 'armed', readyByMs: at(7), start: { kind: 'waiting_for_prices' } },
      'Ready by 11 Jan 07:00 · Waiting for electricity prices'],
    [{ kind: 'idle' }, 'No run planned'],
    [{ kind: 'idle', unstarted: { reason: 'simulated_start', atMs: at(4) } },
      'Start simulated at 04:00. No command sent to the appliance.'],
    [{ kind: 'idle', unstarted: { reason: 'start_refused', atMs: at(4) } },
      'Did not start at 04:00. Its app refused the start.'],
    [{ kind: 'idle', unstarted: { reason: 'not_started', atMs: at(4) } }, 'Did not start by 04:00'],
    [{ kind: 'idle', unstarted: { reason: 'cancelled', atMs: at(22, 10) } }, 'Planned run cancelled at 22:10'],
    [{ kind: 'done', endedAtMs: at(5, 40) }, 'Done at 05:40'],
    [{ kind: 'paused', by: 'pels' }, 'Paused by PELS · Resumes when there is room'],
    [{ kind: 'paused', by: 'machine' }, 'Paused · Resume it on the machine'],
    [{ kind: 'unavailable' }, 'PELS starts no program. It cannot read its record of this appliance.'],
  ] as const)('shows the status %j as %s', async (status, text) => {
    await accept([{ ...running, status } as SettingsUiAppliance]);
    expect(statusOf('aeg')).toBe(text);
  });

  it('uses the home calendar on both sides of a start that crosses local midnight', async () => {
    homey.getHomeyTimezone.mockReturnValue('America/New_York');
    await accept([{ ...armed, status: {
      kind: 'armed', start: { kind: 'planned', atMs: at(4, 30) }, readyByMs: at(7),
    } }]);
    expect(statusOf('hc')).toBe('Starts 10 Jan 23:30 · Ready by 11 Jan 02:00');
  });

  it('keeps the last list when a paused status does not say who paused it', async () => {
    await accept([running]);
    await accept([{ ...running, status: { kind: 'paused' } } as unknown as SettingsUiAppliance]);
    expect(statusOf('aeg')).toBe('Running');
  });

  it('shows what the machine needs only while PELS may start it, and a missing reading always', async () => {
    await accept([running, armed], { hc: ON });
    const card = buildApplianceGroupCard() as HTMLElement;
    expect(card.querySelector('.pels-text-card-title')?.textContent).toBe('Appliances');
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
    expect(page().textContent).toContain('The target finish time for each run. Changing it moves a planned run.');
    expect(page().textContent).toContain('at most once an hour. It resumes its own pause when there is room, at the latest by the end of the next hour. A paused program can finish after Ready by.');
    // Each switch keeps only its label in the row; its description is the full-width paragraph under it.
    for (const field of ['enabled', 'pauseEnabled']) {
      const toggle = page().querySelector(`md-switch[data-appliance-field="${field}"]`) as HTMLElement;
      const hint = document.getElementById(toggle.getAttribute('aria-describedby') ?? '') as HTMLElement;
      expect(hint.matches('p.pels-card-supporting')).toBe(true);
      expect(toggle.closest('.md-switch-row')?.contains(hint)).toBe(false);
      expect(toggle.closest('.md-switch-row')?.querySelector('.field__hint')).toBeNull();
    }
    expect(page().textContent).not.toContain('Run once');

    await openPage('hc');
    expect(page().querySelector('.plan-hero__headline')?.textContent).toBe('Starts 11 Jan 02:15');
    expect(page().querySelector('[data-appliance-status-detail]')?.textContent).toBe('Ready by 11 Jan 07:00');
    expect(page().querySelector('.plan-hero [data-appliance-need]')?.textContent)
      .toBe('Select a program and turn on remote start on the machine.');
    expect(switchNamed('Pause Cabin dishwasher when nothing else can be limited')).toBeNull();
    expect(page().querySelector('.battery-api-key')).toBeNull();

    closeApplianceDetail();
    expect(document.getElementById('device-detail-panel')?.hasAttribute('data-appliance-page')).toBe(false);
    expect(page().hidden).toBe(true);
  });

  it.each([
    ['pels', 'Paused by PELS', 'Resumes when there is room'],
    ['machine', 'Paused', 'Resume it on the machine'],
  ] as const)('heads a program paused by %s with %s and says what happens next', async (by, headline, detail) => {
    await accept([{ ...running, status: { kind: 'paused', by } }], { aeg: ON });
    await openPage('aeg');
    expect(page().querySelector('.plan-hero__headline')?.textContent).toBe(headline);
    expect(page().querySelector('[data-appliance-status-detail]')?.textContent).toBe(detail);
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
      value: string; label: string; suffixText: string; error: boolean;
    };
    const FILLED = 'Enter the highest power this appliance draws. At the cheapest time, PELS waits for room for that amount under your limit before it starts the program. If there’s still no room at the latest start, PELS starts the program anyway.';
    const expectError = (shown: boolean) => {
      expect(Boolean(field().error)).toBe(shown);
      expect(field().getAttribute('error-text')).toBe(shown ? 'Enter the maximum power in whole watts.' : null);
      // The helper is the field's description only while the field shows no error text.
      expect(field().getAttribute('aria-describedby')).toBe(shown ? null : 'appliance-maximum-help');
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
      // A text field: a number field would read `1,5` as empty and clear the saved value.
      expect([field().getAttribute('type'), field().getAttribute('inputmode')]).toEqual(['text', 'numeric']);
      expect(help()).toBe('Enter the highest power this appliance draws, in watts, to have PELS wait for room under your limit. Without it, PELS starts the program at the cheapest time.');
      expectError(false);
      await enter('2000');
      await vi.waitFor(() => expect(homey.setSetting).toHaveBeenCalledWith('appliance_settings', {
        aeg: { ...ON, maximumW: 2000 },
      }));
      // The overlay repaints an open page on every change; here the page is painted again by hand.
      await openPage('aeg');
      expect(field().value).toBe('2000');
      expect(help()).toBe(FILLED);
      expectError(false);
    });

    it('saves nothing for a value that is not whole watts, and clears the key when emptied', async () => {
      await accept([running], { aeg: { ...ON, maximumW: 2000 } });
      homey.getSettingFresh.mockResolvedValue({ aeg: { ...ON, maximumW: 2000 } });
      await openPage('aeg');
      expect(field().value).toBe('2000');
      for (const text of ['1,5', '1.5', 'abc', '1e3', '0']) {
        await enter(text);
        expect(field().value).toBe(text);
        expectError(true);
        // The helper keeps its text under the error.
        expect(help()).toBe(FILLED);
      }
      expect(homey.setSetting).not.toHaveBeenCalled();
      await enter('');
      expectError(false);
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
