import type { SettingsUiDeviceView } from '../src/ui/state.ts';
import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import { installHomeyMock } from './helpers/homeyApiMock.ts';
import { SETTINGS_UI_DEVICES_PATH, SETTINGS_UI_POWER_PATH } from '../../contracts/src/settingsUi/paths.ts';
import { buildPlanMeta, buildUnmeasuredPlanMeta, projectedPeriod } from './helpers/planMetaFixture.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';
import { HOMEY_ENERGY_SETUP_DOCS_URL, HOMEY_ENERGY_SETUP_REASON } from '../../shared-domain/src/homeyEnergySetup.ts';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  // `Document.hidden` is non-optional in lib.dom, so intersecting an optional
  // `hidden?` still yields a required property and `delete` rejects it. Go
  // through `unknown` to the shape this teardown actually manipulates: a bag
  // carrying an optional override the tests stamp on and clear.
  delete (document as unknown as { hidden?: boolean }).hidden;
});

describe('Redesign plan UI', () => {
  
  const setupPlanDom = () => {
    document.body.innerHTML = `
      <section id="overview-panel">
        <div id="plan-redesign-surface"></div>
      </section>
    `;
  };
  
  const admitMainHomeMembership = async () => {
    const homey = installHomeyMock();
    const { setHomeyClient } = await import('../src/ui/homey.ts');
    setHomeyClient(homey);
    const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
  };
  
  const normalizePlanSnapshot = (plan: unknown): unknown => {
    if (!plan || typeof plan !== 'object') return plan;
    const snapshot = plan as { devices?: Array<Record<string, unknown>>; generatedAtMs?: number };
    if (!Array.isArray(snapshot.devices)) return plan;
    return { ...snapshot, devices: snapshot.devices.map((device) => ({ ...uiDeviceFixture(device, false,
      snapshot.generatedAtMs ?? Date.now()), priority: device.priority })) };
  };

  const renderPlanSnapshot = async (plan: unknown, dryRun = false) => {
    vi.resetModules();
    setupPlanDom();
    await admitMainHomeMembership();
    const normalized = normalizePlanSnapshot(plan) as { devices?: Array<Record<string, unknown>> };
    // The Overview renders the DEVICE list joined to the plan, so a plan
    // fixture alone no longer draws cards. Seed the device payload these
    // fixtures imply: in production the device list is a superset of the plan's
    // devices, so mirroring the plan's ids is the faithful minimum. A device in
    // the plan is one PELS manages.
    const { state } = await import('../src/ui/state.ts');
    state.dryRun = dryRun;
    state.latestDevices = (normalized.devices ?? []).map((device: Record<string, unknown>) => ({
      id: device.id,
      name: device.name,
      priority: device.priority,
      targets: [],
      available: true,
      managed: true,
    })) as unknown as typeof state.latestDevices;
    state.devicesLoaded = true;
    const { renderPlan } = await import('../src/ui/plan.ts');
    renderPlan(normalized as Parameters<typeof renderPlan>[0]);
  };
  
  const getFirstPlanCard = (): HTMLElement | null => (
    document.querySelector('[data-device-id]') as HTMLElement | null
  );
  
  const getReasonText = (deviceId: string): string | undefined => (
    (document.querySelector(`[data-device-id="${deviceId}"] .plan-card__reason`) as HTMLElement | null)
      ?.textContent
      ?.trim()
  );
  
  const getMetricText = (deviceId: string): string | undefined => (
    (document.querySelector(`[data-device-id="${deviceId}"] .plan-card__state-power`) as HTMLElement | null)
      ?.textContent
      ?.trim()
  );
  
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    delete (document as unknown as { hidden?: boolean }).hidden;
  });
  
  describe('Overview plan UI', () => {
    const heroText = (selector: string): string | undefined => (
      document.querySelector(`.plan-hero ${selector}`)?.textContent?.trim()
    );
    const heroFacts = (): string[][] => Array.from(document.querySelectorAll('.plan-hero dl > div'))
      .map((row) => Array.from(row.children).map((cell) => cell.textContent ?? ''));

    it('renders the hero and priority-sorted cards', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.2, softLimitKw: 11, hardCapLimitKw: 14, controlledKw: 3.1, uncontrolledKw: 2.1,
          usedKWh: 4.2, hourBudgetKWh: 11, softLimitSource: 'daily', capacityPeriodProjection: projectedPeriod(4.9),
        }),
        devices: [
          { id: 'dev-2', name: 'Second', priority: 2, currentState: 'on', plannedState: 'keep' },
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'on', plannedState: 'keep' },
        ],
      });

      expect(heroText('h2')).toBe('On track this hour');
      expect(Array.from(document.querySelectorAll('.plan-hero .pels-meter-figure__caption')).map((el) => el.textContent))
        .toEqual(['5.2 kW nowReduces near 11.0 kW', 'This hourHeading for 4.9 of 11.0 kWh']);
      expect(document.querySelectorAll('.plan-hero .pels-meter-track')).toHaveLength(2);
      expect(document.querySelector('.plan-hero .plan-chip')).toBeNull();
      expect(document.querySelector('.plan-hero')?.hasAttribute('data-alarming')).toBe(false);
      expect(document.querySelector('.plan-hero details')?.hasAttribute('open')).toBe(false);
      expect(heroFacts()).toEqual([['Managed devices', '3.1 kW'], ['Background', '2.1 kW']]);
      // List order already encodes priority, so no card carries a rank chip.
      expect(document.querySelector('.plan-card__chips .plan-chip--rank')).toBeNull();
      expect(Array.from(document.querySelectorAll('.entity-name')).map((el) => el.textContent?.trim()))
        .toEqual(['First', 'Second']);
    });

    it('turns alarming when a quarter heads over the target with nothing left to ease off', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          // 1 kWh + 6 kW × 5 min = 1.5 kWh, past the 1.25 kWh quarter cap.
          capacityPeriodProjection: projectedPeriod(1.5, true),
          reliefExhausted: true,
          capacityPeriodMinutes: 15, totalKw: 6, hardCapLimitKw: 5, usedKWh: 1, hourBudgetKWh: 1.2, minutesRemaining: 5,
        }),
        devices: [{ id: 'dev-1', name: 'Heater', priority: 1, currentState: 'off', plannedState: 'shed' }],
      });

      expect(heroText('h2')).toBe('Heading over your target');
      expect(heroText('p')).toBe('Turn off other appliances.');
      expect(heroText('.pels-meter-figure__caption')).toBe('1.50 kWh expectedTarget 1.25 kWh');
      expect(document.querySelector('.plan-hero')?.hasAttribute('data-alarming')).toBe(true);
      expect(document.querySelector('.plan-hero .pels-meter-track__fill[data-tone="critical"]')).not.toBeNull();
      expect(heroFacts()[0]).toEqual(['Already limited', 'Heater']);
    });

    it('withholds the trajectory while the quarter has partial coverage', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: { kind: 'none' }, capacityPeriodMinutes: 15, capacityPeriodCoverageComplete: false,
          totalKw: 6, hardCapLimitKw: 5, usedKWh: 1, hourBudgetKWh: 1.2, minutesRemaining: 5,
        }),
        devices: [{ id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'keep' }],
      });

      expect(heroText('h2')).toBe('No limit is holding devices back');
      expect(document.querySelector('.plan-hero')?.textContent).not.toMatch(/quarter|Heading|On track/);
    });

    it('renders no hero at all for an unmeasured cycle, and keeps the cards', async () => {
      // The silent-meter fail-closed plan. Nothing derived from a reading the
      // meter stopped confirming is honest to draw, so the no-readings banner
      // above is the whole surface (owner ruling 2026-09-02).
      await renderPlanSnapshot({
        meta: buildUnmeasuredPlanMeta({ totalKw: 1.5, softLimitKw: 2.3 }),
        devices: [{ id: 'dev-1', name: 'First', priority: 1, currentState: 'off', plannedState: 'shed' }],
      });

      expect(document.querySelector('.plan-hero')).toBeNull();
      expect(getFirstPlanCard()).not.toBeNull();
    });

    it('keeps the explanation behind the info button', async () => {
      await renderPlanSnapshot({ meta: buildPlanMeta(), devices: [] });
      const infoButton = document.querySelector('.pels-status-hero__info') as HTMLElement | null;
      expect(infoButton?.getAttribute('aria-label')).toBe('About this card');
      expect(infoButton?.getAttribute('data-tooltip')).toMatch(/kW is speed\. kWh is distance\./);
    });

    it.each(['capacity', 'daily_budget', 'deferred_objective_avoid'])(
      'never claims that no device is held beside a %s hold', async (code) => {
        await renderPlanSnapshot({
          meta: buildPlanMeta({ capacityPeriodProjection: { kind: 'none' } }),
          devices: [{ id: 'held-device', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'shed',
            reason: { code } }],
        });
        expect(document.querySelector('[data-device-id="held-device"]')?.getAttribute('data-state-kind')).toBe('held');
        expect(heroText('h2')).toBe(code === 'deferred_objective_avoid'
          ? 'No limit is holding devices back' : 'Holding back 1 device');
        expect(heroFacts().map(([, value]) => value)).toContain('Heater');
      },
    );

    it('speaks hypothetically in simulation', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta(),
        devices: [{ id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'shed',
          reason: { code: 'capacity' } }],
      }, true);
      expect(heroText('h2')).toBe('Would hold back 1 device');
    });

    it('renders the "Budget exempt" chip on device cards', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5}),
        devices: [
          {
            id: 'dev-always-on',
            name: 'Server rack',
            priority: 1,
            budgetExempt: true,
            currentState: 'on',
            plannedState: 'keep',
          },
        ],
      });
      expect(
        (document.querySelector('[data-device-id="dev-always-on"] .plan-chip--muted') as HTMLElement | null)
          ?.textContent?.trim(),
      ).toBe('Budget exempt');
    });

    it('renders three-row cards with the state word below the title, load, and real reason text', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 2.2, softLimitKw: 6}),
        devices: [
          {
            id: 'dev-heat',
            name: 'Living Room Heat Pump',
            currentState: 'on',
            plannedState: 'keep',
            expectedPowerKw: 1.6,
            currentDrawKw: 1.2,
            reason: {
              code: 'restore_need',
              fromTarget: '21°',
              toTarget: '22°',
              needKw: 0.4,
            },
            stateKind: 'active',
            stateTone: 'active',
          },
        ],
      });
  
      const card = getFirstPlanCard();
      expect(
        card?.querySelectorAll(':scope > *:not(md-ripple)'),
      ).toHaveLength(3);
      // With no cooldown running, the header no longer repeats the state word
      // as a chip — the state word lives in the below-title state row only.
      expect(card?.querySelector('.plan-state-chip-wrap')).toBeNull();
      expect(getMetricText('dev-heat')).toBe('1.2 kW');
      expect(getReasonText('dev-heat')).toBe('Raising target 21° to 22°');
      // One anatomy: the status word + kW share a single below-title row.
      expect(card?.querySelector('.plan-card__state-row')).toBeTruthy();
      expect((card?.querySelector('.plan-card__state-label') as HTMLElement | null)?.textContent?.trim()).toBe('Running');
    });

    it('shows no power figure on a thermostat that has no power reading', async () => {
      // PELS plans such a thermostat for its setpoints alone; the snapshot omits
      // `currentDrawKw`, and the card shows nothing rather than a placeholder.
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 2.2, softLimitKw: 6 }),
        devices: [
          {
            id: 'dev-vthermo',
            name: 'Hallway thermostat',
            currentState: 'on',
            plannedState: 'keep',
            expectedPowerKw: 1,
            temperature: { currentTemperature: 20, currentTarget: 21, plannedTarget: 21 },
            reason: { code: 'keep' },
            stateKind: 'active',
            stateTone: 'active',
          },
        ],
      });

      const card = document.querySelector('[data-device-id="dev-vthermo"]');
      expect(card?.querySelector('.plan-card__state-row')).toBeTruthy();
      expect(card?.querySelector('.plan-card__state-power')).toBeNull();
      expect(card?.textContent ?? '').not.toContain('kW');
    });
  
    it('prefers structured state presentation from the snapshot payload', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5}),
        devices: [
          {
            id: 'dev-held',
            name: 'Water Heater',
            currentState: 'off',
            plannedState: 'shed',
            stateKind: 'held',
            stateTone: 'held',
          },
        ],
      });
  
      const chip = document.querySelector('[data-device-id="dev-held"] .plan-state-chip-wrap .plan-chip') as HTMLElement | null;
      expect(chip).toBeNull();
    });
  
    it('surfaces starvation badges and the held-back reason line', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 4.2, softLimitKw: 5}),
        devices: [
          {
            id: 'dev-starved',
            name: 'Bathroom Floor',
            currentState: 'off',
            plannedState: 'shed',
            starvation: {
              isStarved: true,
              accumulatedMs: 23 * 60 * 1000,
            },
          },
        ],
      });
  
      const badgeTexts = Array.from(document.querySelectorAll('[data-device-id="dev-starved"] .plan-chip'))
        .map((el) => el.textContent?.trim());
      expect(badgeTexts).toContain('Held back');
      expect(getReasonText('dev-starved')).toBe('Waiting for available power');
      // Starvation summary is shown on device card, not in hero
    });
  
    it('updates countdown-based reasons during live ticks', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-20T12:00:00Z'));
      await renderPlanSnapshot({
        generatedAtMs: Date.now(),
        meta: buildPlanMeta({
          totalKw: 2.2,
          softLimitKw: 6,
          lastPowerUpdateMs: Date.now()}),
        devices: [
          {
            id: 'dev-cooldown',
            name: 'EV Charger',
            currentState: 'off',
            plannedState: 'keep',
            reason: { code: 'meter_settling', remainingSec: 10 },
          },
        ],
      });
  
      const timer = document.querySelector(
        '[data-device-id="dev-cooldown"] .plan-state-chip__timer',
      ) as (HTMLElement & { value?: number }) | null;
      expect(timer?.hidden).toBe(false);
      expect(timer?.value).toBeCloseTo(1, 2);

      vi.advanceTimersByTime(4_000);
      await Promise.resolve();

      expect(timer?.value).toBeCloseTo(0.6, 2);
    });

    it('keeps the authoritative status when the cooldown countdown expires', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-20T12:00:00Z'));
      await renderPlanSnapshot({
        generatedAtMs: Date.now(),
        meta: buildPlanMeta({
          totalKw: 2.2,
          softLimitKw: 6}),
        devices: [
          {
            id: 'dev-restore-cooldown',
            name: 'Heat Pump',
            currentState: 'off',
            plannedState: 'keep',
            reason: { code: 'cooldown_restore', remainingSec: 1 },
          },
        ],
      });

      const timer = document.querySelector(
        '[data-device-id="dev-restore-cooldown"] .plan-state-chip__timer',
      ) as (HTMLElement & { value?: number }) | null;
      expect(getReasonText('dev-restore-cooldown')).toBe('Waiting to resume — 1s');
      // The restore countdown reads as `Resuming` (card grammar) — an
      // off+keep cooldown card must never regress to "Idle" beside a
      // waiting-to-resume reason.
      const cooldownCard = document.querySelector(
        '[data-device-id="dev-restore-cooldown"]',
      ) as HTMLElement | null;
      expect(cooldownCard?.dataset.stateKind).toBe('resuming');
      expect(cooldownCard?.querySelector('.plan-card__state-label')?.textContent).toBe('Resuming');
      expect(timer?.hidden).toBe(false);
      // Cooldown summary is shown on device card, not as a hero chip

      vi.advanceTimersByTime(1_000);
      await Promise.resolve();

      // The expired countdown's line is stale until the next status: it goes,
      // rather than sticking at 0s, while the state word stays authoritative.
      expect(getReasonText('dev-restore-cooldown') ?? '').toBe('');
      expect(cooldownCard?.dataset.stateKind).toBe('resuming');
      const expiredTimer = document.querySelector(
        '[data-device-id="dev-restore-cooldown"] .plan-state-chip__timer',
      ) as HTMLElement | null;
      expect(expiredTimer === null || expiredTimer.hidden).toBe(true);
    });

    it('does not show an already-expired cooldown timer on initial render', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-20T12:00:02Z'));
      await renderPlanSnapshot({
        generatedAtMs: Date.parse('2026-04-20T12:00:00Z'),
        meta: buildPlanMeta({
          totalKw: 2.2,
          softLimitKw: 6}),
        devices: [
          {
            id: 'dev-expired-cooldown',
            name: 'Already Cool',
            currentState: 'off',
            plannedState: 'keep',
            reason: { code: 'cooldown_restore', remainingSec: 1 },
          },
        ],
      });

      const timer = document.querySelector(
        '[data-device-id="dev-expired-cooldown"] .plan-state-chip__timer',
      ) as HTMLElement | null;
      expect(getReasonText('dev-expired-cooldown') ?? '').toBe('');
      expect(timer === null || timer.hidden).toBe(true);
      // Cooldown summary lives on device card, not as a hero chip
    });
  
    it('dims idle devices and marks missing devices unavailable via state kind', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5}),
        devices: [
          { id: 'idle', name: 'Idle device', currentState: 'off', plannedState: 'inactive', stateKind: 'idle' },
          { id: 'missing', name: 'Missing device', currentState: 'unknown', plannedState: 'keep', stateKind: 'unavailable' },
        ],
      });
  
      expect(document.querySelector('[data-device-id="idle"]')?.className).toContain('plan-card--dim');
      expect(document.querySelector('[data-device-id="missing"]')?.getAttribute('data-state-kind')).toBe('unavailable');
    });
  
    it('offers power setup documentation without activating the device card', async () => {
      const onOpenDetail = vi.fn();
      document.addEventListener('open-device-detail', onOpenDetail);
      try {
        await renderPlanSnapshot({
          meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5 }),
          devices: [{
            id: 'plug', name: 'Fan plug', currentState: 'on', plannedState: 'keep',
            status: { ...uiDeviceFixture().status, kind: 'manual', label: 'Manual', tone: 'neutral',
              reason: { text: HOMEY_ENERGY_SETUP_REASON, tone: 'warning', offersHomeyEnergySetup: true } },
          }],
        });
        const card = document.querySelector<HTMLElement>('[data-device-id="plug"]');
        const link = card?.querySelector<HTMLAnchorElement>('a.plan-card__quiet-link');
        expect(card?.querySelector('.plan-card__reason')?.textContent).toBe(HOMEY_ENERGY_SETUP_REASON);
        expect(card?.querySelector('.plan-card__reason')?.getAttribute('data-tone')).toBe('warning');
        expect(link?.href).toBe(HOMEY_ENERGY_SETUP_DOCS_URL);
        expect(link?.target).toBe('_blank');
        // Keep jsdom from trying to open the external documentation.
        link?.addEventListener('click', (event) => event.preventDefault());
        link?.click();
        for (const key of ['Enter', ' ']) {
          link?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          link?.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
        }
        expect(onOpenDetail).not.toHaveBeenCalled();
        card?.click();
        expect(onOpenDetail).toHaveBeenCalledTimes(1);
      } finally {
        document.removeEventListener('open-device-detail', onOpenDetail);
      }
    });

    it('opens device details on click and keyboard activation', async () => {
      const detailEvents: string[] = [];
      document.addEventListener('open-device-detail', ((event: Event) => {
        detailEvents.push((event as CustomEvent<{ deviceId: string }>).detail.deviceId);
      }) as EventListener);
  
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5}),
        devices: [{ id: 'dev-open', name: 'Overview Device', currentState: 'on', plannedState: 'keep' }],
      });
  
      const row = document.querySelector('[data-device-id="dev-open"]') as HTMLElement;
      row.click();
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      row.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
  
      expect(detailEvents).toEqual(['dev-open', 'dev-open', 'dev-open']);
      expect(row.getAttribute('aria-label')).toBe('Open device details for Overview Device');
    });
  
    it('keeps unavailable managed devices visible when a present plan has no device decisions', async () => {
      vi.resetModules();
      setupPlanDom();
      const homey = installHomeyMock();
      const { setHomeyClient } = await import('../src/ui/homey.ts');
      setHomeyClient(homey);
      const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
      await refreshHomeScope();
      const { state } = await import('../src/ui/state.ts');
      // The device response is independent of the empty plan: an unavailable
      // device has not become unmanaged just because PELS has no decision for it.
      state.latestDevices = Array.from({ length: 5 }, (_, index) => (withDescriptorIdentity<SettingsUiDeviceView>({
        id: `unavailable-${index}`,
        name: `Unavailable heater ${index + 1}`,
        managed: true,
        priority: index + 1,
        available: false,
        targets: [],
        expectedPowerKw: 1,
        expectedPowerSource: 'default',
      })));
      state.devicesLoaded = true;
      const { renderPlan } = await import('../src/ui/plan.ts');

      renderPlan({ meta: buildPlanMeta({ totalKw: 2, softLimitKw: 5 }), devices: [], rescuableDeviceIds: [] });

      expect(document.querySelector('#plan-empty')).toBeNull();
      const cards = Array.from(document.querySelectorAll('#plan-cards .plan-card'));
      expect(cards).toHaveLength(5);
      expect(cards.map((card) => card.querySelector('.entity-name')?.textContent))
        .toEqual(state.latestDevices.map((device) => device.name));
      cards.forEach((card) => {
        expect(card.textContent).toContain('Unavailable in Homey.');
        expect(card.textContent).not.toContain('Waiting for the first power reading');
        expect(card.querySelector('.plan-card__state-power')).toBeNull();
      });
    });

    it('shows the empty state only when the home genuinely manages no devices', async () => {
      // There is ONE empty state now, and it is a device-list verdict. A
      // missing plan used to produce its own "No plan available yet" blank
      // page, which meant an owner with ten managed devices and no power
      // reading saw exactly what an owner with none saw. The cards come from
      // the device list, so a missing plan costs the DECISIONS, not the
      // devices — see the undecided-card test below.
      await renderPlanSnapshot({
        meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5}),
        devices: [],
      });
      expect((document.querySelector('#plan-empty') as HTMLElement | null)?.textContent)
        .toContain('No managed devices');
      // The empty state links straight to the Devices settings page; the
      // delegated [data-settings-target] click handler does the navigation.
      const manageLink = document.querySelector('#plan-empty-manage-devices') as HTMLElement | null;
      expect(manageLink?.getAttribute('data-settings-target')).toBe('devices');
    });

    it('renders a card per managed device when PELS has not decided yet', async () => {
      // The state before the first power reading. The device list is known and
      // the plan is not, so the owner sees their devices and what PELS is
      // waiting on — not a blank page.
      vi.resetModules();
      setupPlanDom();
      await admitMainHomeMembership();
      const { state } = await import('../src/ui/state.ts');
      state.latestDevices = [
        { id: 'dev-1', name: 'Heater', targets: [], available: true, managed: true },
      ] as unknown as typeof state.latestDevices;
      state.devicesLoaded = true;
      const { renderPlan } = await import('../src/ui/plan.ts');

      renderPlan(null);

      expect(document.querySelector('#plan-empty')).toBeNull();
      expect(document.querySelector('#plan-cards')?.textContent).toContain('Heater');
      expect(document.querySelector('#plan-cards')?.textContent)
        .toContain('Waiting for an update.');
    });

    it('keeps the device but drops its decision when the plan later becomes unavailable', async () => {
      vi.resetModules();
      setupPlanDom();
      await admitMainHomeMembership();
      // The Overview's cards are device rows, so seed the device list this
      // fixture implies.
      const { state } = await import('../src/ui/state.ts');
      state.latestDevices = [{
        id: 'dev-clear', name: 'Device to clear', targets: [], available: true, managed: true,
      }] as unknown as typeof state.latestDevices;
      state.devicesLoaded = true;
      const { renderPlan } = await import('../src/ui/plan.ts');

      renderPlan(normalizePlanSnapshot({
        meta: buildPlanMeta({ totalKw: 2.2, softLimitKw: 6}),
        devices: [{ id: 'dev-clear', name: 'Device to clear', currentState: 'on', plannedState: 'keep' }],
      }) as Parameters<typeof renderPlan>[0]);

      expect(document.querySelector('[data-device-id="dev-clear"]')).not.toBeNull();

      renderPlan(null);

      // The DECISION is gone, so the decided card is: `data-device-id` is
      // stamped by the plan-backed cards only. The DEVICE is not gone — losing
      // the plan is losing PELS's answer about the device, not the device
      // itself, and the surface says which one it lost.
      expect(document.querySelector('[data-device-id="dev-clear"]')).toBeNull();
      expect(document.querySelector('#plan-empty')).toBeNull();
      expect(document.querySelector('#plan-cards')?.textContent).toContain('Device to clear');
      expect(document.querySelector('#plan-cards')?.textContent)
        .toContain('Waiting for an update.');
    });

    it.each([
      ['loadDevicesForOverview', 'reject'],
      ['loadDevicesOnce', 'malformed list'],
      ['loadDevicesForOverview', 'malformed entry'],
    ] as const)('shows an unavailable device roster and recovers after %s %s', async (loader, failure) => {
      vi.resetModules();
      setupPlanDom();
      let failRead = true;
      const devices = [{
        id: 'recovered', name: 'Recovered heater', managed: true, available: true, targets: [],
        expectedPowerKw: 1, expectedPowerSource: 'default' as const,
        deviceClass: 'heater', deviceType: 'onoff' as const, isEvCharger: false,
        binaryControllable: false, isBatteryOrSolar: false,
      }];
      const plan = { meta: buildPlanMeta({ totalKw: 2, softLimitKw: 5 }), devices: [], rescuableDeviceIds: [] };
      const homey = installHomeyMock({
        uiState: { plan },
        apiHandlers: {
          [`GET ${SETTINGS_UI_DEVICES_PATH}`]: async () => {
            if (failRead && failure === 'reject') throw new Error('device read failed');
            if (failRead && failure === 'malformed list') return { devices: null };
            if (failRead && failure === 'malformed entry') return { devices: [{ available: true, managed: true }] };
            return { devices };
          },
        },
      });
      const { setHomeyClient, invalidateApiCache } = await import('../src/ui/homey.ts');
      setHomeyClient(homey);
      const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
      await refreshHomeScope();
      const { state } = await import('../src/ui/state.ts');
      const { renderPlan } = await import('../src/ui/plan.ts');
      const loaders = await import('../src/ui/uiRefreshTasks.ts');
      renderPlan(plan);

      loaders[loader]();
      await vi.waitFor(() => expect(state.devicesLoading).toBe(false));

      expect(state.devicesReadState).toBe('unavailable');
      expect(document.querySelector('#plan-devices-unavailable')?.textContent).toContain('Devices couldn’t be loaded.');
      expect(document.querySelector('#plan-empty')).toBeNull();
      expect(document.querySelector('.pels-meter-figure__value')?.textContent).toBe('2.0');

      failRead = false;
      loaders[loader]();
      await vi.waitFor(() => expect(document.querySelector('#plan-cards')?.textContent).toContain('Recovered heater'));
      await vi.waitFor(() => expect(state.devicesLoading).toBe(false));

      expect(state.devicesReadState).toBe('resolved');
      expect(state.devicesLoaded).toBe(true);
      expect(document.querySelector('#plan-devices-unavailable')).toBeNull();

      // A later device-panel read may fail; the admitted list stays usable.
      failRead = true;
      invalidateApiCache(SETTINGS_UI_DEVICES_PATH);
      loaders.loadDevicesOnce();
      await vi.waitFor(() => expect(state.devicesLoading).toBe(false));
      expect(state.devicesReadState).toBe('resolved');
      expect(state.latestDevices).toEqual(devices);
      expect(document.querySelector('#plan-cards')?.textContent).toContain('Recovered heater');
      expect(document.querySelector('#plan-devices-unavailable')).toBeNull();
    });

    it('refreshes the plan when the power endpoint fails', async () => {
      vi.resetModules();
      setupPlanDom();
      // The Overview's cards are device rows, so seed the device list this
      // fixture implies.
      const { state } = await import('../src/ui/state.ts');
      state.latestDevices = [{
        id: 'dev-refresh', name: 'Refreshed device', targets: [], available: true, managed: true,
      }] as unknown as typeof state.latestDevices;
      state.devicesLoaded = true;
      const homey = installHomeyMock({
        uiState: {
          plan: normalizePlanSnapshot({
            meta: buildPlanMeta({ totalKw: 2.2, softLimitKw: 6}),
            devices: [{ id: 'dev-refresh', name: 'Refreshed device', currentState: 'on', plannedState: 'keep' }],
          }),
        },
        apiHandlers: {
          [`GET ${SETTINGS_UI_POWER_PATH}`]: async () => {
            throw new Error('power unavailable');
          },
        },
      });
      const { setHomeyClient } = await import('../src/ui/homey.ts');
      const { refreshPlan } = await import('../src/ui/plan.ts');
      setHomeyClient(homey);
      const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
      await refreshHomeScope();

      await refreshPlan();

      expect(document.querySelector('[data-device-id="dev-refresh"]')).not.toBeNull();
      expect((document.querySelector('.entity-name') as HTMLElement | null)?.textContent?.trim())
        .toBe('Refreshed device');
    });

  });
});
