import { describeCurrentBinding } from '../../lib/device/chargingCurrentProjection';
import type { ChargingCurrentBinding } from '../../lib/device/deviceAdapter';

const actionBinding: ChargingCurrentBinding = {
  deviceId: 'charger', current: { kind: 'action_only' }, supportsAppAction: true,
  actionId: 'set_current', appUri: 'homey:app:example.charger',
  scope: { kind: 'charger' }, sharesInstallation: () => false, currentArguments: () => ({}),
};

test('only a built-in action route depends on the key', () => {
  expect(describeCurrentBinding(actionBinding, true).usesHomeyApiKey).toBe(true);
  expect(describeCurrentBinding(actionBinding, false).usesHomeyApiKey).toBe(false);
  expect(describeCurrentBinding({
    ...actionBinding, current: { kind: 'capability', capabilityId: 'current', writable: true },
  }, true).usesHomeyApiKey).toBe(false);
  expect(describeCurrentBinding(undefined, false).usesHomeyApiKey).toBe(false);
});
