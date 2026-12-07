import { parseCarAssociationCandidatesRead } from '../src/ui/carAssociationCandidates.ts';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices.ts';
import {
  groupSetupRecommendations,
  normalizeRecommendationDismissals,
  resolveAutomaticChargingControlRecommendations,
  resolveBatteryApiKeyRecommendations,
  resolveIgnoredPowerUsageFlowRecommendations,
  resolveSetpointShedLimitRecommendations,
  resolveSetupRecommendations,
  resolveSmartTaskStartPolicyRecommendations,
  type SetupRecommendation,
} from '../src/ui/recommendationsModel.ts';
import { setHomeyClient } from '../src/ui/homey.ts';
import { state } from '../src/ui/state.ts';
import type { EvCarAssociations, EvObservedFields } from '../../contracts/src/types.ts';
import type { SettingsUiRecommendationCar } from '../../contracts/src/settingsUi/carLink.ts';
import type { SettingsUiEvSocFlowReporter } from '../../contracts/src/settingsUi/devices.ts';

const device = (overrides: Partial<SettingsUiDeviceSnapshot & EvObservedFields> = {}): SettingsUiDeviceSnapshot => ({
  id: 'device-1',
  name: 'Connected 300',
  available: true,
  expectedPowerKw: 2,
  expectedPowerSource: 'default',
  targets: [],
  ...overrides,
} as SettingsUiDeviceSnapshot);

type ChargerMatches = Extract<SettingsUiRecommendationCar['matchHistory'], { state: 'resolved' }>['chargerMatches'];

const car = (
  id: string,
  name: string,
  chargerMatches: ChargerMatches = [],
): SettingsUiRecommendationCar => ({ id, name, available: true, matchHistory: { state: 'resolved', chargerMatches } });

const carWithUnreadableHistory = (id: string, name: string): SettingsUiRecommendationCar => ({
  id, name, available: true, matchHistory: { state: 'unavailable' },
});

const resolve = (
  devices: readonly SettingsUiDeviceSnapshot[] = [],
  cars: readonly SettingsUiRecommendationCar[] = [],
  associations: EvCarAssociations = {},
  nativeWiringEnabledByDeviceId: Readonly<Record<string, boolean>> = {},
  evSocReporters: readonly SettingsUiEvSocFlowReporter[] = [],
) => resolveSetupRecommendations(
  devices,
  cars,
  associations,
  nativeWiringEnabledByDeviceId,
  evSocReporters,
);

describe('setup recommendations', () => {
  it('offers Automatic for a legacy manual charger without changing its setup', () => {
    const charger = device({
      id: 'charger:garage', name: 'Garage', isEvCharger: true,
      targetPowerConfig: { enabled: true, preset: 'ev_charger_3_phase' },
      automaticPowerControl: { mode: 'manual', profile: { steps: [
        { id: 'off', planningPowerW: 0 }, { id: '2530w', planningPowerW: 2530 },
      ] } },
    });
    const before = structuredClone(charger);
    const recommendations = resolveAutomaticChargingControlRecommendations([charger], {});

    expect(recommendations).toEqual([{
      id: 'automatic-charging-control:charger%3Agarage', version: 1, category: 'recommendation',
      title: 'Automatic charging control is available for Garage',
      body: 'PELS can determine the power levels from your charger’s settings.',
      actionLabel: 'Review automatic control',
      target: { kind: 'device-control-model', deviceId: charger.id },
    }]);
    expect(charger).toEqual(before);
  });

  it('does not recommend Automatic for an intentional mode choice, active Automatic, or unsupported devices', () => {
    const profile = { steps: [{ id: 'off', planningPowerW: 0 }, { id: '1380w', planningPowerW: 1380 }] };
    const legacy = device({ id: 'legacy', isEvCharger: true, automaticPowerControl: { mode: 'manual', profile } });
    const devices = [
      legacy,
      device({ id: 'automatic', isEvCharger: true, automaticPowerControl: { mode: 'automatic', profile } }),
      device({ id: 'unsupported', isEvCharger: true }),
      device({ id: 'heater', isEvCharger: false, automaticPowerControl: { mode: 'manual', profile } }),
    ];
    expect(resolveAutomaticChargingControlRecommendations(devices, { legacy: 'manual' })).toEqual([]);
    // A just-saved Automatic choice can precede the updated runtime descriptor.
    expect(resolveAutomaticChargingControlRecommendations(devices, { legacy: 'automatic' })).toEqual([]);
  });

  it('recommends Automatic only for the Zaptec with a resolved native ladder', () => {
    const manual = { enabled: true, preset: 'ev_charger_3_phase' as const };
    const chargers = [
      device({ id: 'old-zaptec', name: 'Zaptec Go', isEvCharger: true, targetPowerConfig: manual,
        capabilities: ['available_installation_current'] }),
      device({ id: 'invalid-range', name: 'Zaptec Go', isEvCharger: true, targetPowerConfig: manual,
        capabilities: ['available_installation_current', 'target_power'] }),
      device({ id: 'new-zaptec', name: 'Zaptec Go', isEvCharger: true, targetPowerConfig: manual,
        automaticPowerControl: { mode: 'manual', profile: { steps: [
          { id: 'off', planningPowerW: 0 }, { id: '2530w', planningPowerW: 2530 },
        ] } } }),
    ];

    expect(resolveAutomaticChargingControlRecommendations(chargers, {}).map(({ target }) => target))
      .toEqual([{ kind: 'device-control-model', deviceId: 'new-zaptec' }]);
  });

  it('keeps Automatic dismissals scoped to the charger and stable across mode changes', () => {
    const profile = { steps: [{ id: 'off', planningPowerW: 0 }, { id: '1380w', planningPowerW: 1380 }] };
    const chargers = ['garage', 'driveway'].map((id) => device({
      id, name: id, isEvCharger: true, automaticPowerControl: { mode: 'manual', profile },
    }));
    const recommendations = resolveAutomaticChargingControlRecommendations(chargers, {});
    const dismissals = { 'automatic-charging-control:garage': 1 };
    expect(groupSetupRecommendations(recommendations, dismissals)).toEqual({
      active: [recommendations[1]], dismissed: [recommendations[0]],
    });
    expect(resolveAutomaticChargingControlRecommendations(chargers, { garage: 'manual', driveway: 'manual' }))
      .toEqual([]);
    expect(groupSetupRecommendations(resolveAutomaticChargingControlRecommendations(chargers, {}), dismissals))
      .toEqual({ active: [recommendations[1]], dismissed: [recommendations[0]] });
  });

  it('offers the start policy only for switchable, managed task devices without power limiting', () => {
    const devices = [
      device({ id: 'eligible', binaryControllable: true, powerCapable: true }),
      device({ id: 'unsupported', binaryControllable: true, powerCapable: false }),
      device({ id: 'limited', binaryControllable: true, powerCapable: true }),
      device({ id: 'enabled', binaryControllable: true, powerCapable: true }),
      device({ id: 'unmanaged', binaryControllable: true, powerCapable: true }),
      device({ id: 'unswitchable', binaryControllable: false, powerCapable: true }),
      device({ id: 'unused', binaryControllable: true, powerCapable: true }),
    ];
    const used = new Set(devices.filter((item) => item.id !== 'unused').map((item) => item.id));
    const recommendations = resolveSmartTaskStartPolicyRecommendations(
      devices,
      { eligible: true, unsupported: true, limited: true, enabled: true, unswitchable: true, unused: true },
      { limited: true },
      { enabled: 'pels_only' },
      used,
    );
    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]).toMatchObject({
      id: 'smart-task-start-policy:eligible',
      category: 'optional',
      target: { kind: 'device-start-policy', deviceId: 'eligible' },
    });
    expect(groupSetupRecommendations(recommendations, { 'smart-task-start-policy:eligible': 1 }))
      .toEqual({ active: [], dismissed: recommendations });
  });

  it.each(['Easee', 'Høiax'])(
    'recommends available built-in control for %s without claiming a Flow was detected', (name) => {
      const recommendations = resolve([device({
        name,
        controlAdapter: {
          kind: 'capability_adapter', activationAvailable: true,
          activationRequired: false, activationEnabled: false,
        },
      })]);
      expect(recommendations).toHaveLength(1);
      expect(recommendations[0]?.title).toBe(`Use built-in device control for ${name}`);
      expect(recommendations[0]?.body).not.toContain('Your Flow keeps working');
      expect(recommendations[0]?.body).toContain('If you use a Flow');
    },
  );

  it('asks for a limited temperature only on a limitable device whose target is its only control', () => {
    const setpointOnly = (id: string, deviceClass = 'heater') => device({
      id,
      name: 'Water Heater',
      deviceClass,
      deviceType: 'temperature',
      powerCapable: true,
      capabilities: ['measure_power', 'measure_temperature', 'target_temperature'],
      targets: [{ id: 'target_temperature', value: 65, unit: '°C', min: 10, max: 75 }],
    });
    const devices = [
      setpointOnly('eligible'),
      setpointOnly('saved'),
      setpointOnly('unmanaged'),
      setpointOnly('not-limited'),
      setpointOnly('kept-temperature'),
      device({
        id: 'switchable',
        deviceType: 'temperature',
        powerCapable: true,
        capabilities: ['onoff', 'target_temperature'],
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      }),
      { ...setpointOnly('unmetered'), powerCapable: false },
      // Limited by its steps, not its target.
      {
        ...setpointOnly('stepped'),
        controlModel: 'stepped_load',
        steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'max', planningPowerW: 3000 }] },
      },
    ];
    const ids = devices.map((item) => item.id);
    const on = Object.fromEntries(ids.map((id) => [id, true]));
    // "Keep the new temperature": PELS never writes this target, so it cannot limit it at all.
    state.temperatureControlDisabledMap = { 'kept-temperature': true };

    const recommendations = resolveSetpointShedLimitRecommendations(
      devices,
      { ...on, unmanaged: false },
      { ...on, 'not-limited': false },
      { saved: { action: 'set_temperature', temperature: 55, coolingTemperature: 28 } },
    );
    state.temperatureControlDisabledMap = {};

    expect(recommendations).toEqual([{
      id: 'setpoint-shed-limit:eligible',
      version: 1,
      category: 'recommendation',
      title: 'Set the limited temperature for Water Heater',
      body: 'PELS limits Water Heater by lowering its target to 10 °C, the lowest temperature it accepts. '
        + 'Set a higher limit if it should stay warmer while limited, or dismiss this to keep 10 °C.',
      actionLabel: 'Set temperature',
      target: { kind: 'device-shed-limit', deviceId: 'eligible' },
    }]);
  });

  it('names both limits PELS chooses for a unit that reports heating or cooling', () => {
    const heatPump = device({
      id: 'heat-pump',
      name: 'Heat Pump',
      deviceClass: 'heatpump',
      deviceType: 'temperature',
      powerCapable: true,
      capabilities: ['measure_power', 'measure_temperature', 'target_temperature', 'thermostat_mode'],
      targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
    });

    const [recommendation] = resolveSetpointShedLimitRecommendations(
      [heatPump], { 'heat-pump': true }, { 'heat-pump': true }, {},
    );

    expect(recommendation?.body).toBe('PELS limits Heat Pump by changing its target: to 10 °C while heating, '
      + 'and 28 °C while cooling. Set your own limits, or dismiss this to keep these.');
  });

  it('names the device\'s own minimum for a unit that reports heating or cooling', () => {
    const heatPump = device({
      id: 'heat-pump',
      name: 'Heat Pump',
      deviceClass: 'heatpump',
      deviceType: 'temperature',
      powerCapable: true,
      capabilities: ['measure_power', 'measure_temperature', 'target_temperature', 'thermostat_mode'],
      targets: [{ id: 'target_temperature', value: 22, unit: '°C', min: 16, max: 30 }],
    });

    const [recommendation] = resolveSetpointShedLimitRecommendations(
      [heatPump], { 'heat-pump': true }, { 'heat-pump': true }, {},
    );

    expect(recommendation?.body).toBe('PELS limits Heat Pump by changing its target: to 16 °C while heating, '
      + 'the lowest temperature it accepts, and 28 °C while cooling. Set your own limits, or dismiss this to '
      + 'keep these.');
  });

  it('does not call the fallback the device\'s own minimum', () => {
    const heater = device({
      id: 'annex-heater',
      name: 'Annex Water Heater',
      deviceClass: 'heater',
      deviceType: 'temperature',
      powerCapable: true,
      capabilities: ['measure_power', 'measure_temperature', 'target_temperature'],
      targets: [{ id: 'target_temperature', value: 65, unit: '°C' }],
    });

    const [recommendation] = resolveSetpointShedLimitRecommendations(
      [heater], { 'annex-heater': true }, { 'annex-heater': true }, {},
    );

    expect(recommendation?.body).toBe('PELS limits Annex Water Heater by lowering its target to 10 °C. '
      + 'Set a higher limit if it should stay warmer while limited, or dismiss this to keep 10 °C.');
  });

  describe('a device that keeps reporting another value after PELS sets it', () => {
    // 23:53 to 06:48 in Oslo, overnight.
    const SINCE_MS = Date.UTC(2026, 11, 6, 22, 53);
    const LAST_AT_MS = Date.UTC(2026, 11, 7, 5, 48);
    beforeEach(() => {
      setHomeyClient({ clock: { getTimezone: () => 'Europe/Oslo' } } as unknown as Parameters<typeof setHomeyClient>[0]);
    });
    afterEach(() => {
      setHomeyClient(null);
    });

    it('warns with both values and when it happened', () => {
      const recommendations = resolve([
        device({
          id: 'mill',
          name: 'Termostat',
          controlContest: {
            setting: 'temperature', commanded: 24, observed: 21, count: 21, sinceMs: SINCE_MS, lastAtMs: LAST_AT_MS,
          },
        }),
        device({
          id: 'plug',
          name: 'Ovn stue',
          controlContest: {
            setting: 'on_off', commanded: false, observed: true, count: 4, sinceMs: SINCE_MS, lastAtMs: LAST_AT_MS,
          },
        }),
        device({ id: 'calm', name: 'Bad nede' }),
      ]).filter(({ id }) => id.startsWith('control-contest:'));
      expect(recommendations).toEqual([
        expect.objectContaining({
          id: 'control-contest:plug',
          title: "Ovn stue doesn't keep PELS's changes",
          body: 'Between 23:53 and 06:48, Ovn stue turned on 4 times after PELS turned it off. '
            + "Check for a Flow, another app, a schedule or the device's own app that turns it on, "
            + 'or turn off Managed by PELS for it.',
        }),
        expect.objectContaining({
          id: 'control-contest:mill',
          category: 'warning',
          title: "Termostat doesn't keep PELS's changes",
          body: 'Between 23:53 and 06:48, Termostat reported another temperature 21 times after PELS set it to 24 °C, '
            + 'most recently 21 °C. '
            + 'The device may not accept 24 °C, or a schedule, a Flow or another app may set it. '
            + 'If a schedule sets it, choose Keep until the next change under '
            + 'When the temperature changes outside PELS. '
            + 'Otherwise change the temperature PELS uses for Termostat, turn off what sets it, '
            + 'or turn off Managed by PELS for it.',
          actionLabel: 'Open device',
          target: { kind: 'device', deviceId: 'mill', focus: 'control-contest' },
        }),
      ]);
    });

    it('dates the start of a contest that ran for a day or longer', () => {
      const [recommendation] = resolve([device({
        id: 'mill', name: 'Termostat',
        controlContest: {
          setting: 'temperature', commanded: 24, observed: 21, count: 90,
          sinceMs: LAST_AT_MS - 2 * 24 * 60 * 60_000, lastAtMs: LAST_AT_MS,
        },
      })]).filter(({ id }) => id.startsWith('control-contest:'));
      expect(recommendation?.body).toMatch(/^Between 5 Dec, 06:48 and 06:48, Termostat reported /);
    });
  });

  it('hides a dismissed contest, and shows a later contest on the same device again', () => {
    const contestOf = (sinceMs: number, count: number) => resolve([
      device({
        id: 'mill',
        name: 'Gang nede ovn',
        controlContest: { setting: 'temperature', commanded: 4.5, observed: 5, count, sinceMs, lastAtMs: sinceMs + 60 * 60_000 },
      }),
    ]).filter(({ id }) => id.startsWith('control-contest:'));
    const [dismissed] = contestOf(1_700_000_000_000, 4);
    if (!dismissed) throw new Error('expected the contest recommendation');
    const dismissals = { [dismissed.id]: dismissed.version };

    // The same contest, still running with more rounds, stays dismissed.
    expect(groupSetupRecommendations(contestOf(1_700_000_000_000, 6), dismissals).active).toEqual([]);
    expect(groupSetupRecommendations(contestOf(1_700_000_000_000 + 2 * 60 * 60_000, 4), dismissals).active)
      .toEqual([expect.objectContaining({ id: 'control-contest:mill' })]);
  });

  it('lists a warning before the cards ahead of it, keeping the order of the rest', () => {
    const card = (id: string, category: SetupRecommendation['category']): SetupRecommendation => ({
      id, version: 1, category, title: id, body: '', actionLabel: 'Open', target: { kind: 'device', deviceId: id },
    });
    const { active } = groupSetupRecommendations([
      card('optional-a', 'optional'), card('recommended', 'recommendation'),
      card('warning', 'warning'), card('optional-b', 'optional'),
    ], {});
    expect(active.map(({ id }) => id)).toEqual(['warning', 'optional-a', 'recommended', 'optional-b']);
  });

  it('does not recommend built-in control for devices without an available switch', () => {
    expect(resolve([device()])).toEqual([]);
    expect(resolve([device({
      controlAdapter: {
        kind: 'capability_adapter', activationAvailable: false,
        activationRequired: false, activationEnabled: false,
      },
    })])).toEqual([]);
  });

  it('removes the independent recommendation when the effective adapter is enabled', () => {
    expect(resolve([device({
      controlAdapter: {
        kind: 'capability_adapter', activationAvailable: true,
        activationRequired: false, activationEnabled: true,
      },
    })])).toEqual([]);
  });

  it('recommends built-in control for each device held on a conflicting Flow', () => {
    const recommendations = resolve([
      device({
        flowConflict: {
          conflictingCapabilities: ['max_power_3000'],
          flowName: 'Limit water heater',
        },
      }),
    ]);

    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]).toMatchObject({
      title: 'Use built-in device control for Connected 300',
      actionLabel: 'Check again',
      target: { kind: 'flow-conflict-check', deviceId: 'device-1' },
    });
    expect(recommendations[0]?.body).toContain('Limit water heater');
    expect(recommendations[0]?.body).toContain(
      'PELS can control this device directly and read back what it does, so no Flow has to report it. '
      + 'Your Flow keeps working until you switch.',
    );
    expect(recommendations[0]?.body).toContain('disable the Flow');
    expect(recommendations[0]?.body).toContain('delete its device-control action');
    expect(recommendations[0]?.body).not.toContain('max_power_3000');
  });

  it('keeps recommending Flow cleanup while built-in control and a Flow conflict are both enabled', () => {
    const recommendations = resolve(
      [device({
        flowConflict: {
          conflictingCapabilities: ['target_charger_current'],
          flowName: 'Charge at night',
        },
      })],
      [],
      {},
      { 'device-1': true },
    );

    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]).toMatchObject({
      id: 'flow-conflict:device-1',
      version: 2,
      title: 'Built-in device control is paused for Connected 300',
      actionLabel: 'Check again',
      target: { kind: 'flow-conflict-check', deviceId: 'device-1' },
    });
    expect(recommendations[0]?.body).toContain('the Flow “Charge at night” controls the same setting');
    expect(recommendations[0]?.body).toContain('PELS cannot stop a Flow');
    expect(recommendations[0]?.body).toContain('disable the Flow “Charge at night” or delete its device-control action');
    expect(recommendations[0]?.body).toContain('delete its device-control action');
  });

  it('recommends choosing a car only once PELS has matched it to a charger', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true })],
      [
        car('car-1', 'Polestar 3', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }]),
        car('car-2', 'ID.4', [{ chargerId: 'charger-1', lastMatchedAtMs: 2_000 }]),
        car('car-3', 'Kia EV6'),
      ],
      { 'charger-1': { carIds: ['car-2'] } },
    );

    expect(recommendations).toHaveLength(1);
    expect(recommendations[0]).toMatchObject({
      id: 'charger-car:car-1',
      category: 'optional',
      title: 'Select Polestar 3 on Easee',
      actionLabel: 'Open charger',
      target: { kind: 'device', deviceId: 'charger-1' },
    });
    expect(recommendations[0]?.body).toContain('PELS has matched Polestar 3 to Easee');
  });

  it('sends a matched car to the charger it was matched to most recently', () => {
    const recommendations = resolve(
      [
        device({ id: 'charger-1', deviceClass: 'evcharger', isEvCharger: true }),
        device({ id: 'charger-2', deviceClass: 'evcharger', isEvCharger: true }),
      ],
      [car('car-1', 'Polestar 3', [
        { chargerId: 'removed-charger', lastMatchedAtMs: 3_000 },
        { chargerId: 'charger-2', lastMatchedAtMs: 2_000 },
        { chargerId: 'charger-1', lastMatchedAtMs: 1_000 },
      ])],
    );

    expect(recommendations[0]?.target).toEqual({ kind: 'device', deviceId: 'charger-2' });
  });

  it('asks to remove battery reporting once a selected car has been matched to that charger', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true })],
      [car('car-1', 'Polestar 3', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }])],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    expect(recommendations).toEqual([expect.objectContaining({
      category: 'recommendation',
      title: 'Remove unused battery reporting for Easee',
      actionLabel: 'Check again',
      target: { kind: 'ev-soc-flow-conflict-check', deviceId: 'charger-1' },
    })]);
    expect(recommendations[0]?.body).toContain('Report car battery');
    expect(recommendations[0]?.body).toContain('ignores');
  });

  it('treats a live match as a match even before the history has it', () => {
    // The live association is a settings-UI decoration on top of the snapshot.
    const charger = {
      ...device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true }),
      associatedCar: {
        carId: 'car-1',
        carName: 'Polestar 3',
        chargingState: 'plugged_in_charging' as const,
        chargingStateObservedAtMs: 1_000,
      },
    };
    const recommendations = resolve(
      [charger],
      [car('car-1', 'Polestar 3')],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1' }],
    );

    expect(recommendations[0]?.id).toBe('ev-soc-flow-conflict:charger-1');
  });

  it('warns instead of asking to remove battery reporting while no selected car has been matched', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true, evChargingState: 'plugged_in' })],
      [car('car-1', 'Kia EV6', [{ chargerId: 'charger-2', lastMatchedAtMs: 1_000 }])],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    expect(recommendations).toEqual([expect.objectContaining({
      id: 'ev-soc-flow-unmatched:charger-1',
      category: 'recommendation',
      title: 'Easee has no battery level',
      actionLabel: 'Open charger',
      target: { kind: 'device', deviceId: 'charger-1' },
    })]);
    // The selection, not the missing match, is why the Flow is ignored.
    expect(recommendations[0]?.body).toContain('A car is selected for this charger, so PELS ignores');
    expect(recommendations[0]?.body).toContain('Report car battery');
    // Its only other match is to a charger no longer in Homey, so it may still match here.
    expect(recommendations[0]?.body).toContain('has not matched Kia EV6 to this charger yet');
    expect(recommendations[0]?.body).toContain(
      'If this car is connected, confirm it in the charger’s Car section to use its battery level.',
    );
  });

  it('drops "yet" for a selected car that has matched another of the home\'s chargers', () => {
    const recommendations = resolve(
      [
        device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true, evChargingState: 'plugged_in' }),
        device({ id: 'charger-2', name: 'Zaptec', deviceClass: 'evcharger', isEvCharger: true }),
      ],
      [car('car-1', 'Kia EV6', [{ chargerId: 'charger-2', lastMatchedAtMs: 1_000 }])],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    expect(recommendations.map(({ id }) => id)).toEqual(['ev-soc-flow-unmatched:charger-1']);
    // It charges on another charger, so it is not about to match here.
    expect(recommendations[0]?.body).toContain('PELS has not matched Kia EV6 to this charger, so');
    expect(recommendations[0]?.body).not.toContain('yet');
    // Nor does it promise the match the dropped "yet" denies.
    expect(recommendations[0]?.body).toContain('If this car is connected, confirm it in the charger’s Car section to use its battery level.');
    expect(recommendations[0]?.body).not.toContain('once it shows as matched');
  });

  it.each([false, true])('offers a reachable next step for an unavailable selected car (confirmed: %s)', (confirmed) => {
    const charger = {
      ...device({ id: 'charger-1', name: 'Easee', isEvCharger: true, evChargingState: 'plugged_in' }),
      ...(confirmed ? { carConfirmation: { carId: 'car-1', carName: 'Kia EV6', available: false } } : {}),
    };
    const [advice] = resolve([charger], [{ ...car('car-1', 'Kia EV6'), available: false }],
      { 'charger-1': { carIds: ['car-1'] } }, {}, [{ chargerDeviceId: 'charger-1' }]);
    expect(advice?.body).toContain(confirmed ? 'Kia EV6 is confirmed' : 'Check the selected car in its app');
    expect(advice?.body).not.toContain('confirm it');
  });

  it('waits to offer confirmation until the charger has a connection', () => {
    const charger = device({ id: 'charger-1', isEvCharger: true, evChargingState: 'plugged_out' });
    const [advice] = resolve([charger], [car('car-1', 'Kia EV6')], { 'charger-1': { carIds: ['car-1'] } },
      {}, [{ chargerDeviceId: 'charger-1' }]);
    expect(advice?.body).toContain('PELS ignores');
    expect(advice?.body).not.toContain('confirm it');
  });

  it('asks to clear a selected car that was removed from Homey', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true })],
      [car('car-2', 'Polestar 3')],
      { 'charger-1': { carIds: ['removed-car'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    expect(recommendations).toEqual([expect.objectContaining({
      id: 'ev-soc-flow-unmatched:charger-1',
      title: 'Easee has no battery level',
      actionLabel: 'Open charger',
      target: { kind: 'device', deviceId: 'charger-1' },
    })]);
    const body = recommendations[0]?.body ?? '';
    expect(body).toContain('The selected car was removed from Homey, so the charger has no battery level.');
    // The picker labels its row "Removed car"; a car that no longer exists
    // cannot match, so there is nothing to select again.
    expect(body).toContain('Clear the “Removed car” selection in the charger’s Car section');
    expect(body).not.toContain('selected cars');
    expect(body).not.toContain('once it shows as matched');
  });

  it('names a removed car selected beside one still in Homey', () => {
    const recommendations = resolve(
      [
        device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true }),
        device({ id: 'charger-2', name: 'Zaptec', deviceClass: 'evcharger', isEvCharger: true }),
      ],
      [car('car-1', 'Kia EV6', [{ chargerId: 'charger-2', lastMatchedAtMs: 1_000 }])],
      { 'charger-1': { carIds: ['car-1', 'removed-car'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    const body = recommendations[0]?.body ?? '';
    expect(body).toContain('PELS has not matched Kia EV6 to this charger, so');
    expect(body).toContain('A selected “Removed car” was removed from Homey and can never match, so clear it too.');
  });

  it('names cars and chargers in titles the way the car picker shows them', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: ' Easee ', deviceClass: 'evcharger', isEvCharger: true })],
      [car('car-1', 'Polestar 3 (null)', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }])],
    );

    expect(recommendations[0]?.title).toBe('Select Polestar 3 on Easee');
    expect(recommendations[0]?.body).toContain('PELS has matched Polestar 3 to Easee.');
  });

  it('gives no battery-reporting advice while the selected car\'s match history is unreadable', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true })],
      [carWithUnreadableHistory('car-1', 'Kia EV6')],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1', flowName: 'Report car battery' }],
    );

    expect(recommendations).toEqual([]);
  });

  it('does not offer a car whose match history is unreadable', () => {
    expect(resolve(
      [device({ id: 'charger-1', deviceClass: 'evcharger', isEvCharger: true })],
      [carWithUnreadableHistory('car-1', 'Polestar 3')],
    )).toEqual([]);
  });

  it('does not call battery reporting a conflict until a car is selected for that charger', () => {
    const chargers = [
      device({ id: 'charger-1', deviceClass: 'evcharger', isEvCharger: true }),
      device({ id: 'charger-2', deviceClass: 'evcharger', isEvCharger: true }),
    ];
    expect(resolve(chargers, [], {}, {}, [{ chargerDeviceId: 'charger-1' }])).toEqual([]);
    expect(resolve(
      chargers,
      [],
      { 'charger-2': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1' }],
    )).toEqual([]);
  });

  it('uses plural cleanup copy when several or unnamed reporting Flows are involved', () => {
    const recommendations = resolve(
      [device({ id: 'charger-1', name: 'Easee', deviceClass: 'evcharger', isEvCharger: true })],
      [car('car-1', 'Polestar 3', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }])],
      { 'charger-1': { carIds: ['car-1'] } },
      {},
      [{ chargerDeviceId: 'charger-1' }],
    );

    expect(recommendations[0]?.body).toContain('actions in enabled Homey Flows');
    expect(recommendations[0]?.body).toContain('Remove those actions');
  });

  it('does not recommend a car association without an actionable charger destination', () => {
    const recommendations = resolve([], [
      car('car-1', 'Polestar 3', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }]),
    ]);

    expect(recommendations).toEqual([]);
  });

  it('keeps matching-version acknowledgements dismissed and resurfaces newer versions', () => {
    const [recommendation] = resolve([
      device({ flowConflict: { conflictingCapabilities: ['max_power_3000'] } }),
    ]);
    if (!recommendation) throw new Error('Expected a built-in control recommendation.');
    const groups = groupSetupRecommendations(
      [recommendation],
      { [recommendation.id]: recommendation.version },
    );
    const resurfaced = groupSetupRecommendations(
      [{ ...recommendation, version: recommendation.version + 1 }],
      { [recommendation.id]: recommendation.version },
    );

    expect(groups.active).toEqual([]);
    expect(groups.dismissed).toEqual([recommendation]);
    expect(resurfaced.active).toHaveLength(1);
  });

  it('validates acknowledgements and Homey car entries at their input boundaries', () => {
    expect(normalizeRecommendationDismissals({ good: 2, zero: 0, float: 1.5, text: '1' }))
      .toEqual({ good: 2 });
    const matched = car('car-1', 'Polestar 3', [{ chargerId: 'charger-1', lastMatchedAtMs: 1_000 }]);
    expect(parseCarAssociationCandidatesRead({ state: 'resolved', cars: [matched] }))
      .toEqual({ state: 'resolved', cars: [matched] });
    expect(parseCarAssociationCandidatesRead({ state: 'unavailable' })).toEqual({ state: 'unavailable' });
    expect(parseCarAssociationCandidatesRead({ state: 'resolved', cars: [{ id: 'car-1' }] }))
      .toEqual({ state: 'unavailable' });
    expect(parseCarAssociationCandidatesRead({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3' }],
    })).toEqual({ state: 'unavailable' });
    expect(parseCarAssociationCandidatesRead({
      state: 'resolved',
      cars: [{
        ...matched,
        matchHistory: { state: 'resolved', chargerMatches: [{ chargerId: 'charger-1', lastMatchedAtMs: Number.NaN }] },
      }],
    })).toEqual({ state: 'unavailable' });
    const unreadable = carWithUnreadableHistory('car-1', 'Polestar 3');
    expect(parseCarAssociationCandidatesRead({ state: 'resolved', cars: [unreadable] }))
      .toEqual({ state: 'resolved', cars: [unreadable] });
    expect(parseCarAssociationCandidatesRead({})).toEqual({ state: 'unavailable' });
  });

  it('ignores associations belonging to chargers that are no longer present', () => {
    const recommendations = resolve(
      [device({ id: 'charger-2', deviceClass: 'evcharger', isEvCharger: true })],
      [car('car-1', 'Polestar 3', [{ chargerId: 'charger-2', lastMatchedAtMs: 1_000 }])],
      { 'removed-charger': { carIds: ['car-1'] } },
    );

    expect(recommendations[0]?.title).toBe('Select Polestar 3 on Connected 300');
  });
});

describe('resolveBatteryApiKeyRecommendations', () => {
  const battery = (id: string, batteryControl: SettingsUiDeviceSnapshot['batteryControl']) => device({
    id, name: `Battery ${id}`, deviceClass: 'battery', batteryControl,
  });

  it('asks for a key only for a battery that is waiting for one', () => {
    expect(resolveBatteryApiKeyRecommendations([
      battery('needs-key', 'needs_homey_api_key'),
      battery('drivable', 'drivable'),
      battery('watch-only', 'watch_only'),
      battery('observe-only', 'observe_only'),
      device({ id: 'heater' }),
    ])).toEqual([{
      id: 'battery-api-key:needs-key',
      version: 1,
      category: 'recommendation',
      title: 'Let PELS control Battery needs-key',
      body: 'PELS can only watch this battery until you add a Homey API key with Flow permission. '
        + 'With the key, PELS can use it to hold your limit and store spare solar. '
        + 'Add the key in the Battery section of its device page.',
      actionLabel: 'Review device',
      target: { kind: 'device', deviceId: 'needs-key' },
    }]);
  });
});

describe('resolveIgnoredPowerUsageFlowRecommendations', () => {
  it('offers nothing while no ignored Flow is known', () => {
    expect(resolveIgnoredPowerUsageFlowRecommendations({ state: 'none' })).toEqual([]);
  });

  it('names several Flows without naming one, with a recheck action', () => {
    expect(resolveIgnoredPowerUsageFlowRecommendations({ state: 'present', flowCount: 2 })).toEqual([{
      id: 'power-usage-flow-ignored:main',
      version: 1,
      category: 'recommendation',
      title: 'Remove unused power reporting',
      body: 'Power source is set to Power meter, so PELS ignores “Report power usage” actions in enabled Homey Flows. '
        + 'Remove those actions or disable those Flows if you no longer need them.',
      actionLabel: 'Check again',
      target: { kind: 'power-usage-flow-check' },
    }]);
  });
});

describe('level report recommendations', () => {
  it('asks for the Flow that reports the level back, and leaves once a level comes back', () => {
    const floor = device({ id: 'floor', name: 'Varmekabler Kjøkken', levelUnconfirmed: true } as Partial<SettingsUiDeviceSnapshot>);
    const answered = device({ id: 'answered', name: 'Gang' });
    const recommendations = resolveSetupRecommendations([floor, answered], [], {}, {})
      .filter(({ id }) => id.startsWith('level-report:'));
    expect(recommendations).toEqual([expect.objectContaining({
      id: 'level-report:floor', version: 1, category: 'recommendation',
      title: 'Level change not confirmed for Varmekabler Kjøkken',
      target: { kind: 'device', deviceId: 'floor' },
    })]);
    expect(recommendations[0]?.body).toContain('Report stepped load');
    expect(recommendations[0]?.body).not.toContain('—');
  });

  it('shows one warning, not the built-in control advice too, while a Flow-routed level goes unanswered', () => {
    const charger = device({
      id: 'charger', name: 'Carport charger', levelUnconfirmed: true,
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Charge current' },
    } as Partial<SettingsUiDeviceSnapshot>);
    const ids = resolveSetupRecommendations([charger], [], {}, {}).map(({ id }) => id);
    expect(ids).toContain('level-report:charger');
    expect(ids).not.toContain('built-in-control:charger');
    // Dismissing the advice earlier does not hide the warning.
    const groups = groupSetupRecommendations(resolveSetupRecommendations([charger], [], {}, {}),
      { 'built-in-control:charger': 1, 'level-report:charger': 1 });
    expect(groups.active.map(({ id }) => id)).toEqual(['level-report:charger']);
  });

  it('asks an owner who has not chosen built-in control to turn it on as well', () => {
    const charger = device({
      id: 'charger', name: 'Carport charger', levelUnconfirmed: true,
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Charge current' },
    } as Partial<SettingsUiDeviceSnapshot>);
    const [warning] = resolveSetupRecommendations([charger], [], {}, { charger: false })
      .filter(({ id }) => id.startsWith('level-report:'));
    expect(warning?.body).toContain('disable the Flow “Charge current”');
    expect(warning?.body).toContain('and turn on built-in device control on the device page.');
  });

  it('points a device whose built-in control a Flow holds back at built-in control', () => {
    const charger = device({
      id: 'charger', name: 'Carport charger', levelUnconfirmed: true,
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Charge current' },
    } as Partial<SettingsUiDeviceSnapshot>);
    const [recommendation] = resolveSetupRecommendations([charger], [], {}, { charger: true })
      .filter(({ id }) => id.startsWith('level-report:'));
    expect(recommendation).toEqual(expect.objectContaining({
      id: 'level-report:charger',
      // A warning, newer than any dismissal of the earlier advice, so it comes back once.
      version: 2,
      category: 'warning',
      actionLabel: 'Check again',
      target: { kind: 'flow-conflict-check', deviceId: 'charger' },
    }));
    expect(recommendation?.body).toContain('disable the Flow “Charge current”');
    // The owner chose built-in control, so clearing the Flow is the only step.
    expect(recommendation?.body).not.toContain('turn on built-in device control');
    expect(recommendation?.body).not.toContain('Report stepped load');
    expect(recommendation?.body).not.toContain('PELS sets its level directly');
  });
});
