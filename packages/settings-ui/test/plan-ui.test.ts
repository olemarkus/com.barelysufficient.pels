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
    it('renders Belgian quarter-hour energy and trajectory wording', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          // 1 kWh + 6 kW × 5 min = 1.5 kWh, past the 1.25 kWh quarter cap.
          capacityPeriodProjection: projectedPeriod(1.5, true),
          capacityPeriodMinutes: 15,
          totalKw: 6,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          usedKWh: 1,
          hourBudgetKWh: 1.2,
          minutesRemaining: 5,
        }),
        devices: [
          { id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'shed' },
        ],
      });

      expect(document.body.textContent).toContain('Energy used this quarter');
      expect(document.body.textContent).toContain('Peak demand target this quarter 1.3 kWh');
      expect(document.body.textContent).toContain('Projected to exceed the peak demand target this quarter.');
    });

    it('withholds the Belgian trajectory while the quarter has partial coverage', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: { kind: 'none' },
          capacityPeriodMinutes: 15,
          capacityPeriodCoverageComplete: false,
          totalKw: 6,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          usedKWh: 1,
          hourBudgetKWh: 1.2,
          minutesRemaining: 5,
        }),
        devices: [],
      });

      expect(document.body.textContent).not.toContain('Energy used this quarter');
      expect(document.body.textContent).not.toContain('Projected to exceed the peak demand target this quarter.');
      expect(document.body.textContent).not.toContain('projected');
    });

    it('renders no hero at all for an unmeasured cycle — the cards stay, nothing computed is drawn', async () => {
      // The silent-meter fail-closed plan: the wire meta carries the bare
      // `powerIsMeasured: false` and no headroom or managed/background split.
      // Nothing derived from a reading the meter stopped confirming is honest
      // to draw — no chip, no subline, no bar — so the hero is absent and the
      // global no-readings banner above it is the whole surface (owner ruling
      // 2026-09-02). Before this, the hero said "Above safe pace · 1.0 kW
      // above safe pace" beside a bar drawn under the tick for the whole outage.
      await renderPlanSnapshot({
        meta: buildUnmeasuredPlanMeta({ totalKw: 1.5, softLimitKw: 2.3 }),
        devices: [
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'off', plannedState: 'shed' },
        ],
      });

      expect(document.querySelector('.plan-hero')).toBeNull();
      expect(document.body.textContent).not.toContain('Above reduction threshold');
      expect(document.body.textContent).not.toContain('above the reduction threshold');
      expect(getFirstPlanCard()).not.toBeNull();
    });

    it('renders the hero bars and priority-sorted cards', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.2,
          softLimitKw: 11,
          hardCapLimitKw: 14,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 14,
          controlledKw: 3.1,
          uncontrolledKw: 2.1,
          usedKWh: 4.2,
          hourBudgetKWh: 11,
          softLimitSource: 'daily',
          minutesRemaining: 8}),
        devices: [
          { id: 'dev-2', name: 'Second', priority: 2, currentState: 'on', plannedState: 'keep' },
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'off', plannedState: 'shed' },
        ],
      });

      // Power headline shows current total kW without repeating "now"
      const headlines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__headline'))
        .map((el) => el.textContent?.trim());
      expect(headlines).toContain('5.2 kW');
      // Power bar support text shows managed and other load breakdown only
      const supportLines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__energy-support'))
        .map((el) => el.textContent?.trim());
      expect(supportLines[0]).toContain('Managed 3.1 kW');
      expect(supportLines[0]).toContain('Background 2.1 kW');
      expect(supportLines).toHaveLength(1);
      // The subline names the binding ceiling: from 2026-08-02 the hero owns
      // that fact and the device cards stopped repeating it once per card, so
      // this is where the owner reads it (a hover tooltip is unreachable in the
      // touch WebView).
      expect((document.querySelector('.plan-hero .plan-hero__subline:not(.plan-hero__subline--muted)') as HTMLElement | null)
        ?.textContent?.trim()).toBe("PELS starts reducing loads near 11.0 kW · set by today's budget");
      // Energy section shows the explicit backend-provided hour budget, not legacy budget fields.
      expect(headlines.some((h) => h?.includes('4.2 of 11.0 kWh used'))).toBe(true);
      expect(document.querySelectorAll('.plan-hero .pels-meter-track')).toHaveLength(2);
      // Hero chip rail stays calm when on track + fresh: no chips at all.
      // Mode and price-level chips were demoted in PR9 (owner walk 2026-05-17).
      expect(document.querySelectorAll('.plan-hero .plan-chip')).toHaveLength(0);
      // No stale-data chip when power is fresh
      expect(document.querySelector('.plan-hero .plan-chip--alert')).toBeNull();
      // Priority rank chip removed in PR9 — list order already encodes priority.
      expect(document.querySelector('.plan-card__chips .plan-chip--rank')).toBeNull();

      const deviceNames = Array.from(document.querySelectorAll('.entity-name'))
        .map((el) => el.textContent?.trim());
      expect(deviceNames).toEqual(['First', 'Second']);
    });

    it('keeps the managed/background legend visible when managed draw is a known zero', async () => {
      // All managed devices idle (thermostats at setpoint report 0 W) is a
      // known split, not a missing one. Hiding the legend here reads as "the
      // split is broken" (owner feedback 2026-08-02) — a known 0 renders.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.2,
          softLimitKw: 11,
          controlledKw: 0,
          uncontrolledKw: 5.2,
          usedKWh: 4.2,
          hourBudgetKWh: 11,
          minutesRemaining: 8}),
        devices: [
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'off', plannedState: 'keep' },
        ],
      });

      const supportLines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__energy-support'))
        .map((el) => el.textContent?.trim());
      expect(supportLines[0]).toContain('Managed 0.0 kW');
      expect(supportLines[0]).toContain('Background 5.2 kW');
    });

    it('keeps the power bar and the split when the period is spent and the safe pace is zero', async () => {
      // A spent capacity period publishes a 0.0 kW safe pace. That is a real
      // state: the bar draws everything as overflow against a tick at zero.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 21,
          softLimitKw: 0,
          controlledKw: 0,
          uncontrolledKw: 21,
          usedKWh: 9.7,
          hourBudgetKWh: 9.5,
          minutesRemaining: 4}),
        devices: [
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'off', plannedState: 'shed' },
        ],
      });

      const supportLines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__energy-support'))
        .map((el) => el.textContent?.trim());
      expect(supportLines[0]).toBe('Managed 0.0 kW · Background 21.0 kW');
      expect(document.querySelectorAll('.plan-hero .pels-meter-track')).toHaveLength(2);
      expect(document.querySelector('.plan-hero .pels-meter-segments__seg--background')?.hasAttribute('data-over-safe-pace'))
        .toBe(true);
    });

    it('omits the managed/background legend for a background-only household', async () => {
      // No controllable device exists, so `sumControlledUsageKw` answers a
      // known 0 forever — a permanent "Managed 0.0 kW" line is noise for a
      // household PELS only observes (spec: notes/overview-hero-spec.md).
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.2,
          softLimitKw: 11,
          controlledKw: 0,
          uncontrolledKw: 5.2,
          usedKWh: 4.2,
          hourBudgetKWh: 11,
          minutesRemaining: 8}),
        devices: [
          { id: 'dev-1', name: 'Battery', priority: 1, controllable: false, currentState: 'on', plannedState: 'keep' },
        ],
      });

      const supportLines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__energy-support'))
        .map((el) => el.textContent?.trim());
      expect(supportLines.some((line) => line?.includes('Managed'))).toBe(false);
    });

    it('keeps billed usage unchanged in the projection during a net-export hour', async () => {
      // Net export contributes zero to import-only billing. The 0.3 kWh already
      // used therefore remains projected, rather than being subtracted away.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(0.3),
          totalKw: -2.0,
          softLimitKw: 11,
          hardCapLimitKw: 14,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 14,
          controlledKw: 0.2,
          uncontrolledKw: 0.1,
          usedKWh: 0.3,
          hourBudgetKWh: 4.5,
          softLimitSource: 'daily',
          minutesRemaining: 46}),
        devices: [
          { id: 'dev-1', name: 'First', priority: 1, currentState: 'on', plannedState: 'keep' },
        ],
      });

      const sublines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__subline'))
        .map((el) => el.textContent?.trim() ?? '');
      const projectedSubline = sublines.find((text) => text.startsWith('projected'));
      expect(projectedSubline).toBe('projected 0.30 kWh');
      // No projected surface may ever print a negative kWh — guard the subline AND
      // the energy-bar projection marker's tooltip/aria ("Projected this hour …"),
      // which read the same clamped value, so the test protects both paths.
      const heroHtml = document.querySelector('.plan-hero')?.outerHTML ?? '';
      expect(heroHtml).not.toContain('projected -');
      expect(heroHtml).not.toContain('Projected this hour -');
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

    it('renders the hero info button with the kW-vs-kWh tooltip', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 1.2,
          softLimitKw: 6,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 30}),
        devices: [],
      });
      const infoButton = document.querySelector('.plan-hero__info-button') as HTMLElement | null;
      expect(infoButton).not.toBeNull();
      expect(infoButton?.getAttribute('aria-label')).toBe('About this card');
      expect(infoButton?.getAttribute('data-tooltip')).toMatch(/kW is speed\. kWh is distance\./);
    });

    it('renders segmented power-bar fills for managed and background draw', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.0,
          softLimitKw: 8,
          hardCapLimitKw: 10,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 10,
          controlledKw: 3.0,
          uncontrolledKw: 2.0,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 30}),
        devices: [],
      });
      const segments = Array.from(document.querySelectorAll('.pels-meter-segments__seg'));
      expect(segments).toHaveLength(2);
      expect(segments[0]?.className).toContain('pels-meter-segments__seg--managed');
      expect(segments[1]?.className).toContain('pels-meter-segments__seg--background');
    });

    it('names the grid import limit when its target binds and import is above it', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 3.9,
          softLimitKw: 3.8,
          softLimitSource: 'grid',
          gridImportCeiling: { kind: 'on', limitKw: 4, source: 'grid_import_limit' },
          gridImportTargetKw: 3.8,
          controlledKw: 0,
          uncontrolledKw: 3.9,
          minutesRemaining: 20,
        }),
        devices: [
          { id: 'dev-1', name: 'Heater', priority: 1, currentState: 'off', plannedState: 'shed' },
        ],
      });
      expect((document.querySelector('.plan-hero .plan-hero__subline:not(.plan-hero__subline--muted)') as HTMLElement | null)
        ?.textContent?.trim()).toBe('Grid import limit 4.0 kW · PELS starts reducing loads near 3.8 kW');
      const decision = (document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim();
      expect(decision?.startsWith('Grid import is high.')).toBe(true);
      expect(decision).toContain('Turn off other appliances to stay under your limit.');
      expect(document.body.textContent).not.toMatch(/no grid power/i);
    });

    it('keeps the default decision when import sits exactly at the grid target', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 3.8,
          softLimitKw: 3.8,
          softLimitSource: 'grid',
          gridImportCeiling: { kind: 'on', limitKw: 4, source: 'grid_import_limit' },
          gridImportTargetKw: 3.8,
          controlledKw: 0,
          uncontrolledKw: 3.8,
          minutesRemaining: 20,
        }),
        devices: [],
      });
      const decision = (document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim();
      expect(decision?.startsWith('Grid import is high.')).toBe(false);
    });

    it.each([
      // 0.8 kWh + 1.2 kW × 38 min ≈ 1.56 kWh; 4.26 kWh + 0.76 kWh = 5.02 kWh, past the 5 kWh budget.
      [true, 0.8, projectedPeriod(1.56), 'On track for the 8.0 kW hourly target.'],
      [false, 0.8, { kind: 'none' } as const, 'No devices are being limited.'],
      [true, 4.26, projectedPeriod(5.02), 'No devices are being limited.'],
    ])('reassures only with complete coverage and room below the budget (%s, %s kWh)', async (
      capacityPeriodCoverageComplete, usedKWh, capacityPeriodProjection, decision,
    ) => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection,
          totalKw: 1.2,
          softLimitKw: 6,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          capacityPeriodCoverageComplete,
          usedKWh,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          { id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'keep' },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe(decision);
    });

    it.each([
      { period: 15, dryRun: false, source: 'configured', expected: 'On track for the 8.0 kW 15-minute target.' },
      { period: 60, dryRun: true, source: 'configured', expected: 'With control on, on track for the 8.0 kW hourly target.' },
      { period: 15, dryRun: false, source: 'month_peak', expected: 'No devices are being limited.' },
    ] as const)('names the target only when the projection can support it ($source, $dryRun)', async ({
      period, dryRun, source, expected,
    }) => {
      await renderPlanSnapshot({
        meta: {
          ...buildPlanMeta({
            capacityPeriodProjection: projectedPeriod(0.3),
            capacityPeriodMinutes: period,
            hardCapLimitKw: 8,
            configuredHardCapLimitKw: source === 'configured' ? 8 : 6,
            hardCapSource: source,
            totalKw: 1.2,
            softLimitKw: 5,
            usedKWh: 0.1,
            hourBudgetKWh: 1.5,
            minutesRemaining: 10,
          }),
          ...(dryRun ? { withControlOn: { usedKWh: 0.1, drawKw: 1.2 } } : {}),
        },
        devices: [{ id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'keep' }],
      }, dryRun);

      expect(document.querySelector('.plan-hero__decision')?.textContent).toBe(expected);
    });

    it.each(['capacity', 'daily_budget', 'deferred_objective_avoid'])(
      'never claims nothing is limited beside a %s hold', async (code) => {
        await renderPlanSnapshot({ meta: buildPlanMeta({ totalKw: 1.2, softLimitKw: 6, hardCapLimitKw: 8 }),
          devices: [{ id: 'held-device', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'shed',
            reason: { code } }],
        });
        expect(document.querySelector('[data-device-id="held-device"]')?.getAttribute('data-state-kind')).toBe('held');
        expect(document.querySelector('.plan-hero__decision')?.textContent).not.toContain('No devices are being limited');
      },
    );

    it('names no quiet hour while no limit is in force', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 1.2,
          softLimitKw: null,
          softLimitSource: null,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          { id: 'dev-1', name: 'Heater', priority: 1, currentState: 'on', plannedState: 'keep' },
        ],
      });
      const decision = document.querySelector('.plan-hero__decision') as HTMLElement | null;
      expect(decision?.textContent?.trim()).toBe('No limit to hold.');
      expect(decision?.hasAttribute('data-positive')).toBe(false);
    });

    it('claims no quiet hour when the plan manages no devices', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 1.2,
          softLimitKw: 6,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [],
      });
      const decision = document.querySelector('.plan-hero__decision') as HTMLElement | null;
      expect(decision?.textContent?.trim()).toBe('PELS is not managing any devices.');
      expect(decision?.hasAttribute('data-positive')).toBe(false);
    });

    it('writes the hard-cap decision sentence when the hour is on pace past the cap', async () => {
      // projected = 0.8 + 12 × 38/60 = 8.4 kWh > 8 kWh cap → trajectory alarm.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(8.4, true),
          totalKw: 12,
          softLimitKw: 6,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          controlledKw: 3.0,
          uncontrolledKw: 9.0,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          // Mid-shed and still drawing — PELS genuinely has load left to ease
          // off, so the action clause is honest.
          {
            id: 'dev-shed',
            name: 'Heater',
            currentState: 'on',
            plannedState: 'shed',
            stateKind: 'held',
            currentDrawKw: 1.2,
          },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
      // The alert chip keys off the same trajectory judgement.
      expect((document.querySelector('.plan-hero .plan-chip--alert') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected over target');
      // The energy bar renders the cap's kWh tick — the threshold that turned
      // the projection red, printed where the judgement lives (the projection
      // overshoot stretches the scale past the cap, so it fits).
      const energySection = document.querySelectorAll('.plan-hero .plan-hero__section')[1]!;
      const energyMarkerLabels = Array.from(energySection.querySelectorAll('.pels-meter-track__marker'))
        .map((m) => m.getAttribute('aria-label'));
      expect(energyMarkerLabels).toContain('Peak demand target this hour 8.0 kWh');
      // Breathing motion must run in the over-hard-cap case too — it's the
      // most-active limiting state and the gate should not freeze it.
      expect(document.querySelector('.pels-meter-segments__seg--managed[data-limiting]')).not.toBeNull();
    });

    it('drops the action clause under simulation while the trajectory chip stays factual', async () => {
      // Same on-pace-past-the-cap hour, but capacity_dry_run is on: the banner
      // says devices stay as-is, so the sentence must not claim PELS is easing
      // anything off. The chip stays "Above hard cap" — the trajectory is a
      // fact regardless of whether PELS acts on it.
      vi.resetModules();
      setupPlanDom();
      await admitMainHomeMembership();
      // The hero reads simulation mode from the shared UI state (set by the
      // capacity settings loader in production), not from the plan snapshot.
      const { state } = await import('../src/ui/state.ts');
      state.devicesLoaded = true;
      state.dryRun = true;
      const { renderPlan } = await import('../src/ui/plan.ts');
      renderPlan(normalizePlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(8.4, true),
          totalKw: 12,
          softLimitKw: 6,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          controlledKw: 3.0,
          uncontrolledKw: 9.0,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          { id: 'dev-shed', name: 'Heater', currentState: 'on', plannedState: 'shed', reason: 'shed due to capacity' },
        ],
      }) as Parameters<typeof renderPlan>[0]);
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour.');
      expect((document.querySelector('.plan-hero .plan-chip--alert') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected over target');
    });

    it('in simulation, follows the hour with control on: no hard-cap alarm the plan would avoid', async () => {
      // Measured: 0.8 + 12 × 38/60 = 8.4 kWh, past the 8 kWh cap. With control
      // on the plan holds 6 kW off: 0.5 + 6 × 38/60 = 4.3 kWh. The hero shows
      // the measured energy and the hour with control on, and judges the cap
      // by the latter, as the plan does.
      vi.resetModules();
      setupPlanDom();
      await admitMainHomeMembership();
      const { state } = await import('../src/ui/state.ts');
      state.devicesLoaded = true;
      state.dryRun = true;
      const { renderPlan } = await import('../src/ui/plan.ts');
      renderPlan(normalizePlanSnapshot({
        meta: {
          ...buildPlanMeta({
            // The planner judges the hour with control on: 4.3 kWh, short of the cap.
            capacityPeriodProjection: projectedPeriod(4.3),
            totalKw: 12,
            softLimitKw: 6,
            hardCapLimitKw: 8,
            controlledKw: 3.0,
            uncontrolledKw: 9.0,
            usedKWh: 0.8,
            hourBudgetKWh: 5,
            minutesRemaining: 38}),
          withControlOn: { usedKWh: 0.5, drawKw: 6 },
        },
        devices: [],
      }) as Parameters<typeof renderPlan>[0]);
      expect(document.querySelector('.plan-hero .plan-chip--alert')).toBeNull();
      const energySection = document.querySelectorAll('.plan-hero .plan-hero__section')[1]!;
      expect(energySection.textContent).toContain('0.8');
      expect(energySection.textContent).toContain('With control on: about 0.50 kWh, projected 4.30 kWh');
      const labels = Array.from(energySection.querySelectorAll('.pels-meter-track__marker'))
        .map((m) => m.getAttribute('aria-label'));
      expect(labels).toContain('Projected this hour with control on 4.3 kWh');
    });

    it('in simulation, names the battery that would hold the limit, under the simulation chip', async () => {
      // Measured 4.5 kW over a 3 kW safe pace; the plan would hold it with the
      // battery, so no device would be limited and nothing alarms.
      vi.resetModules();
      setupPlanDom();
      await admitMainHomeMembership();
      const { state } = await import('../src/ui/state.ts');
      state.devicesLoaded = true;
      state.dryRun = true;
      const { renderPlan } = await import('../src/ui/plan.ts');
      const plan = normalizePlanSnapshot({
        meta: {
          ...buildPlanMeta({
            totalKw: 4.5, softLimitKw: 3, hardCapLimitKw: 5, controlledKw: 2, uncontrolledKw: 2.5,
            usedKWh: 1.2, hourBudgetKWh: 4.8, minutesRemaining: 30}),
          withControlOn: { usedKWh: 1.0, drawKw: 3 },
        },
        devices: [
          { id: 'heater', name: 'Heater', currentState: 'on', plannedState: 'keep' },
          { id: 'battery', name: 'Sessy battery', currentState: 'on', plannedState: 'keep' },
        ],
      }) as { devices: Array<Record<string, unknown>> };
      // The device fixture carries no battery facts; the producer's are set here.
      plan.devices[1]!.homeBattery = {
        activity: 'own_mode', power: { kind: 'absent' }, holdsLimit: false, wouldSupplyKw: 1.5,
      };
      renderPlan(plan as Parameters<typeof renderPlan>[0]);
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Sessy battery would supply 1.5 kW to hold your limit.');
      expect(document.querySelector('.plan-hero')?.textContent).toContain('Simulation mode');
      expect(document.querySelector('.plan-hero')?.textContent).not.toContain('Above reduction threshold');
      expect(document.querySelector('.plan-hero .plan-chip--alert')).toBeNull();
    });

    it('keeps the over-cap alarm when a zero-allocation budget hour hides the energy section', async () => {
      // Codex post-merge review: the projection tone is gated on the energy
      // bar existing (`hourBudgetKWh > 0`), but a zero-weighted daily-budget
      // hour can still be on pace past the cap — the chip must key off the
      // planner's published verdict (the one `pels_status` carries), or the
      // hero goes silent while the headroom widget shows red.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.23, true),
          // projected = 4.9 + 2 × 10/60 ≈ 5.23 kWh > 5 kWh cap.
          totalKw: 2,
          softLimitKw: 0.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 1.5,
          uncontrolledKw: 0.5,
          usedKWh: 4.9,
          hourBudgetKWh: 0,
          minutesRemaining: 10}),
        devices: [],
      });
      // The energy section is structurally absent (no budget to render)…
      expect(document.querySelectorAll('.plan-hero .plan-hero__section')).toHaveLength(1);
      // …but the trajectory alarm still fires, matching the widget's verdict.
      expect((document.querySelector('.plan-hero .plan-chip--alert') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected over target');
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour.');
    });

    it('tells the honest story over the cap when the managed cascade is exhausted and a control-off device breaches', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.23, true),
          // projected = 0.8 + 7 × 38/60 ≈ 5.23 kWh > 5 kWh cap → trajectory alarm.
          totalKw: 7,
          softLimitKw: 4.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 2.4,
          uncontrolledKw: 4.6,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          // Every controllable managed device is already held — no running
          // managed device left for PELS to ease off.
          { id: 'dev-held', name: 'Heater', currentState: 'off', plannedState: 'shed', stateKind: 'held' },
          // The remaining breach is a device with Power-limit control off, which
          // PELS cannot touch (controllable === false → Manual chip).
          {
            id: 'dev-uncontrolled',
            name: 'Sauna',
            currentState: 'on',
            controllable: false,
            currentDrawKw: 2.9,
            reason: 'capacity control off',
          },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe(
          'Managed devices are already eased off. A device with Power-limit control turned off is still drawing power. '
          + 'Turn its Power-limit control back on, or turn off other appliances to stay under your limit.',
        );
    });

    it('drops the action clause when every managed device is settled and the control-off device is parked at 0 W', async () => {
      // A control-off device drawing nothing is not the source of the breach, so
      // the "remaining draw is from it" recourse must not fire on it — and with
      // every managed device already settled off there is nothing left to ease
      // off either, so the action clause drops (Codex review, PR #1844).
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.23, true),
          // projected = 0.8 + 7 × 38/60 ≈ 5.23 kWh > 5 kWh cap → trajectory alarm.
          totalKw: 7,
          softLimitKw: 4.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 2.4,
          uncontrolledKw: 4.6,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          { id: 'dev-held', name: 'Heater', currentState: 'off', plannedState: 'shed', stateKind: 'held' },
          {
            id: 'dev-uncontrolled-off',
            name: 'Sauna',
            currentState: 'off',
            controllable: false,
            currentDrawKw: 0,
            reason: 'capacity control off',
          },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour.');
    });

    it('keeps the default over-cap copy while a managed device is mid-shed but still drawing', async () => {
      // A controllable device selected for shedding (plannedState 'shed' → marked
      // 'held') that is still physically drawing means the cascade is NOT done —
      // PELS is mid-shed. The honest "already eased off" copy must not fire yet.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.23, true),
          // projected = 0.8 + 7 × 38/60 ≈ 5.23 kWh > 5 kWh cap → trajectory alarm.
          totalKw: 7,
          softLimitKw: 4.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 2.4,
          uncontrolledKw: 4.6,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          // Selected for shedding but the element hasn't settled — still drawing.
          {
            id: 'dev-shedding',
            name: 'Heater',
            currentState: 'on',
            plannedState: 'shed',
            stateKind: 'held',
            currentDrawKw: 1.2,
          },
          {
            id: 'dev-uncontrolled',
            name: 'Sauna',
            currentState: 'on',
            controllable: false,
            currentDrawKw: 2.9,
            reason: 'capacity control off',
          },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
    });

    it('keeps the default over-cap copy for a pending shed on an unmetered device', async () => {
      // A controllable device selected for shedding that is still drawing must
      // count as not-yet-settled, so the honest "already eased off" copy must not
      // fire while the shed is in flight.
      //
      // This used to be expressed as "no per-device power, fall back to on-like
      // state". There is no such state any more: the plan read model always
      // carries a resolved draw. This device reports 1.2 kW, and it is still
      // drawing, which is the thing the copy actually turns on.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.23, true),
          // projected = 0.8 + 7 × 38/60 ≈ 5.23 kWh > 5 kWh cap → trajectory alarm.
          totalKw: 7,
          softLimitKw: 4.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 2.4,
          uncontrolledKw: 4.6,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 38}),
        devices: [
          {
            id: 'dev-shedding',
            name: 'Heater',
            currentState: 'on',
            plannedState: 'shed',
            stateKind: 'held',
            currentDrawKw: 1.2,
          },
          {
            id: 'dev-uncontrolled',
            name: 'Sauna',
            currentState: 'on',
            controllable: false,
            currentDrawKw: 2.9,
            reason: 'capacity control off',
          },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Projected to exceed the peak demand target this hour. Easing devices off.');
    });

    it('writes the actively-limiting decision sentence when one device is held below safe pace', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 4.0,
          softLimitKw: 5,
          hardCapLimitKw: 7,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 7,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 30}),
        devices: [
          { id: 'dev-shed', name: 'Heater', currentState: 'off', plannedState: 'shed', stateKind: 'held' },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Holding back 1 device so the house stays under 5.0 kW.');
    });

    it('uses the same declarative voice when limiting above the reduction threshold', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 7.0,
          softLimitKw: 5,
          hardCapLimitKw: 10,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 10,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 30}),
        devices: [
          { id: 'dev-shed', name: 'Heater', currentState: 'off', plannedState: 'shed', stateKind: 'held' },
        ],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Holding back 1 device so the house stays under 5.0 kW.');
    });

    it('reflects projected-over-budget in the decision sentence so it does not contradict the Above budget chip', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          capacityPeriodProjection: projectedPeriod(5.05),
          // currentKw 4.5 × 30/60 = 2.25 → projected 5.05 kWh, above 4.5 budget
          totalKw: 4.5,
          softLimitKw: 6,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          usedKWh: 2.8,
          hourBudgetKWh: 4.5,
          minutesRemaining: 30}),
        devices: [],
      });
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('On pace to overshoot this hour’s energy budget.');
    });

    it('surfaces the "X kW above the reduction threshold" subline when current power is above the reduction threshold', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 6.5,
          softLimitKw: 5,
          hardCapLimitKw: 8,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 8,
          usedKWh: 0.8,
          hourBudgetKWh: 5,
          minutesRemaining: 30}),
        devices: [],
      });
      const subline = document.querySelector('.plan-hero .plan-hero__subline') as HTMLElement | null;
      expect(subline?.textContent?.trim())
        .toBe('1.5 kW above the reduction threshold (5.0 kW \u00b7 set by this hour\'s pace)');
    });

    it('stays calm when instantaneous power is above the cap but the hour is on track', async () => {
      // Regression (owner report 2026-07-05): the hard cap is an hourly-average
      // tariff-step ceiling, so instantaneous kW above it is NOT a breach. Late
      // in an under-used hour the safe pace legitimately sits ABOVE the cap and
      // the planner deliberately tolerates this state — the hero must not show
      // an error chip, an over-cap subline, or an "easing off" claim.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          // Draw 5.2 kW > cap 5.0 kW, but under safe pace 5.5 kW, and
          // projected = 1.9 + 5.2 × 28/60 ≈ 4.33 kWh < 4.5 kWh budget.
          totalKw: 5.2,
          softLimitKw: 5.5,
          hardCapLimitKw: 5,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 5,
          controlledKw: 4.6,
          uncontrolledKw: 0.6,
          usedKWh: 1.9,
          hourBudgetKWh: 4.5,
          minutesRemaining: 28}),
        devices: [
          { id: 'dev-held', name: 'Termostat', currentState: 'off', plannedState: 'shed', stateKind: 'held' },
        ],
      });
      // No alarm chip of any tone — this is normal operation.
      expect(document.querySelectorAll('.plan-hero .plan-chip')).toHaveLength(0);
      // The subline keeps the safe-pace value visible instead of an over-cap claim.
      const subline = document.querySelector('.plan-hero .plan-hero__subline') as HTMLElement | null;
      expect(subline?.textContent?.trim()).toBe('PELS starts reducing loads near 5.5 kW \u00b7 set by this hour\'s pace');
      // The power bar compares only current draw with safe pace. The hard cap
      // is an average over the hour and appears on the energy bar in kWh.
      const powerMarkers = Array.from(document.querySelectorAll('.plan-hero .plan-hero__section')[0]!
        .querySelectorAll('.pels-meter-track__marker')) as HTMLElement[];
      expect(powerMarkers.map((m) => m.getAttribute('aria-label'))).toEqual([
        'Reduction threshold 5.5 kW',
      ]);
      const energyMarkers = Array.from(document.querySelectorAll('.plan-hero .plan-hero__section')[1]!
        .querySelectorAll('.pels-meter-track__marker')) as HTMLElement[];
      expect(energyMarkers.map((m) => m.getAttribute('aria-label'))).toContain('Peak demand target this hour 5.0 kWh');
      // The decision sentence describes what PELS is actually doing.
      expect((document.querySelector('.plan-hero__decision') as HTMLElement | null)?.textContent?.trim())
        .toBe('Holding back 1 device so the house stays under 5.5 kW.');
    });

    it('keeps the power marker on safe pace and labels the hourly cap in kWh', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 5.2,
          softLimitKw: 11,
          hardCapLimitKw: 14,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 14,
          controlledKw: 3.1,
          uncontrolledKw: 2.1,
          usedKWh: 4.2,
          hourBudgetKWh: 11,
          minutesRemaining: 30}),
        devices: [],
      });

      const sections = Array.from(document.querySelectorAll('.plan-hero .plan-hero__section')) as HTMLElement[];
      expect(sections).toHaveLength(2);

      // The power bar carries only the instantaneous safe-pace threshold.
      const powerMarkers = Array.from(sections[0]!.querySelectorAll('.pels-meter-track__marker')) as HTMLElement[];
      expect(powerMarkers).toHaveLength(1);
      expect(powerMarkers.map((m) => m.getAttribute('aria-label'))).toEqual([
        'Reduction threshold 11.0 kW',
      ]);
      expect(powerMarkers.every((m) => m.getAttribute('role') === 'img')).toBe(true);

      // Energy bar has three markers: budget + projected end + the hard cap in
      // kWh. The cap sits ABOVE the budget (budget = cap − safety margin), so it
      // only stays on-scale because `computeEnergyBarScaleKWh` includes it —
      // without that it was dropped in exactly this healthy case and the cap was
      // never shown in the unit it governs (prod 2026-07-25).
      const energyMarkers = Array.from(sections[1]!.querySelectorAll('.pels-meter-track__marker')) as HTMLElement[];
      expect(energyMarkers).toHaveLength(3);
      expect(energyMarkers.map((m) => m.getAttribute('aria-label'))).toEqual([
        'Budget this hour 11.0 kWh',
        expect.stringMatching(/^Projected this hour [\d.]+ kWh$/),
        'Peak demand target this hour 14.0 kWh',
      ]);

      // Both bars retain visible legends; the hard cap is only on the energy
      // bar, where its period-equivalent kWh value is meaningful.
      const legends = Array.from(document.querySelectorAll('.plan-hero__legend')) as HTMLElement[];
      expect(legends).toHaveLength(2);
      const legendLabels = legends.map((l) => Array.from(l.querySelectorAll('.plan-hero__legend-label'))
        .map((el) => el.textContent?.trim()));
      expect(legendLabels[0]).toEqual(['Reduction threshold 11.0 kW']);
      // The cap is labelled in its period-equivalent kWh unit.
      expect(legendLabels[1]).toEqual(['Budget this hour', 'Projected this hour', 'Peak demand target this hour 14.0 kWh']);
    });

    it('renders a visible legend for the safe-pace power marker', async () => {
      // The power bar has one marker, whose meaning must remain visible on
      // touch where the tooltip cannot be discovered by hovering.
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 1.5,
          softLimitKw: 2.3,
          controlledKw: 1.0,
          uncontrolledKw: 0.5,
          usedKWh: 0.3,
          hourBudgetKWh: 4.5,
          minutesRemaining: 40}),
        devices: [],
      });

      const sections = Array.from(document.querySelectorAll('.plan-hero .plan-hero__section')) as HTMLElement[];
      const powerMarkers = Array.from(sections[0]!.querySelectorAll('.pels-meter-track__marker')) as HTMLElement[];
      expect(powerMarkers, 'power bar carries the safe-pace marker').toHaveLength(1);
      const powerLegend = sections[0]!.querySelector('.plan-hero__legend');
      expect(powerLegend, 'the power bar renders a legend').not.toBeNull();
      const labels = Array.from(powerLegend!.querySelectorAll('.plan-hero__legend-label')).map((el) => el.textContent?.trim());
      expect(labels).toEqual(['Reduction threshold 2.3 kW']);
    });

    it('explains a daily safe pace that includes power allowed beyond the daily budget', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 12.5,
          softLimitKw: 12,
          softLimitSource: 'daily',
          budgetPaceKw: 5,
          projectedExemptKw: 7,
          controlledKw: 7,
          uncontrolledKw: 5.5}),
        devices: [],
      });

      const line = document.querySelector('.plan-hero__safe-pace-composition') as HTMLElement | null;
      expect(line?.textContent?.trim()).toBe(
        'The reduction threshold includes 7.0 kW for devices allowed beyond today\'s budget; '
        + 'usage counted toward today\'s budget is paced at 5.0 kW.',
      );
      const marker = document.querySelector(
        '.plan-hero .pels-meter-track__marker--target',
      ) as HTMLElement | null;
      expect(marker?.dataset.tooltip).toContain(
        'today\'s budget paces counted usage at 5.0 kW, plus 7.0 kW reserved for devices allowed beyond it',
      );
      expect(document.querySelector('.plan-chip--warn')?.textContent).toBe('Above reduction threshold');
    });

    it.each([
      ['capacity source', { softLimitSource: 'capacity', budgetPaceKw: 5, projectedExemptKw: 7 }],
      ['zero allowance', { softLimitSource: 'daily', budgetPaceKw: 5, projectedExemptKw: 0 }],
      // Was "legacy payload", meaning a build that predated the composition
      // fields. There is no such payload — the settings UI ships inside the app
      // package with the runtime that feeds it. What it actually covers is the
      // real state underneath: a daily-bound hour with no allowance resolved.
      ['no allowance resolved', { softLimitSource: 'daily', budgetPaceKw: null, projectedExemptKw: null }],
    ] as const)('hides the daily safe-pace composition for %s', async (_case, fields) => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 4,
          softLimitKw: 5,
          ...fields}),
        devices: [],
      });

      expect(document.querySelector('.plan-hero__safe-pace-composition')).toBeNull();
    });

    it('uses only the explicit backend hour budget for the energy hero', async () => {
      await renderPlanSnapshot({
        meta: buildPlanMeta({
          totalKw: 0.6,
          softLimitKw: 4.5,
          usedKWh: 0.02,
          hourBudgetKWh: 4.5,
          minutesRemaining: 58}),
        devices: [],
      });

      const headlines = Array.from(document.querySelectorAll('.plan-hero .plan-hero__headline'))
        .map((el) => el.textContent?.trim());
      expect(headlines.some((h) => h?.includes('0.0 of 4.5 kWh used'))).toBe(true);
      expect(headlines.some((h) => h?.includes('0.0 of 5.0 kWh used'))).toBe(false);
      expect(headlines.some((h) => h?.includes('0.0 of 9.5 kWh used'))).toBe(false);
      expect(headlines.some((h) => h?.includes('0.0 of 12.0 kWh used'))).toBe(false);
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
      // Safe pace subline shown when devices are held
      const subline = document.querySelector('.plan-hero .plan-hero__subline') as HTMLElement | null;
      expect(subline?.textContent?.trim()).toBe('PELS starts reducing loads near 5.0 kW \u00b7 set by this hour\'s pace');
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
      expect(document.querySelector('.plan-hero__metric-value')?.textContent).toBe('2.0');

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
