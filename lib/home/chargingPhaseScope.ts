import type { ChargingPhaseSource } from '../ports/chargingPhases';
import type { HomeMembershipPort } from './membership';
import { isSettledMainHomeMember } from './wholeHomeDeviceListing';

/** Main owns phase control. Keep moved devices readable so their original setting can be returned. */
export class MainHomeChargingPhaseSource implements ChargingPhaseSource {
  constructor(
    private readonly source: ChargingPhaseSource, private readonly membership: HomeMembershipPort,
    private readonly usesMeteredControl: () => boolean = () => true,
  ) {}

  readDevices(): ReturnType<ChargingPhaseSource['readDevices']> {
    const metered = this.usesMeteredControl();
    return this.source.readDevices().map((device) => ({
      ...device,
      controlEnabled: metered && device.controlEnabled && isSettledMainHomeMember(this.membership, device.deviceId),
    }));
  }

  envelopes(device: Parameters<ChargingPhaseSource['envelopes']>[0]): ReturnType<ChargingPhaseSource['envelopes']> {
    return this.source.envelopes(device);
  }

  observedPoint(
    ...args: Parameters<ChargingPhaseSource['observedPoint']>
  ): ReturnType<ChargingPhaseSource['observedPoint']> {
    return this.source.observedPoint(...args);
  }

  isSimulation(): boolean { return this.source.isSimulation(); }

  releasePlanningEnvelope(deviceId: string, forceSinglePhase: boolean): void {
    this.source.releasePlanningEnvelope(deviceId, forceSinglePhase);
  }
}
