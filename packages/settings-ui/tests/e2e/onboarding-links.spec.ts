import { expect, test, type Page } from './fixtures/test';

// Fresh-install recovery paths: both zero-state surfaces must link the user to
// the page that fixes them instead of dead-ending on a description.
test.describe('Onboarding links', () => {
  test('no-readings banner names both remedies and opens Limits & safety', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        // No sample ever received; an unset source runs as Flow (the boot-time
        // migration writes one on every real install, so this is at most the
        // first-boot window).
        settings: { pels_status: null, power_tracker_state: null },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // On the Overview the setup path's Power meter step says the banner's own
    // sentence, so the banner stands down there rather than say it twice.
    const banner = page.locator('#stale-data-banner');
    const powerStep = page.locator('#overview-setup-path [data-setup-step="power"]');
    await expect(powerStep).toContainText('No power readings yet');
    await expect(powerStep).toContainText('set up a Flow with the Report power usage action');
    await expect(banner).toBeHidden();

    // A meter is optional, so a home that never chose one is not warned elsewhere.
    await page.getByRole('tab', { name: 'Budget' }).click();
    await expect(page.locator('#budget-panel')).toBeVisible();
    await expect(banner).toBeHidden();
  });

  test('a home that chose a Flow is told on every page while no reading has arrived', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { pels_status: null, power_tracker_state: null, power_source: 'flow' },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: 'Budget' }).click();
    const banner = page.locator('#stale-data-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('No power readings yet');
    await expect(banner).toContainText('set up a Flow with the Report power usage action');
    await expect(banner.locator('#stale-data-action')).toHaveText('Check power source');

    await banner.locator('#stale-data-action').click();
    await expect(page.locator('#limits-panel')).toBeVisible();
    // The link promises the power-source choice, so the field itself must land
    // in view — not the top of Limits & safety (hard cap / safety margin).
    await expect(page.locator('#settings-power-source')).toBeInViewport();
  });

  test('an unrelated limits save keeps the fresh-install state intact', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { pels_status: null, power_tracker_state: null },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // The Overview says it on the setup path. Limits & safety, reached below,
    // does not warn: the home has not chosen where its readings come from.
    const banner = page.locator('#stale-data-banner');
    await expect(page.locator('#overview-setup-path [data-setup-step="power"]'))
      .toContainText('No power readings yet');

    // Change only the hard cap — the first field on the page the banner links to.
    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.locator('.settings-nav-card[data-settings-target="limits"]').click();
    await page.locator('#settings-capacity-limit').evaluate((el) => {
      const field = el as HTMLElement & { value: string };
      field.value = '12';
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('#toast')).toContainText('Limits & safety saved');

    // The save must not materialize power_source (the UI half of the rule the
    // boot migration deliberately superseded for itself alone).
    const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      (window as unknown as {
        Homey: { get: (key: string, cb: (error: Error | null, value?: unknown) => void) => void };
      }).Homey.get('power_source', (error, value) => {
        if (error) reject(error);
        else resolve(value ?? null);
      });
    }));
    expect(stored).toBeNull();
    await expect(banner).toBeHidden();
  });

  test('a fresh install leads with the setup path, not a loading state', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: {
          // The boot defaults of a home nobody has configured: no reading ever
          // received, no hard cap saved (the app runs on its built-in 10 kW
          // and never writes it back), nothing managed, no plan committed —
          // none is built for a meter that never reported.
          pels_status: null,
          power_tracker_state: null,
          managed_devices: {},
          controllable_devices: {},
          plan_snapshot: null,
          // Nor a daily budget: with nothing using prices, the path asks
          // nothing about them.
          daily_budget_enabled: false,
        },
        unsetSettings: ['capacity_limit_kw', 'capacity_margin_kw'],
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const card = page.locator('#overview-setup-path');
    await expect(card).toBeVisible();
    await expect(card).toContainText('0 of 4 done');
    await expect(card.locator('[data-setup-step="power"]')).toHaveAttribute('data-setup-status', 'next');
    await expect(card.locator('[data-setup-step="devices"]')).toHaveAttribute('data-setup-status', 'later');
    // Later stages keep their place while the owner chooses devices.
    await expect(card.locator('[data-setup-step="hardCap"]')).toHaveAttribute('data-setup-status', 'later');
    await expect(card.locator('[data-setup-step="prices"]')).toHaveAttribute('data-setup-status', 'later');
    await expect(card.locator('[data-setup-step="hardCap"]')).toContainText('Depends on the devices you choose');

    // A home with no plan has nothing on its way: the hero skeleton would be a
    // loading state that never resolves.
    await expect(page.locator('#overview-panel .pels-skeleton').filter({ visible: true })).toHaveCount(0);
    // The card carries simulation posture while setup is still open.
    await expect(card).toContainText('Simulation mode is on');
    await expect(page.locator('#dry-run-banner')).toBeHidden();
    // Both global banners stand down where the card speaks for them, so the
    // whole path fits the first viewport instead of starting below two alerts.
    await expect(page.locator('#stale-data-banner')).toBeHidden();
    await expect(card.locator('[data-setup-step="power"]')).toContainText('Pick a whole-home meter under Limits & safety');
    // The Devices step covers the zero-managed state; the two never stack.
    await expect(page.locator('#plan-empty')).toHaveCount(0);

    // The Settings hub carries the same progress, and the Setup page the same path.
    await page.getByRole('tab', { name: 'Settings' }).click();
    await expect(page.locator('#settings-nav-chip-recommendations')).toHaveText('0 of 4');
    await page.locator('.settings-nav-card[data-settings-target="recommendations"]').click();
    await expect(page.locator('#setup-setup-path')).toBeVisible();
    await expect(page.locator('#setup-recommendations-root')).not.toContainText('No setup suggestions');

    // On the first setup step, the owner can skip the optional question.
    await page.locator('#setup-setup-path [data-setup-step="power"]').click();
    await page.getByRole('button', { name: 'Continue with general setup', exact: true }).click();
    await expect(page.locator('#limits-panel')).toBeVisible();
    await expect(page.locator('#settings-power-source')).toBeInViewport();
  });

  test('the Limits stage offers the peak demand target choice on the first screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    // Readings arriving, devices managed and limitable (the default fixture),
    // but no hard cap ever saved: the built-in 10 kW is now being enforced on
    // those devices, so this is the moment the owner needs to see it.
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        unsetSettings: ['capacity_limit_kw', 'capacity_margin_kw'],
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const card = page.locator('#overview-setup-path');
    // Meter, devices and prices are ready; only the hard cap remains. The
    // fixture's devices respond to prices, which are set up.
    await expect(card).toContainText('3 of 4 done');
    await expect(card.locator('[data-setup-step="prices"]')).toHaveAttribute('data-setup-status', 'done');
    const hardCap = card.locator('[data-setup-step="hardCap"]');
    await expect(hardCap).toHaveAttribute('data-setup-status', 'next');
    await expect(hardCap).toContainText('Peak demand target · 10 kW hourly average until you set yours');

    await hardCap.click();
    const progress = page.getByRole('region', { name: 'Setup progress' });
    const keep = progress.getByRole('button', { name: 'Keep 10 kW' });
    const change = progress.getByRole('button', { name: 'Change peak demand target' });
    const advance = progress.getByRole('button', { name: /^(Continue|Review setup)$/ });
    await expect(progress).toContainText('hourly average grid import');
    await expect(advance).toBeDisabled();
    await expect(keep).toBeInViewport({ ratio: 1 });
    await expect(change).toBeInViewport({ ratio: 1 });

    await change.click();
    const hardCapField = page.getByRole('textbox', { name: 'Target', exact: true });
    await expect(hardCapField).toBeFocused();
    await hardCapField.fill('10,0');
    await expect(keep).toBeEnabled();
    await hardCapField.fill('10');
    await keep.click();
    await expect(advance).toBeEnabled();
  });

  test('automatic priorities complete setup without asking the owner to confirm an order', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { capacity_priorities: {} },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#plan-cards .plan-card').first()).toBeVisible();
    await expect(page.locator('#overview-setup-path')).toHaveCount(0);

    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.locator('.settings-nav-card[data-settings-target="modes"]').click();
    await expect(page.locator('#priority-list li').first()).toBeVisible();
    await expect(page.locator('#modes-panel')).toContainText('PELS orders devices automatically');
    await expect(page.locator('#priority-unplaced')).toHaveCount(0);
    const ranks = await page.locator('#priority-list .priority-badge').allTextContents();
    expect(ranks.length).toBeGreaterThan(1);
    expect(ranks).toEqual(ranks.map((_rank, index) => `#${index + 1}`));

    // Merely viewing the automatic order requires neither a confirmation nor a save.
    const stored = await page.evaluate(() => new Promise<unknown>((resolve) => {
      (window as unknown as {
        Homey: { get: (key: string, cb: (error: Error | null, value?: unknown) => void) => void };
      }).Homey.get('capacity_priorities', (_error, value) => resolve(value));
    }));
    expect(stored).toEqual({});
  });

  test('a configured home that is still simulating gets the banner, not the setup path', async ({ page }) => {
    // The default fixture: readings arriving, a saved hard cap, managed devices,
    // simulation on. Setup is finished; watching before going live is not a step.
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#plan-cards .plan-card').first()).toBeVisible();
    await expect(page.locator('#overview-setup-path')).toHaveCount(0);
    await expect(page.locator('#dry-run-banner')).toBeVisible();
  });

  test('turning Managed on turns Limit on with it, even over a stored off', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: {
          managed_devices: {},
          // The heat pump has no entry. The water heater carries a stored `false`,
          // which is what the runtime leaves behind when a device loses its
          // power reading: it is not reliably an owner's opt-out.
          controllable_devices: { dev_waterheater: false },
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.locator('.settings-nav-card[data-settings-target="devices"]').click();

    const readControllable = () => page.evaluate(() => new Promise<Record<string, boolean>>((resolve) => {
      (window as unknown as {
        Homey: { get: (key: string, cb: (error: Error | null, value?: unknown) => void) => void };
      }).Homey.get('controllable_devices', (_error, value) => resolve((value ?? {}) as Record<string, boolean>));
    }));
    const managedToggle = (deviceId: string) => page.locator(
      `.pels-device-card__row[data-device-id="${deviceId}"] md-icon-button[data-aria-label="Managed by PELS"]`,
    );

    await managedToggle('dev_heatpump').click();
    await expect.poll(async () => (await readControllable()).dev_heatpump).toBe(true);

    await managedToggle('dev_waterheater').click();
    await expect.poll(async () => (await readControllable()).dev_waterheater).toBe(true);

    // The Limit toggle in the same row is the opt-out, and it sticks.
    await page.locator(
      '.pels-device-card__row[data-device-id="dev_heatpump"] md-icon-button[data-aria-label^="Power-limit control"]',
    ).click();
    await expect.poll(async () => (await readControllable()).dev_heatpump).toBe(false);
  });

  test('once setup is done, PELS suggests what applies to this home and is not in use', async ({ page }) => {
    // Setup complete (the default fixture), a home that exports solar, managed
    // thermostats and a charger, and none of the three features in use.
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: {
          price_optimization_settings: {},
          // Priced export, so the export price question stays out of this one.
          export_price_enabled: true, export_fixed: 0.1,
          // Already sending daily reports, so that suggestion stays out too.
          daily_diagnostics_report: true,
        },
        unsetSettings: ['deferred_objective.dev_connected300'],
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // The Overview announces them at the moment the setup card is gone.
    const banner = page.locator('#setup-recommendations-banner-root');
    await expect(page.locator('#overview-setup-path')).toHaveCount(0);
    // Not "3 recommendations": nothing about this home's setup needs changing.
    await expect(banner).toContainText('PELS can do more for this home');
    await banner.getByText('See what').click();

    // One card for all three: the setup page is the one place they are offered.
    const list = page.locator('#setup-recommendations-root');
    const card = list.locator('.setup-recommendation-card', { hasText: 'Choose what PELS does' });
    await expect(card).toContainText(
      'PELS can heat in cheap hours, use more of your own solar or have something ready by a set time.',
    );
    // Optional, never "Recommended": nothing is wrong with a home that skips it.
    await expect(list.locator('.plan-chip', { hasText: 'Optional' })).toHaveCount(1);
    await expect(list.locator('.plan-chip', { hasText: 'Recommended' })).toHaveCount(0);

    // The action opens the page that sets them up.
    await card.getByText('Choose', { exact: true }).click();
    await expect(page).toHaveURL(/setup=goals/);
    await expect(page.locator('#devices-panel .setup-journey')).toContainText('Choose what PELS does');
  });

  test('a dismissed suggestion stays away: the owner has seen the offer', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { price_optimization_settings: {}, export_price_enabled: true, export_fixed: 0.1 },
        unsetSettings: ['deferred_objective.dev_connected300'],
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.locator('#setup-recommendations-banner-root').getByText('See what').click();
    const card = page.locator('#setup-recommendations-root .setup-recommendation-card', { hasText: 'Choose what PELS does' });
    await card.getByText('Dismiss').click();
    await expect(page.locator('#settings-nav-chip-recommendations')).toBeHidden();
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { Homey: { __stub: { getSetting: (key: string) => unknown } } }
    ).Homey.__stub.getSetting('setup_recommendation_dismissals'))).toEqual({ 'after-setup:goals': 1 });
  });

  const seedSolarPresence = async (page: Page, solarDevice: boolean, poolReachable = false) => {
    await page.addInitScript(({ seededSolarDevice, seededPool }) => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: {
          price_optimization_settings: {},
          ui_devices_has_managed_solar: seededSolarDevice,
          ui_devices_has_exhibited_export: false,
          ui_devices_surplus_pool_reachable: seededPool,
          export_price_enabled: true, export_fixed: 0.1,
          daily_diagnostics_report: true,
        },
        unsetSettings: ['deferred_objective.dev_connected300'],
      };
    }, { seededSolarDevice: solarDevice, seededPool: poolReachable });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.locator('#setup-recommendations-banner-root').getByText('See what').click();
  };

  const goalsCard = (page: Page) => page.locator(
    '#setup-recommendations-root .setup-recommendation-card', { hasText: 'Choose what PELS does' },
  );

  test('solar is not offered until surplus can reach a device, with or without a solar device', async ({ page }) => {
    await seedSolarPresence(page, true);
    await expect(page.locator('#setup-recommendations-root .setup-recommendation-card')).toHaveCount(1);
    await expect(goalsCard(page)).not.toContainText('solar');
  });

  test('a home without solar is not offered solar', async ({ page }) => {
    await seedSolarPresence(page, false);
    await expect(goalsCard(page)).not.toContainText('solar');
  });

  test('a meter-only solar home keeps solar on offer once its export total restarts', async ({ page }) => {
    // Resetting usage history clears the 1 kWh export total, not the export latch
    // behind a reachable surplus pool, so the solar controls are still on offer.
    await seedSolarPresence(page, false, true);
    await expect(goalsCard(page)).toContainText('use more of your own solar');
  });

  test('nothing is suggested while setup is still open, or to a home already using it all', async ({ page }) => {
    // The default fixture follows prices, uses its solar and has a Smart task;
    // with an export price it leaves nothing to ask.
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { export_price_enabled: true, export_fixed: 0.1 },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#plan-cards .plan-card').first()).toBeVisible();
    await expect(page.locator('#setup-recommendations-banner-root .banner')).toHaveCount(0);
  });

  test('a Belgian hub on the hourly average is asked to check its capacity period', async ({ page }) => {
    // Geography only: the runtime resolves the country from the hub's location.
    // The default fixture holds an hourly cap and limits devices.
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { ui_hub_market_country: 'BE', export_price_enabled: true, export_fixed: 0.1 },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // A real recommendation, so the banner counts it rather than offering extras.
    const banner = page.locator('#setup-recommendations-banner-root');
    await expect(banner).toContainText('1 recommendation');
    await banner.getByText('Review').click();

    const card = page.locator('.setup-recommendation-card', { hasText: 'Check your averaging period' });
    await expect(card).toContainText('In Flanders?');
    // Wallonia and Brussels have no such tariff, and a country code cannot tell.
    await expect(card.locator('.plan-chip')).toHaveText('Recommended');

    await card.getByText('Use 15-minute average').click();
    await expect(card).toHaveCount(0);
  });

  test('a Belgian hub already on the 15-minute average is asked nothing', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { ui_hub_market_country: 'BE', capacity_period_minutes: 15, export_price_enabled: true, export_fixed: 0.1 },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#plan-cards .plan-card').first()).toBeVisible();
    await expect(page.locator('#setup-recommendations-banner-root .banner')).toHaveCount(0);
  });

  test('a Dutch hub is offered its own solar first; a Norwegian hub keeps the neutral order', async ({ page }) => {
    const bodyFor = async (country: string) => {
      await page.addInitScript((seeded) => {
        (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
          settings: {
            ui_hub_market_country: seeded,
            price_optimization_settings: {},
            export_price_enabled: true, export_fixed: 0.1,
          },
          unsetSettings: ['deferred_objective.dev_connected300'],
        };
      }, country);
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await page.locator('#setup-recommendations-banner-root').getByText('See what').click();
      return (await goalsCard(page).locator('.pels-card-supporting').first().textContent())?.trim();
    };

    expect(await bodyFor('NL')).toBe(
      'PELS can use more of your own solar, heat in cheap hours or have something ready by a set time. '
        + 'Choose for each device.',
    );
    expect(await bodyFor('NO')).toBe(
      'PELS can heat in cheap hours, use more of your own solar or have something ready by a set time. '
        + 'Choose for each device.',
    );
  });

  test('a solar home without an export price is asked what it is paid', async ({ page }) => {
    // The default fixture uses its solar and has no export price.
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { ui_hub_market_country: 'NL' },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // A real recommendation: only the owner knows what they are paid.
    const banner = page.locator('#setup-recommendations-banner-root');
    await expect(banner).toContainText('1 recommendation');
    await banner.getByText('Review').click();
    const card = page.locator('.setup-recommendation-card', { hasText: 'Set your export price' });
    // No deadline and no warning: the card offers what PELS does with the price.
    await expect(card).toContainText('Paid for power you send to the grid? Tell PELS what export pays, '
      + 'so its solar and battery plans can use it.');
    await expect(card).not.toContainText('2027');
    await expect(card.locator('.plan-chip')).toHaveText('Recommended');

    await card.getByText('Set export price').click();
    await expect(page.locator('#electricity-prices-export-section')).toBeVisible();
  });

  test('dismissing the export price question says the owner is not paid for export', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.locator('#setup-recommendations-banner-root').getByText('Review').click();
    const card = page.locator('.setup-recommendation-card', { hasText: 'Set your export price' });
    await card.getByText('Dismiss').click();
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { Homey: { __stub: { getSetting: (key: string) => unknown } } }
    ).Homey.__stub.getSetting('setup_recommendation_dismissals'))).toEqual({ 'prices:export-price': 1 });
  });

  test('overview keeps managed devices when an empty plan arrives', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#plan-cards .plan-card').first()).toBeVisible();
    const deviceNames = await page.locator('#plan-cards .plan-card__title').allTextContents();

    // The plan has no decisions, but the independently loaded roster is still managed.
    await page.evaluate(() => {
      const homey = (window as unknown as {
        Homey: { __stub: { emitHomeyEvent: (event: string, payload: unknown) => void } };
      }).Homey;
      homey.__stub.emitHomeyEvent('plan_updated', {
        // A complete meta: the plan-snapshot seam validates it and drops the
        // whole push if anything required is missing, so a three-field meta
        // would never reach the empty state this test is about.
        meta: {
          gridImportCeiling: { kind: 'off' },
          gridImportTargetKw: null,
          totalKw: 0,
          lastPowerUpdateMs: Date.now() - 5 * 1000,
          softLimitKw: 5,
          capacitySoftLimitKw: 5,
          budgetPaceKw: null,
          projectedExemptKw: null,
          softLimitSource: 'capacity',
          capacityPeriodMinutes: 60,
          capacityPeriodCoverageComplete: true,
          powerIsMeasured: true,
          hardCapLimitKw: 10,
          hardCapSource: 'configured',
          configuredHardCapLimitKw: 10,
          usedKWh: 0,
          hourBudgetKWh: 5,
          minutesRemaining: 30,
          capacityPeriodProjection: { kind: 'projected', projectedKWh: 0, overHardCap: false },
          controlledKw: 0,
          uncontrolledKw: 0,
        },
        devices: [],
      });
    });

    await expect(page.locator('#plan-cards .plan-card--undecided')).toHaveCount(deviceNames.length);
    await expect(page.locator('#plan-cards .plan-card__title')).toHaveText(deviceNames);
    await expect(page.locator('#plan-empty')).toHaveCount(0);
  });

  test('overview empty device roster links to the Devices settings page', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { managed_devices: {}, controllable_devices: {} },
        // Override the actual adapters: the baseline stub adds its EV device
        // even when target_devices_snapshot is seeded empty.
        apiHandlers: {
          'GET /ui_devices': () => ({ devices: [] }),
          'GET /ui_homes': () => ({
            homes: [], membershipByDeviceId: {}, configDegraded: false, operatingMode: { mode: 'metered', generation: 0 },
          }),
        },
      };
    });
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // The open Devices setup step owns the empty-roster action, suppressing
    // the duplicate standalone empty message on a fresh/unmanaged home.
    const devicesStep = page.locator('#overview-setup-path [data-setup-step="devices"]');
    await expect(devicesStep).toBeVisible();
    await expect(page.locator('#plan-cards .plan-card')).toHaveCount(0);
    await devicesStep.click();
    await page.getByRole('button', { name: 'Continue with general setup', exact: true }).click();
    await expect(page.locator('#devices-panel')).toBeVisible();
  });

  test('Review waits for the Smart Task roster and still requires Prices after retry', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
        settings: { price_optimization_settings: {}, daily_budget_enabled: false, capacity_dry_run: true },
        unsetSettings: ['nettleie_orgnr'],
        apiHandlers: {
          'GET /ui_bootstrap': () => { throw new Error('Bootstrap unavailable'); },
        },
      };
    });
    await page.goto('/?page=settings/setup-review&setup=review');
    const review = page.locator('#setup-review-root');
    const retry = review.getByRole('button', { name: 'Try again' });
    const start = review.getByRole('button', { name: 'Start managing' });
    await expect(retry).toBeVisible();
    await expect(start).toHaveCount(0);
    await expect(review).not.toContainText('Not needed for your devices');

    await page.evaluate(() => {
      const { Homey } = window as unknown as { Homey: { __stub: { clearApiHandler: (id: string) => void } } };
      Homey.__stub.clearApiHandler('GET /ui_bootstrap');
    });
    await retry.click();
    await expect(review).toContainText('Norway, without your grid tariff.');
    await expect(review.getByRole('button', { name: 'Continue setup' })).toBeVisible();
    await expect(start).toHaveCount(0);
  });

  for (const [route, surface, recovered] of [
    ['settings/recommendations', '#setup-recommendations-root', 'Set your export price'],
    ['settings/devices&setup=devices', '#device-card-list', 'Living Room Heat Pump'],
    ['settings/setup-review&setup=review', '#setup-review-root', 'Living Room Heat Pump'],
  ] as const) {
    test(`an unavailable device list can be retried from ${route}`, async ({ page }) => {
      await page.addInitScript(() => {
        (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
          apiHandlers: { 'GET /ui_devices': () => { throw new Error('Inventory unavailable'); } },
        };
      });
      await page.goto(`/?page=${route}`);
      const setup = page.locator(surface);
      const retry = setup.getByRole('button', { name: 'Try again' });
      await expect(retry).toBeVisible();
      await expect(setup).not.toContainText('Checking your configuration…');
      await page.evaluate(() => {
        const { Homey } = window as unknown as { Homey: { __stub: { clearApiHandler: (id: string) => void } } };
        Homey.__stub.clearApiHandler('GET /ui_devices');
      });
      await retry.click();
      await expect(setup).toContainText(recovered);
      await expect(retry).toHaveCount(0);
    });
  }
});
