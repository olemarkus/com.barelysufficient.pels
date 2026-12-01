import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { ChargingAccessStatus, ChargingCurrentRead } from '../../contracts/src/chargingControl.ts';
import type { TargetDeviceSnapshot } from '../../contracts/src/types.ts';
import type { SettingsUiDeviceDetailItem } from '../src/ui/deviceUtils.ts';
import { resolveRefusedHomeyApiKeyRecommendations } from '../src/ui/homeyApiKeyRecommendation.ts';

const refused: ChargingAccessStatus = { configured: true, state: 'permission_denied' };
const charger: ChargingCurrentRead = { deviceId: 'charger', name: 'Garage', setup: {
  method: 'built_in', confirmation: 'single_charger',
}, supportsAppAction: true, capabilityWritable: false, scope: 'charger', sharedInstallation: false,
flowCheck: 'clear', flowNames: [], currentRoute: 'built_in', missingCompanion: 'none' };
const battery = (usesKey: boolean) => ({
  ...withDescriptorIdentity<TargetDeviceSnapshot>({
    id: 'venus', name: 'Marstek Venus', deviceClass: 'battery', available: true, targets: [],
    capabilities: ['measure_power'], expectedPowerKw: 0, expectedPowerSource: 'default',
  }),
  batteryControl: 'observe_only',
  batteryUsesHomeyApiKey: usesKey,
}) as unknown as SettingsUiDeviceDetailItem;

test('a refused key warns once, naming every device on it and opening the first', () => {
  expect(resolveRefusedHomeyApiKeyRecommendations(refused, [charger], [battery(true)])).toEqual([{
    id: 'homey-api-key-refused',
    version: 1,
    category: 'warning',
    title: 'Replace the Homey API key',
    body: 'Homey refuses the saved API key, so PELS cannot control Garage and Marstek Venus. '
      + 'In the Homey Web App → Settings → API Keys, create a key with Flow permission, '
      + 'then save it on the device page.',
    actionLabel: 'Replace key',
    target: { kind: 'device', deviceId: 'charger', focus: 'charging-control' },
  }]);
});

test('a battery alone opens its key block', () => {
  const [warning] = resolveRefusedHomeyApiKeyRecommendations(refused, [], [battery(true)]);
  expect(warning?.target).toEqual({ kind: 'device', deviceId: 'venus', focus: 'battery-api-key' });
});

test.each<ChargingAccessStatus>([
  { configured: false, state: 'not_configured' },
  { configured: true, state: 'not_checked' },
  { configured: true, state: 'ready' },
  { configured: true, state: 'unavailable' },
])('a key that is not refused raises nothing (%o)', (access) => {
  expect(resolveRefusedHomeyApiKeyRecommendations(access, [charger], [battery(true)])).toEqual([]);
});

test('no warning when nothing managed runs on the key', () => {
  const flowCharger: ChargingCurrentRead = { ...charger, setup: { method: 'flow', confirmation: 'none' } };
  const writable: ChargingCurrentRead = { ...charger, capabilityWritable: true };
  // Built-in control chosen, but a current-setting Flow holds the current and keeps working.
  const flowHeld: ChargingCurrentRead = { ...charger, currentRoute: 'flow', flowCheck: 'conflict' };
  expect(resolveRefusedHomeyApiKeyRecommendations(
    refused, [flowCharger, writable, flowHeld], [battery(false)],
  )).toEqual([]);
});
