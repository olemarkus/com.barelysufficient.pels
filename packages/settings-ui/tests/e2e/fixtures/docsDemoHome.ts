import { loadSpaceGrotesk, type Page } from './test';

/**
 * The demo home the docs show on the landing page and in the battery guides: a
 * home PELS controls (not Simulation mode), with solar and one home battery
 * that supplies power to hold the limit.
 */

// A clear autumn afternoon in Oslo, so solar, prices and dates read the same on every capture.
const CAPTURE_TIME = new Date('2026-10-06T14:28:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

type DemoBattery = {
  id: string;
  name: string;
  supplyKw: number;
  percent: number;
  reason: string;
  holdsLimit: boolean;
};

export const LIMIT_BATTERY: DemoBattery = {
  id: 'dev_battery',
  name: 'Sessy battery',
  supplyKw: 2.4,
  percent: 62,
  reason: 'Holding your limit so your devices keep running',
  holdsLimit: true,
};

export const PRICE_BATTERY: DemoBattery = {
  id: 'dev_battery',
  name: 'Marstek Venus E',
  supplyKw: 0.5,
  percent: 28,
  reason: 'Using stored energy while power is expensive',
  holdsLimit: false,
};

// Produced and exported kWh: today first, then the six days before it.
const SOLAR_DAYS = [
  [25.8, 2.6], [20.1, 1.7], [14.5, 1.1], [24.4, 2.4], [18.7, 1.6], [13, 0.9], [23, 2.1],
] as const;

const isoHour = (atMs: number): string => new Date(Math.floor(atMs / HOUR_MS) * HOUR_MS).toISOString();

const buildTracker = (nowMs: number) => {
  const tracker = {
    lastPowerW: 4300,
    lastGenerationW: 400,
    lastTimestamp: nowMs - 5000,
    buckets: {} as Record<string, number>,
    controlledBuckets: {} as Record<string, number>,
    uncontrolledBuckets: {} as Record<string, number>,
    generationBuckets: {} as Record<string, number>,
    exportBuckets: {} as Record<string, number>,
  };
  for (let hoursAgo = 0; hoursAgo < 14 * 24; hoursAgo += 1) {
    const iso = isoHour(nowMs - hoursAgo * HOUR_MS);
    const hour = new Date(iso).getUTCHours();
    const evening = hour >= 16 && hour <= 21;
    const kWh = evening ? 1.1 : 0.4 + (hour >= 5 && hour <= 7 ? 0.5 : 0);
    tracker.buckets[iso] = kWh;
    tracker.controlledBuckets[iso] = kWh * 0.6;
    tracker.uncontrolledBuckets[iso] = kWh * 0.4;
  }
  // The sun is up for the eight hours before the capture.
  SOLAR_DAYS.forEach(([produced, exported], daysAgo) => {
    for (let hoursAgo = 1; hoursAgo <= 8; hoursAgo += 1) {
      const iso = isoHour(nowMs - daysAgo * DAY_MS - hoursAgo * HOUR_MS);
      tracker.generationBuckets[iso] = produced / 8;
      tracker.exportBuckets[iso] = exported / 8;
    }
  });
  return tracker;
};

export const seedDocsDemoHome = async (page: Page, battery: DemoBattery): Promise<void> => {
  await page.clock.setFixedTime(CAPTURE_TIME);
  const nowMs = CAPTURE_TIME.getTime();
  const status = (fields: Record<string, unknown>) => ({
    cardKind: 'binary', kind: 'active', tone: 'active', label: 'Running', powerText: null,
    powerVariant: 'live', factText: null, reading: null, reason: null, rail: null, limited: false,
    wouldLimit: false, canEaseOff: true, controlOffDrawing: false, holdCause: null, ...fields,
  });
  const planDevices = [
    {
      id: battery.id,
      name: battery.name,
      status: status({
        label: 'Supplying',
        powerText: `${battery.supplyKw.toFixed(1)} kW`,
        factText: `${battery.percent} % charged`,
        reading: { kind: 'battery', percent: battery.percent },
        reason: { text: battery.reason },
        canEaseOff: false,
      }),
      homeBattery: {
        activity: 'supplying',
        power: { kind: 'observed', kw: battery.supplyKw },
        holdsLimit: battery.holdsLimit,
      },
    },
    {
      id: 'dev_heatpump',
      name: 'Living Room Heat Pump',
      currentDrawKw: 1.2,
      status: status({
        cardKind: 'temperature',
        powerText: '1.2 kW',
        factText: '20.3 °C · target 21 °C',
        reading: { kind: 'temperature', currentC: 20.3, targetC: 21 },
      }),
    },
    {
      id: 'dev_waterheater',
      name: 'Water Heater',
      currentDrawKw: 1.7,
      status: status({ powerText: '1.7 kW' }),
    },
  ];
  await page.addInitScript(({ devices, home, tracker, now }) => {
    (window as unknown as { __PELS_HOMEY_STUB__: unknown }).__PELS_HOMEY_STUB__ = {
      apiHandlers: {
        'GET /ui_charging_access': () => ({ configured: true, state: 'ready' }),
      },
      // The Overview shows the devices, not a Smart task.
      unsetSettings: ['deferred_objective.dev_connected300'],
      settings: {
        capacity_dry_run: false,
        capacity_limit_kw: 5,
        capacity_margin_kw: 0.3,
        power_source: 'homey_energy',
        power_tracker_state: tracker,
        capacity_priorities: {
          Home: {
            [home.id]: 1, dev_heatpump: 2, dev_waterheater: 3, dev_bedroom: 4, dev_hallway: 5,
          },
        },
        controllable_devices: {
          [home.id]: true, dev_heatpump: true, dev_waterheater: true, dev_bedroom: true, dev_hallway: true,
        },
        battery_control_devices: { [home.id]: true },
        managed_devices: {
          dev_heatpump: true, dev_waterheater: true, dev_bedroom: true, dev_hallway: true,
        },
        target_devices_snapshot: [
          {
            id: home.id, name: home.name, deviceClass: 'battery',
            capabilities: ['measure_power', 'measure_battery', 'target_power'],
            canSetControl: true, powerCapable: true, batteryUsesHomeyApiKey: true,
          },
          { id: 'dev_pv', name: 'Solar Roof', deviceClass: 'solarpanel', managed: false },
          { id: 'dev_heatpump', name: 'Living Room Heat Pump', deviceClass: 'thermostat' },
          { id: 'dev_waterheater', name: 'Water Heater', deviceClass: 'heater' },
          { id: 'dev_bedroom', name: 'Bedroom Thermostat', deviceClass: 'thermostat' },
          { id: 'dev_hallway', name: 'Hallway Thermostat', deviceClass: 'thermostat' },
        ],
        plan_snapshot: {
          // 2.24 kWh used, with 32 minutes left of a 4.7 kWh hour, leaves room for 4.6 kW.
          meta: {
            totalKw: 4.3, lastPowerUpdateMs: now - 5000, softLimitKw: 4.6,
            gridImportCeiling: { kind: 'off' }, gridImportTargetKw: null,
            capacitySoftLimitKw: 4.6, hardCapLimitKw: 5, hardCapSource: 'configured',
            configuredHardCapLimitKw: 5, budgetPaceKw: null, projectedExemptKw: null,
            softLimitSource: 'capacity', capacityPeriodMinutes: 60, capacityPeriodCoverageComplete: true,
            powerIsMeasured: true, usedKWh: 2.24, hourBudgetKWh: 4.7, minutesRemaining: 32,
            controlledKw: 2.9, uncontrolledKw: 1.4, hourControlledKWh: 1.4, hourUncontrolledKWh: 0.84,
          },
          devices,
        },
      },
    };
  }, { devices: planDevices, home: battery, tracker: buildTracker(nowMs), now: nowMs });
};

/** The app's font, no pointer hover, and none of the shell above the page. */
export const prepDocsPage = async (page: Page): Promise<void> => {
  await loadSpaceGrotesk(page);
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('#dry-run-banner')?.style.setProperty('display', 'none');
    document.querySelector<HTMLElement>('.hero')?.style.setProperty('display', 'none');
  });
  await page.waitForTimeout(400);
};
