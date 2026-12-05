import type { ChargingCurrentControl } from '../../lib/device/chargingCurrentControl';

/** Exercise the charging owner with the Flow inventory returned by the SDK double. */
export async function saveChargingCurrent(
  control: ChargingCurrentControl, deviceId: string, body: unknown,
): Promise<void> {
  control.save(deviceId, body, await control.readFlows());
}
