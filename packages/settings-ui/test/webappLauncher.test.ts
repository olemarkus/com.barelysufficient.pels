import fs from 'node:fs';
import path from 'node:path';

// The launcher page wired to fake Homey answers. Homey 404s a route PELS does
// not have before it checks the key, so on a PELS from before the web app the
// version read cannot vouch for a key: the add form must check it on its own.

const HOMEY_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const KEY_CHECK_PATH = '/api/manager/apps/app/com.barelysufficient.pels/setting/web_app_key_check';
const VERSION_PATH = '/api/app/com.barelysufficient.pels/ui_version';

type TextField = HTMLElement & { value: string; error: boolean; errorText: string };

const response = (status: number, body: string) => new Response(body, { status });

let publishedVersions = '["3.20.0"]';

const loadLauncher = async (homey: (pathname: string, url: URL) => Response, ready: () => void = () => {
  expect(document.getElementById('webapp-add-panel')?.hidden).toBe(false);
}) => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'webapp-launcher.html'), 'utf8');
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  parsed.querySelectorAll('script').forEach((script) => script.remove());
  document.body.innerHTML = parsed.body.innerHTML;
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input === 'versions.json') return response(200, publishedVersions);
    const url = new URL(input);
    return homey(url.pathname, url);
  }));
  vi.resetModules();
  await import('../src/remote/launcherEntry.ts');
  await vi.waitFor(ready);
};

const submitHomey = async () => {
  const form = document.getElementById('webapp-add-form') as HTMLFormElement;
  (form.querySelector('[name="name"]') as TextField).value = 'House';
  (form.querySelector('[name="address"]') as TextField).value = HOMEY_ID;
  (form.querySelector('[name="key"]') as TextField).value = 'user:session:salt';
  form.requestSubmit();
};

const keyField = () => document.querySelector('#webapp-add-form [name="key"]') as TextField;
const storedNames = () => (
  JSON.parse(window.localStorage.getItem('pels.webapp.homeys.v1') ?? '{"homeys":[]}') as { homeys: { name: string }[] }
).homeys.map((homey) => homey.name);

describe('web app launcher', () => {
  beforeEach(() => {
    window.localStorage.clear();
    publishedVersions = '["3.20.0"]';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps getting-started guidance above the empty add form without scrolling past it', async () => {
    await loadLauncher(() => response(200, 'null'));

    expect(document.getElementById('webapp-homeys-title')?.textContent).toBe('Get started');
    expect(document.getElementById('webapp-homeys-empty')?.hidden).toBe(false);
    expect(document.querySelector('#webapp-homeys-empty a')?.getAttribute('href'))
      .toBe('https://homey.app/a/com.barelysufficient.pels');
    expect(document.getElementById('webapp-add-homey')?.hidden).toBe(true);
    expect(document.getElementById('webapp-add-cancel')?.hidden).toBe(true);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('refuses a key Homey rejects, even when PELS predates the version route', async () => {
    await loadLauncher((pathname) => (pathname === KEY_CHECK_PATH
      ? response(401, '{"error":"Invalid Session"}')
      : response(404, `<pre>Cannot GET ${VERSION_PATH}</pre>`)));

    await submitHomey();

    await vi.waitFor(() => expect(keyField().error).toBe(true));
    expect(keyField().errorText).toBe('Homey refused this key. Check that it has permission to control apps.');
    expect(storedNames()).toEqual([]);
  });

  it('adds a Homey whose key is accepted and lists it with its PELS version', async () => {
    await loadLauncher((pathname) => (pathname === KEY_CHECK_PATH
      ? response(200, 'null')
      : response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo"}')));

    await submitHomey();

    await vi.waitFor(() => expect(storedNames()).toEqual(['House']));
    await vi.waitFor(() => expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0'));
    expect(document.getElementById('webapp-homeys-title')?.textContent).toBe('Your Homeys');
    expect(document.getElementById('webapp-homeys-empty')?.hidden).toBe(true);
    const addButton = document.getElementById('webapp-add-homey') as HTMLElement;
    expect(addButton.hidden).toBe(false);
    addButton.click();
    expect(addButton.hidden).toBe(true);
    expect(document.getElementById('webapp-add-panel')?.hidden).toBe(false);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    document.getElementById('webapp-add-cancel')?.click();
    expect(addButton.hidden).toBe(false);
    expect(document.getElementById('webapp-add-panel')?.hidden).toBe(true);
  });

  it('keeps the form open when the browser refuses to store the Homey', async () => {
    await loadLauncher(() => response(200, 'null'));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    await submitHomey();

    const nameField = document.querySelector('#webapp-add-form [name="name"]') as TextField;
    await vi.waitFor(() => expect(nameField.error).toBe(true));
    expect(document.getElementById('webapp-add-panel')?.hidden).toBe(false);
    expect(document.getElementById('webapp-homey-list')?.children).toHaveLength(0);
  });

  describe('notifications', () => {
    const listHouse = () => window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
      lastHomeyId: null,
    }));
    const panel = () => document.getElementById('webapp-notifications-panel') as HTMLElement;
    const row = () => document.getElementById('webapp-notifications-row') as HTMLElement;
    const hint = () => document.getElementById('webapp-notifications-home-screen') as HTMLElement;
    const versionAnswer = (webPush: boolean) => () => response(
      200, JSON.stringify({ version: '3.20.0', timeZone: 'Europe/Oslo', ...(webPush ? { webPush } : {}) }),
    );

    it('says how to add PELS to the Home Screen in an iPhone tab, where Safari offers no push', async () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      );
      listHouse();
      await loadLauncher(versionAnswer(true), () => expect(panel().hidden).toBe(false));

      expect(hint().hidden).toBe(false);
      expect(hint().textContent).toContain('Add to Home Screen');
      expect(row().hidden).toBe(true);
    });

    it('offers the switch in a browser tab that supports push, and names a Homey whose PELS predates it', async () => {
      vi.stubGlobal('PushManager', class {});
      vi.stubGlobal('Notification', Object.assign(class {}, { permission: 'default' }));
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { getRegistration: async () => undefined },
      });
      try {
        listHouse();
        await loadLauncher(versionAnswer(false), () => {
          expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0');
        });

        expect(panel().hidden).toBe(false);
        expect(row().hidden).toBe(false);
        expect(hint().hidden).toBe(true);
        const toggle = document.getElementById('webapp-notifications-switch') as HTMLElement & { disabled: boolean };
        await vi.waitFor(() => expect(toggle.disabled).toBe(true));
        expect(document.getElementById('webapp-notifications-status')?.textContent)
          .toBe('Update PELS on House to get its alerts here.');
      } finally {
        Reflect.deleteProperty(navigator, 'serviceWorker');
      }
    });

    it('hands the subscription to the Homey on turning on, and takes it back on turning off', async () => {
      const SETTING = '/api/manager/apps/app/com.barelysufficient.pels/setting/web_push_subscriptions';
      const point = new Uint8Array(65).fill(7);
      point[0] = 4;
      let current: PushSubscription | null = null;
      const unsubscribe = vi.fn(async () => { current = null; return true; });
      const subscription = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic',
        getKey: (name: string) => (name === 'p256dh' ? point.buffer : new Uint8Array(16).fill(9).buffer),
        unsubscribe,
      } as unknown as PushSubscription;
      const registration = {
        pushManager: {
          getSubscription: async () => current,
          subscribe: vi.fn(async () => { current = subscription; return subscription; }),
        },
      };
      vi.stubGlobal('PushManager', class {});
      vi.stubGlobal('Notification', Object.assign(class {}, {
        permission: 'granted',
        requestPermission: vi.fn(async () => 'granted'),
      }));
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          register: vi.fn(async () => registration),
          ready: Promise.resolve(registration),
          getRegistration: async () => registration,
        },
      });
      let stored: unknown = null;
      const writes: unknown[] = [];
      try {
        listHouse();
        await loadLauncher((pathname) => {
          if (pathname === SETTING) return response(200, JSON.stringify(stored));
          return versionAnswer(true)();
        }, () => {
          expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0');
        });
        const fetchMock = vi.mocked(window.fetch);
        fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === SETTING && init?.method === 'PUT') {
            stored = (JSON.parse(String(init.body)) as { value: unknown }).value;
            writes.push(stored);
            return response(200, '');
          }
          if (url.pathname === SETTING) return response(200, JSON.stringify(stored));
          return versionAnswer(true)();
        });

        const toggle = document.getElementById('webapp-notifications-switch') as HTMLElement & { selected: boolean };
        toggle.selected = true;
        toggle.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(writes).toHaveLength(1));
        const [installId, entry] = Object.entries(stored as Record<string, Record<string, string>>)[0] ?? [];
        expect(entry).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic' });
        expect(entry?.vapidPrivateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const local = JSON.parse(window.localStorage.getItem('pels.webapp.push.v1') ?? 'null') as
          { installId: string; syncedHomeyIds: string[] };
        await vi.waitFor(() => expect(JSON.parse(window.localStorage.getItem('pels.webapp.push.v1') ?? '{}'))
          .toMatchObject({ installId, syncedHomeyIds: [HOMEY_ID] }));
        expect(local.installId).toBe(installId);
        expect(toggle.selected).toBe(true);

        toggle.selected = false;
        toggle.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalled());
        expect(stored).toEqual({});
        // The card was seen with the switch off, so later starts open straight away.
        expect(JSON.parse(window.localStorage.getItem('pels.webapp.push.v1') ?? 'null')).toEqual({ offerShown: true });
        expect(toggle.selected).toBe(false);
      } finally {
        Reflect.deleteProperty(navigator, 'serviceWorker');
      }
    });

    describe('on a start', () => {
      const listLastHouse = () => window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
        homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
        lastHomeyId: HOMEY_ID,
      }));
      const offerShown = () => (
        JSON.parse(window.localStorage.getItem('pels.webapp.push.v1') ?? '{}') as { offerShown?: boolean }
      ).offerShown === true;
      const startAt = (search: string, hash = '') => {
        const assign = vi.fn();
        vi.stubGlobal('location', { ...window.location, search, hash, assign });
        return assign;
      };
      beforeEach(() => {
        vi.stubGlobal('PushManager', class {});
        vi.stubGlobal('Notification', Object.assign(class {}, { permission: 'default' }));
        Object.defineProperty(navigator, 'serviceWorker', {
          configurable: true,
          value: { getRegistration: async () => undefined },
        });
        listLastHouse();
      });
      afterEach(() => Reflect.deleteProperty(navigator, 'serviceWorker'));

      it('stays on the list once to show the switch, then opens the Homey straight away', async () => {
        const first = startAt('');
        await loadLauncher(versionAnswer(true), () => expect(offerShown()).toBe(true));
        expect(panel().hidden).toBe(false);
        expect(first).not.toHaveBeenCalled();

        const second = startAt('');
        await loadLauncher(versionAnswer(true), () => expect(second).toHaveBeenCalled());
        expect(String(second.mock.calls[0]?.[0])).toBe(`v3.20.0/#homey=${HOMEY_ID}`);
      });

      it.each([
        ['a notification names the Homey', `?open=${HOMEY_ID}`, true],
        ['the Homey\'s PELS does not send', '', false],
      ])('opens straight away when %s', async (_case, search, webPush) => {
        const assign = startAt(search);
        await loadLauncher(versionAnswer(webPush), () => expect(assign).toHaveBeenCalled());
        expect(offerShown()).toBe(false);
      });

      it('brings the card into view and focus when the open app\'s bell links to it', async () => {
        startAt('?choose', '#webapp-notifications-panel');
        await loadLauncher(versionAnswer(true), () => expect(panel().hidden).toBe(false));
        expect(document.activeElement).toBe(panel());
        expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(panel());
      });
    });

    it('stays out of the way where the browser has no push', async () => {
      listHouse();
      await loadLauncher(versionAnswer(true), () => {
        expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0');
      });
      expect(panel().hidden).toBe(true);
    });
  });

  it('finds a build published after the page loaded when checked again', async () => {
    window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
      lastHomeyId: null,
    }));
    publishedVersions = '["3.19.0"]';
    const list = () => document.getElementById('webapp-homey-list')?.textContent ?? '';
    await loadLauncher(
      () => response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo"}'),
      () => expect(list()).toContain('newer than the web app'),
    );

    publishedVersions = '["3.19.0","3.20.0"]';
    const checkAgain = [...document.querySelectorAll('md-text-button')]
      .find((element) => element.textContent === 'Check again') as HTMLElement;
    checkAgain.click();

    await vi.waitFor(() => expect(list()).toContain('PELS 3.20.0'));
  });

  // Where an API key is sent must come from the owner: a crafted link naming
  // someone else's Homey must not be able to collect keys.
  it.each(['add', 'open'])('never fills in the add form from ?%s=', async (param) => {
    window.history.replaceState(null, '', `/?${param}=${HOMEY_ID}`);
    try {
      await loadLauncher(() => response(200, 'null'));
      const addressField = document.querySelector('#webapp-add-form [name="address"]') as TextField;
      expect(addressField.value).toBe('');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  describe('choosing where to reach a Homey', () => {
    const CLOUD = `https://${HOMEY_ID}.homey.fixture.homeypro.net`;
    const LOCAL = 'https://192-168-1-50.homey.homeylocal.com';
    const stored = () => JSON.parse(window.localStorage.getItem('pels.webapp.homeys.v1') ?? '{}') as {
      homeys: { baseUrl: string; localUrl?: string | null }[];
    };
    const listHouse = (localUrl: string | null) => window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t', localUrl }],
      lastHomeyId: HOMEY_ID,
    }));
    // The build path and the address choice handed to it in this tab.
    const openWith = async (search: string, homey: (pathname: string, url: URL) => Response) => {
      const assign = vi.fn();
      vi.stubGlobal('location', { ...window.location, search, assign });
      await loadLauncher(homey, () => expect(assign).toHaveBeenCalled());
      const handed = JSON.parse(window.sessionStorage.getItem('pels.webapp.addressChoice') ?? 'null') as
        { baseUrl: string } | null;
      const address = handed?.baseUrl.includes('homeylocal') ? 'local' : 'cloud';
      return `${String(assign.mock.calls[0]?.[0])} ${address}`;
    };
    beforeEach(() => window.sessionStorage.clear());
    const version = (localAddress: string | null) => response(
      200,
      JSON.stringify({ version: '3.20.0', timeZone: 'Europe/Oslo', homeyId: HOMEY_ID, localAddress }),
    );

    it('switches a listed Homey to the cloud host the PELS settings page links with', async () => {
      listHouse(null);
      const hosts: string[] = [];
      await openWith(`?open=${HOMEY_ID}&via=${encodeURIComponent(CLOUD)}`, (pathname, url) => {
        hosts.push(`${url.origin}${pathname}`);
        return pathname === '/api/manager/system/ping' ? response(200, '') : version(null);
      });

      expect(stored().homeys[0]?.baseUrl).toBe(CLOUD);
      expect(hosts).toEqual([`${CLOUD}/api/manager/system/ping`, `${CLOUD}${VERSION_PATH}`]);
    });

    it('keeps the relay when the linked cloud host does not answer', async () => {
      listHouse(null);
      await openWith(`?open=${HOMEY_ID}&via=${encodeURIComponent(CLOUD)}`, (pathname, url) => (
        url.origin === CLOUD ? response(502, '') : version(null)
      ));

      expect(stored().homeys[0]?.baseUrl).toBe(`https://${HOMEY_ID}.connect.athom.com`);
    });

    it('ignores a linked host that is not this Homey\'s', async () => {
      listHouse(null);
      await openWith(`?open=${HOMEY_ID}&via=${encodeURIComponent('https://evil.example')}`, () => version(null));

      expect(stored().homeys[0]?.baseUrl).toBe(`https://${HOMEY_ID}.connect.athom.com`);
    });

    // A Homey added by its bare id at home learns the cloud host PELS kept, so
    // it is not left on the relay when the phone leaves home.
    it('switches to the cloud host PELS reports once it answers, and opens there', async () => {
      listHouse(null);
      const path = await openWith('', (pathname, url) => {
        if (pathname === '/api/manager/system/ping') return response(url.origin === CLOUD ? 200 : 502, '');
        return response(200, JSON.stringify({
          version: '3.20.0', timeZone: 'Europe/Oslo', homeyId: HOMEY_ID, localAddress: null, cloudHost: CLOUD,
        }));
      });

      expect(stored().homeys[0]?.baseUrl).toBe(CLOUD);
      expect(path).toBe(`v3.20.0/#homey=${HOMEY_ID} cloud`);
      expect(JSON.parse(window.sessionStorage.getItem('pels.webapp.addressChoice') ?? 'null'))
        .toEqual({ homeyId: HOMEY_ID, baseUrl: CLOUD });
    });

    it('opens on the home network at once, and keeps the cloud host PELS reports for later', async () => {
      listHouse(LOCAL);
      const path = await openWith('', (pathname, url) => {
        if (pathname === '/api/manager/system/ping') {
          return url.origin === LOCAL
            ? new Response('', { status: 200, headers: { 'X-Homey-ID': HOMEY_ID } })
            : response(200, '');
        }
        return response(200, JSON.stringify({
          version: '3.20.0', timeZone: 'Europe/Oslo', homeyId: HOMEY_ID, localAddress: '192.168.1.50:80', cloudHost: CLOUD,
        }));
      });

      expect(path).toBe(`v3.20.0/#homey=${HOMEY_ID} local`);
      await vi.waitFor(() => expect(stored().homeys[0]?.baseUrl).toBe(CLOUD));
    });

    it('keeps the relay when the cloud host PELS reports does not answer', async () => {
      listHouse(null);
      await openWith('', (pathname, url) => {
        if (url.origin === CLOUD) return response(502, '');
        return response(200, JSON.stringify({
          version: '3.20.0', timeZone: 'Europe/Oslo', homeyId: HOMEY_ID, localAddress: null, cloudHost: CLOUD,
        }));
      });

      expect(stored().homeys[0]?.baseUrl).toBe(`https://${HOMEY_ID}.connect.athom.com`);
    });

    it('keeps the home-network address the Homey reports, and tries it before opening', async () => {
      listHouse(null);
      const path = await openWith('', (pathname) => (pathname === '/api/manager/system/ping'
        ? new Response('', { status: 200, headers: { 'X-Homey-ID': HOMEY_ID } })
        : version('192.168.1.50:80')));

      expect(stored().homeys[0]?.localUrl).toBe(LOCAL);
      expect(path).toBe(`v3.20.0/#homey=${HOMEY_ID} local`);
    });

    it('opens on the home network when this Homey answers there', async () => {
      listHouse(LOCAL);
      const hosts: string[] = [];
      const path = await openWith('', (pathname, url) => {
        hosts.push(url.origin);
        if (pathname === '/api/manager/system/ping') {
          return new Response('', { status: 200, headers: { 'X-Homey-ID': HOMEY_ID } });
        }
        return version('192.168.1.50:80');
      });

      expect(path).toBe(`v3.20.0/#homey=${HOMEY_ID} local`);
      expect(hosts).toEqual([LOCAL, LOCAL]);
    });

    it('stays on the cloud when another Homey answers on the home-network address', async () => {
      listHouse(LOCAL);
      const path = await openWith('', (pathname) => (pathname === '/api/manager/system/ping'
        ? new Response('', { status: 200, headers: { 'X-Homey-ID': 'bbbbbbbbbbbbbbbbbbbbbbbb' } })
        : version(null)));

      expect(path).toBe(`v3.20.0/#homey=${HOMEY_ID} cloud`);
    });
  });

  describe('adding Homeys to a phone', () => {
    const CABIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const listed = (homeys: object[]) => window.localStorage.setItem(
      'pels.webapp.homeys.v1',
      JSON.stringify({ homeys, lastHomeyId: null }),
    );
    const house = { name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' };
    const versionAnswer = () => response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo"}');

    it('shows a code on the computer, and takes it away when done', async () => {
      listed([house]);
      await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-pair-phone')?.hidden).toBe(false));

      document.getElementById('webapp-pair-phone')?.click();
      expect(document.getElementById('webapp-pair-panel')?.hidden).toBe(false);
      expect(document.querySelectorAll('#webapp-pair-codes svg')).toHaveLength(1);

      document.getElementById('webapp-pair-done')?.click();
      expect(document.getElementById('webapp-pair-codes')?.children).toHaveLength(0);
    });

    it('takes the code away when a Homey is removed', async () => {
      listed([house, { ...house, name: 'Cabin', homeyId: CABIN_ID, baseUrl: `https://${CABIN_ID}.connect.athom.com` }]);
      await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-pair-phone')?.hidden).toBe(false));
      document.getElementById('webapp-pair-phone')?.click();

      ([...document.querySelectorAll('md-text-button')].find((element) => element.textContent === 'Remove') as HTMLElement)
        .click();
      ([...document.querySelectorAll('md-filled-tonal-button')]
        .find((element) => element.textContent === 'Remove') as HTMLElement).click();

      await vi.waitFor(() => expect(document.getElementById('webapp-pair-panel')?.hidden).toBe(true));
      expect(document.getElementById('webapp-pair-codes')?.children).toHaveLength(0);
    });

    it('names a Homey whose code cannot fit instead of failing the panel', async () => {
      listed([house, { ...house, name: 'x'.repeat(3000), homeyId: CABIN_ID, baseUrl: `https://${CABIN_ID}.connect.athom.com` }]);
      await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-pair-phone')?.hidden).toBe(false));

      document.getElementById('webapp-pair-phone')?.click();

      expect(document.querySelectorAll('#webapp-pair-codes figure')).toHaveLength(1);
      expect(document.getElementById('webapp-pair-codes')?.textContent).toContain('the name is too long for a code');
    });

    it('shows a code per Homey when they do not fit in one', async () => {
      const many = Array.from({ length: 12 }, (_unused, index) => ({
        name: `Homey ${index}`,
        homeyId: index.toString(16).padStart(24, 'a'),
        token: `${'1'.repeat(36)}:${'2'.repeat(36)}:${index.toString().padStart(40, '3')}`,
        baseUrl: `https://${index.toString(16).padStart(24, 'a')}.homey.fixture.homeypro.net`,
      }));
      listed(many);
      await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-pair-phone')?.hidden).toBe(false));

      document.getElementById('webapp-pair-phone')?.click();

      const codes = [...document.querySelectorAll('#webapp-pair-codes figure')];
      expect(codes).toHaveLength(12);
      expect(codes[3]?.textContent).toBe('Homey 3');
    });

    it('takes the code out of the address bar and adds its Homeys only when asked', async () => {
      listed([{ ...house, localUrl: 'https://192-168-1-50.homey.homeylocal.com' }]);
      const { pairingLink } = await import('../src/remote/phonePairing.ts');
      const link = pairingLink('http://localhost:3000/', [
        { name: 'Home', homeyId: HOMEY_ID, token: 'u:new:key', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, localUrl: null },
        { name: 'Cabin', homeyId: CABIN_ID, token: 'u:s:t', baseUrl: `https://${CABIN_ID}.connect.athom.com`, localUrl: null },
      ]);
      window.history.replaceState(null, '', `/${new URL(link).hash}`);
      try {
        await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false));

        expect(window.location.hash).toBe('');
        expect(document.getElementById('webapp-import-text')?.textContent).toContain('Home, Cabin');
        expect(storedNames()).toEqual(['House']);

        document.getElementById('webapp-import-add')?.click();

        await vi.waitFor(() => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(true));
        const stored = JSON.parse(window.localStorage.getItem('pels.webapp.homeys.v1') ?? '{}') as {
          homeys: { name: string; token: string; localUrl: string | null }[];
        };
        expect(stored.homeys.map(({ name, token, localUrl }) => [name, token, localUrl])).toEqual([
          ['Home', 'u:new:key', 'https://192-168-1-50.homey.homeylocal.com'],
          ['Cabin', 'u:s:t', null],
        ]);
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });

    const scan = async (homeys: object[], search = '') => {
      const { pairingLink } = await import('../src/remote/phonePairing.ts');
      const link = pairingLink('http://localhost:3000/', homeys as never);
      window.history.replaceState(null, '', `/${search}${new URL(link).hash}`);
    };
    const stored = () => (JSON.parse(window.localStorage.getItem('pels.webapp.homeys.v1') ?? '{"homeys":[]}') as {
      homeys: { name: string; token: string; baseUrl: string }[];
    }).homeys;

    it('keeps a saved key that Homey does not accept in place of the one in the code', async () => {
      const cloud = `https://${HOMEY_ID}.homey.fixture.homeypro.net`;
      listed([{ ...house, baseUrl: cloud }]);
      await scan([{ name: 'Home', homeyId: HOMEY_ID, token: 'a:b:c', baseUrl: `https://${HOMEY_ID}.connect.athom.com` }]);
      try {
        await loadLauncher(
          (pathname) => (pathname === KEY_CHECK_PATH ? response(401, '{"error":"Invalid Session"}') : versionAnswer()),
          () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false),
        );
        expect(document.getElementById('webapp-import-text')?.textContent).toContain('key saved here for Home');

        document.getElementById('webapp-import-add')?.click();

        await vi.waitFor(() => expect(document.getElementById('webapp-import-text')?.textContent)
          .toBe('Kept the key saved here for Home: Homey refused the key in the code.'));
        expect(stored()).toEqual([{ ...house, baseUrl: cloud, localUrl: null }]);
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });

    it('says a Homey could not be reached, not that its key was refused', async () => {
      listed([house]);
      await scan([{ name: 'Home', homeyId: HOMEY_ID, token: 'a:b:c', baseUrl: `https://${HOMEY_ID}.connect.athom.com` }]);
      try {
        await loadLauncher(
          (pathname) => (pathname === KEY_CHECK_PATH ? response(502, '') : versionAnswer()),
          () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false),
        );

        document.getElementById('webapp-import-add')?.click();

        await vi.waitFor(() => expect(document.getElementById('webapp-import-text')?.textContent)
          .toContain('that Homey could not be reached'));
        expect(stored()[0]?.token).toBe('u:s:t');
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });

    it('replaces a saved key Homey accepts, and keeps the cloud host learned here', async () => {
      const cloud = `https://${HOMEY_ID}.homey.fixture.homeypro.net`;
      listed([{ ...house, baseUrl: cloud }]);
      await scan([{ name: 'Home', homeyId: HOMEY_ID, token: 'u:new:key', baseUrl: `https://${HOMEY_ID}.connect.athom.com` }]);
      try {
        await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false));

        document.getElementById('webapp-import-add')?.click();

        await vi.waitFor(() => expect(stored()[0]?.token).toBe('u:new:key'));
        expect(stored()[0]?.baseUrl).toBe(cloud);
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });

    it('adds none of a code\'s Homeys when the browser refuses to store them', async () => {
      await scan([
        { name: 'Home', homeyId: HOMEY_ID, token: 'u:s:t', baseUrl: `https://${HOMEY_ID}.connect.athom.com` },
        { name: 'Cabin', homeyId: CABIN_ID, token: 'u:s:t', baseUrl: `https://${CABIN_ID}.connect.athom.com` },
      ]);
      try {
        await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false));
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new Error('QuotaExceededError');
        });

        document.getElementById('webapp-import-add')?.click();

        await vi.waitFor(() => expect(document.getElementById('webapp-import-text')?.textContent)
          .toContain('did not save'));
        vi.restoreAllMocks();
        expect(stored()).toEqual([]);
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });

    it('asks before adding, and opens nothing, even when a link names a Homey', async () => {
      listed([house]);
      const assign = vi.fn();
      await scan([{ name: 'Cabin', homeyId: CABIN_ID, token: 'u:s:t', baseUrl: `https://${CABIN_ID}.connect.athom.com` }], `?open=${HOMEY_ID}`);
      vi.stubGlobal('location', { ...window.location, assign });
      try {
        await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false));
        await vi.waitFor(() => expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0'));

        expect(assign).not.toHaveBeenCalled();
        expect(stored().map((homey) => homey.name)).toEqual(['House']);
      } finally {
        vi.unstubAllGlobals();
        window.history.replaceState(null, '', '/');
      }
    });

    it('says when a code could not be read, and adds nothing', async () => {
      window.history.replaceState(null, '', '/#pair=not-a-code');
      try {
        await loadLauncher(versionAnswer, () => expect(document.getElementById('webapp-import-panel')?.hidden).toBe(false));

        expect(document.getElementById('webapp-add-panel')?.hidden).toBe(true);
        expect(document.getElementById('webapp-homeys-panel')?.hidden).toBe(true);
        expect(document.getElementById('webapp-import-title')?.textContent).toBe('This code could not be read');
        expect(document.getElementById('webapp-import-add')?.hidden).toBe(true);
        expect(window.location.hash).toBe('');
      } finally {
        window.history.replaceState(null, '', '/');
      }
    });
  });

  it('asks before removing a Homey, and keeps it on Keep', async () => {
    window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
      lastHomeyId: null,
    }));
    window.history.replaceState(null, '', '/?choose');
    try {
      const list = () => document.getElementById('webapp-homey-list')?.textContent ?? '';
      await loadLauncher(
        () => response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo"}'),
        () => expect(list()).toContain('PELS 3.20.0'),
      );
      const textButton = (label: string) => [...document.querySelectorAll('md-text-button')]
        .find((element) => element.textContent === label) as HTMLElement;

      textButton('Remove').click();
      expect(list()).toContain('Remove House from this browser?');
      textButton('Keep').click();

      expect(list()).not.toContain('Remove House from this browser?');
      expect(storedNames()).toEqual(['House']);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('asks for a new key for the Homey that refused the saved one', async () => {
    window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
      lastHomeyId: HOMEY_ID,
    }));
    window.history.replaceState(null, '', `/?reauth=${HOMEY_ID}`);
    try {
      await loadLauncher(() => response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo"}'));

      expect(document.getElementById('webapp-add-title')?.textContent).toBe('New key for House');
      expect(document.getElementById('webapp-add-submit')?.textContent).toBe('Save key');
      expect(document.getElementById('webapp-add-homey')?.hidden).toBe(true);
      expect(keyField().error).toBe(false);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('points the key hint at the API Keys page of the Homey a link names', async () => {
    window.history.replaceState(null, '', `/?open=${HOMEY_ID}`);
    try {
      await loadLauncher(() => response(200, 'null'));
      expect(document.getElementById('webapp-api-keys-link')?.getAttribute('href'))
        .toBe(`https://my.homey.app/homeys/${HOMEY_ID}/settings/system/api-keys`);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('shows the add form for a named Homey that is not listed, not the last one', async () => {
    window.localStorage.setItem('pels.webapp.homeys.v1', JSON.stringify({
      homeys: [{ name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t' }],
      lastHomeyId: HOMEY_ID,
    }));
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, search: '?open=bbbbbbbbbbbbbbbbbbbbbbbb', assign });
    try {
      await loadLauncher(
        () => response(200, '{"version":"3.20.0","timeZone":"Europe/Oslo","homeyId":"x"}'),
        () => expect(document.getElementById('webapp-homey-list')?.textContent).toContain('PELS 3.20.0'),
      );
      expect(assign).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
