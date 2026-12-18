const HOUR_MS = 60 * 60 * 1000;

export type DeliveryWindow = {
  startsAtMs: number;
  endsAtMs: number;
};

/** A covered span of physical draw. Known zero is a valid observation. */
export type DeviceDeliveryInterval = DeliveryWindow & { drawKw: number; creditable: boolean };
export type TaskDeliveryIntervals = ReadonlyMap<string, DeviceDeliveryInterval & {
  /** The accepted subspan for each energy goal on the device. */
  credits?: ReadonlyMap<string, DeviceDeliveryInterval>;
}>;
export type DeviceDeliveryIntervals = ReadonlyMap<string, DeviceDeliveryInterval>;

export const deliveryCreditKey = (deadlineAtMs: number, goalId: string | undefined): string => (
  JSON.stringify([deadlineAtMs, goalId])
);

export type DeviceDraw = { id: string; currentDrawKw: number };
export type DrawCoverageReader = (deviceId: string, sinceMs: number) => boolean;

type Anchor = { atMs: number; drawKw: number; direct: boolean };

/** Integrate each device's covered readings once for all progress consumers. */
export class DeviceDelivery {
  private readonly anchors = new Map<string, Anchor>();

  constructor(
    private readonly coversDrawSince: DrawCoverageReader,
    private readonly allowsMeteredDraw: () => boolean = () => false,
  ) {}

  observe(devices: readonly DeviceDraw[], nowMs: number): DeviceDeliveryIntervals {
    const intervals = new Map<string, DeviceDeliveryInterval>();
    const seen = new Set<string>();
    for (const { id, currentDrawKw } of devices) {
      seen.add(id);
      const direct = this.coversDrawSince(id, nowMs);
      if (!direct && !this.allowsMeteredDraw()) {
        this.anchors.delete(id);
        continue;
      }
      const previous = this.anchors.get(id);
      if (previous && nowMs <= previous.atMs) continue;
      const interval = this.heldInterval(id, nowMs);
      if (interval) intervals.set(id, interval);
      this.anchors.set(id, { atMs: nowMs, drawKw: currentDrawKw, direct });
    }
    for (const id of this.anchors.keys()) {
      if (seen.has(id)) continue;
      const interval = this.heldInterval(id, nowMs);
      if (interval) intervals.set(id, interval);
      this.anchors.delete(id);
    }
    return intervals;
  }

  /** A closing history run may end between lifecycle ticks. Leave the anchor for other consumers. */
  heldInterval(deviceId: string, endsAtMs: number): DeviceDeliveryInterval | undefined {
    const anchor = this.anchors.get(deviceId);
    if (!anchor || endsAtMs <= anchor.atMs) return undefined;
    const creditable = anchor.direct && this.coversDrawSince(deviceId, anchor.atMs);
    if (!creditable && !this.allowsMeteredDraw()) return undefined;
    return { startsAtMs: anchor.atMs, endsAtMs, drawKw: anchor.drawKw, creditable };
  }

  clearCoverage(): void {
    this.anchors.clear();
  }
}

/** Clip an interval to an individual goal or history run's window. */
export function clipDeviceDelivery(
  interval: DeviceDeliveryInterval,
  window: DeliveryWindow,
): DeviceDeliveryInterval | undefined {
  const startsAtMs = Math.max(interval.startsAtMs, window.startsAtMs);
  const endsAtMs = Math.min(interval.endsAtMs, window.endsAtMs);
  return startsAtMs < endsAtMs ? { ...interval, startsAtMs, endsAtMs } : undefined;
}

export const deliveredEnergyKWh = (
  interval: DeviceDeliveryInterval, window: DeliveryWindow = interval,
): number => interval.drawKw * ((window.endsAtMs - window.startsAtMs) / HOUR_MS);
