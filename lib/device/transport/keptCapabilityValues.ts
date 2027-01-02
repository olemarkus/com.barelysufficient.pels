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
 * Homey device. A reading of another value of the same type sends the kept
 * value through the device write service, once per reading: no second write
 * while one is on its way, none for a whole-device read whose reading is dated
 * no later than the last write sent (or is undated after one), and none while
 * Homey reports the device unavailable. A later reading of another value sends
 * it again, and after a failed write so does the next whole-device read: Homey
 * does not report an unchanged value a second time. A missing or malformed
 * reading sends nothing.
 *
 * This is no plan decision: the planner never sees these capabilities, and
 * only the kept value is ever written.
 */
export class KeptCapabilityValues {
  /** The kept values of each Homey device, as its last whole-device read declared them. */
  private readonly keptByDevice = new Map<string, readonly CapabilityWrite[]>();
  private readonly sending = new Set<string>();
  /** When each kept value was last sent, until a reading shows it again or the write fails. */
  private readonly sentAtMs = new Map<string, number>();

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
    if (identified.available === false) return;
    for (const value of kept) {
      const reading = identified.capabilitiesObj[value.capabilityId];
      const key = keyOf(device.id, value);
      if (reading?.value === value.value) this.sentAtMs.delete(key);
      else if (!this.isAnswered(key, reading?.lastUpdated)) this.observe(device.id, value, reading?.value);
    }
  }

  /** Whether a whole-device reading predates the last write sent for it. */
  private isAnswered(key: string, lastUpdated: string | number | Date | null | undefined): boolean {
    const sentAtMs = this.sentAtMs.get(key);
    if (sentAtMs === undefined) return false;
    const readAtMs = lastUpdated === null || lastUpdated === undefined ? Number.NaN : new Date(lastUpdated).getTime();
    return !Number.isFinite(readAtMs) || readAtMs <= sentAtMs;
  }

  /** A live report on a Homey device, under the capability Homey reported. */
  observeReport(deviceId: string, capabilityId: string, value: unknown): void {
    const kept = this.keptByDevice.get(deviceId)?.find((entry) => entry.capabilityId === capabilityId);
    if (kept) this.observe(deviceId, kept, value);
  }

  /** Sends the kept value for a contrary reading. */
  private observe(deviceId: string, kept: CapabilityWrite, reading: unknown): void {
    if (typeof reading !== typeof kept.value || reading === kept.value) return;
    if (!this.isManaged(deviceId)) return;
    const key = keyOf(deviceId, kept);
    if (this.sending.has(key)) return;
    this.sending.add(key);
    this.sentAtMs.set(key, Date.now());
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
        this.sentAtMs.delete(key);
      })
      .finally(() => this.sending.delete(key));
  }
}

const keyOf = (deviceId: string, kept: CapabilityWrite): string => `${deviceId}\u0000${kept.capabilityId}`;
