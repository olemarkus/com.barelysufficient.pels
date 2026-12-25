// The web app's bell: always there, opens Alerts, and carries a dot while the
// newest alert is later than the newest one this browser saw on this Homey's
// Alerts page.

const showTab = vi.fn();

vi.mock('../src/ui/tabNavigation.ts', () => ({
  showTab: (tabId: string) => showTab(tabId),
}));

const HOUSE = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const CABIN = 'bbbbbbbbbbbbbbbbbbbbbbbb';

const read = (newestAtMs: number | null) => {
  document.dispatchEvent(new CustomEvent('pels:alerts-read', { detail: { newestAtMs } }));
};
// The shell shows one panel at a time; a Smart task page hides them all.
const shown = (tabId: string) => {
  let panel = document.querySelector('[data-panel="alerts"]');
  if (!panel) {
    panel = document.createElement('section');
    panel.setAttribute('data-panel', 'alerts');
    document.body.append(panel);
  }
  panel.classList.toggle('hidden', tabId !== 'alerts');
  document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId } }));
};

const mountBell = async (homeyId: string) => {
  const { createAlertsBell } = await import('../src/remote/webAppAlertsBell.ts');
  const wrap = createAlertsBell(window.localStorage, homeyId);
  document.body.append(wrap);
  return {
    bell: wrap.querySelector<HTMLElement>('.webapp-homey-bar__alerts')!,
    dot: wrap.querySelector<HTMLElement>('.webapp-homey-bar__alerts-dot')!,
  };
};

describe('web app Alerts bell', () => {
  beforeEach(() => {
    // Bells from earlier tests still listen on `document`; none is on Alerts.
    shown('overview');
    vi.resetModules();
    document.body.innerHTML = '';
    window.localStorage.clear();
    showTab.mockReset();
  });

  it('is there with no alerts and opens Alerts', async () => {
    const { bell, dot } = await mountBell(HOUSE);
    read(null);
    expect(bell.getAttribute('aria-label')).toBe('Alerts');
    expect(dot.hidden).toBe(true);
    bell.click();
    expect(showTab).toHaveBeenCalledWith('alerts');
  });

  it('shows the dot for a newer alert and clears it once Alerts is opened', async () => {
    const { bell, dot } = await mountBell(HOUSE);
    read(1_000);
    expect(dot.hidden).toBe(false);
    expect(bell.getAttribute('aria-label')).toBe('Alerts, new alert');

    shown('alerts');
    expect(dot.hidden).toBe(true);
    expect(bell.getAttribute('aria-label')).toBe('Alerts');

    // A row written while the page is open is seen at once.
    read(2_000);
    expect(dot.hidden).toBe(true);

    shown('overview');
    read(3_000);
    expect(dot.hidden).toBe(false);
  });

  it('does not count a row written while a Smart task page opened from Alerts is in view', async () => {
    const { dot } = await mountBell(HOUSE);
    read(1_000);
    shown('alerts');
    expect(dot.hidden).toBe(true);
    // The history page hides every panel without a shell tab change.
    document.querySelector('[data-panel="alerts"]')?.classList.add('hidden');
    read(2_000);
    expect(dot.hidden).toBe(false);
  });

  it('keeps what was seen per Homey across starts', async () => {
    const house = await mountBell(HOUSE);
    read(5_000);
    shown('alerts');
    expect(house.dot.hidden).toBe(true);
    document.body.innerHTML = '';

    vi.resetModules();
    const again = await mountBell(HOUSE);
    read(5_000);
    expect(again.dot.hidden).toBe(true);

    vi.resetModules();
    const cabin = await mountBell(CABIN);
    read(5_000);
    expect(cabin.dot.hidden).toBe(false);
  });

  it('reads an unreadable record as nothing seen', async () => {
    window.localStorage.setItem('pels.webapp.alertsSeen.v1', '{not json');
    const { dot } = await mountBell(HOUSE);
    read(1);
    expect(dot.hidden).toBe(false);
  });
});
