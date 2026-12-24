import { readPelsHost } from '../../lib/app/pelsHost';

/**
 * The owner's Simulation mode setting for Main, or undefined until PELS has read
 * it. Not the live status: that also reports simulating while a restarted home
 * waits to take control, which is not the owner's choice.
 */
export function readSimulationMode(homey: Parameters<typeof readPelsHost>[0]): boolean | undefined {
  const host = readPelsHost(homey);
  return host?.capacitySettingsStore?.hasAcceptedScalars() ? host.getCapacityScalars().dryRun : undefined;
}
