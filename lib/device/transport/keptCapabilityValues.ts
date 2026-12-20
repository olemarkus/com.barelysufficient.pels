import { applyDeviceCompatibilityMetadata } from '../compatibility';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { CapabilityWrite } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';

const logger = getLogger('device/transport');

/**
 * Owner: transport, at the Homey edge. Keeps the capability values an
 * integration declares (`DeviceAdapter.keptCapabilityValues`) on each managed
 * Homey device. A whole-device read or a live report of another value of the
 * same type sends the kept value through the device write service, once per
 * reading: no second write while one is on its way, and a later reading of
 * another value sends it again. A missing or malformed reading sends nothing.
 *
 * This is no plan decision: the planner never sees these capabilities, and
 * only the kept value is ever written.
 */
export class KeptCapabilityValues {
  /** The kept values of each Homey device, as its last whole-device read declared them. */
  private readonly keptByDevice = new Map<string, readonly CapabilityWrite[]>();
  private readonly sending = new Set<string>();

  constructor(
    private readonly isManaged: (deviceId: string) => boolean,
    private readonly write: (deviceId: string, write: CapabilityWrite) => Promise<unknown>,
  ) {}

  /** A whole-device read of a Homey device, before its views are projected. */
  observeDevice(device: HomeyDeviceLike): void {
    const identified = applyDeviceCompatibilityMetadata(device);
    const kept = getDeviceAdapter(identified).keptCapabilityValues(identified);
    if (kept.length === 0) {
      this.keptByDevice.delete(device.id);
      return;
    }
    this.keptByDevice.set(device.id, kept);
    for (const value of kept) {
      this.observe(device.id, value, identified.capabilitiesObj[value.capabilityId]?.value);
    }
  }

  /** A live report on a Homey device, under the capability Homey reported. */
  observeReport(deviceId: string, capabilityId: string, value: unknown): void {
    const kept = this.keptByDevice.get(deviceId)?.find((entry) => entry.capabilityId === capabilityId);
    if (kept) this.observe(deviceId, kept, value);
  }

  private observe(deviceId: string, kept: CapabilityWrite, reading: unknown): void {
    if (typeof reading !== typeof kept.value || reading === kept.value) return;
    if (!this.isManaged(deviceId)) return;
    const key = `${deviceId}\u0000${kept.capabilityId}`;
    if (this.sending.has(key)) return;
    this.sending.add(key);
    logger.info({
      event: 'kept_capability_value_write', deviceId, capabilityId: kept.capabilityId,
      observedValue: reading, value: kept.value,
    });
    void this.write(deviceId, kept)
      .catch((error: unknown) => {
        logger.warn({
          event: 'kept_capability_value_write_failed', deviceId, capabilityId: kept.capabilityId,
          err: normalizeError(error),
        });
      })
      .finally(() => this.sending.delete(key));
  }
}
