import { ChargingPhaseTransport } from './chargingPhaseTransport';
import type { EvChargingCurrentPolicy } from './evChargingCurrentLimitSettings';
import type { CapabilityWrite } from './deviceAdapter';
import { CarWakeHost } from './carWakeHost';
import type { EvNoDrawWatch } from './evNoDrawWatch';
import { ChargingCurrentControl } from './chargingCurrentControl';
import { FlowActionCardInventory } from './flowActionCardInventory';
import { HomeBatteryAppActions } from './homeBatteryAppActions';
import { InverterAppActions } from './inverterAppActions';
import { ApplianceAppActions } from './applianceAppActions';
import type { DeviceHomeySdk } from './transport/deviceHomeySdk';
import { HomeyActionAccess } from './transport/homeyActionAccess';
import type { DeviceTransportOptions } from './transport/transportTypes';
import type { TransportSnapshotStore } from './transport/transportSnapshotStore';
import { WriteAnswerTimes } from './transport/writeAnswerTimes';
import type { Logger } from '../utils/types';

/**
 * The owner's Homey API key with the one runner of every app action card
 * (`HomeyActionAccess`), and the owners that run actions on it: the
 * charging-current control, the home-battery action host
 * (`HomeBatteryAppActions`), the inverter one (`InverterAppActions`) and the
 * appliance one (`ApplianceAppActions`), all resolving their cards against one
 * `FlowActionCardInventory`, with the record of how fast Homey answers each
 * device's writes. The device transport builds them once and hands the same
 * ones to its snapshot reads and its writes.
 */
export type HomeyActionOwners = {
  access: HomeyActionAccess;
  /** How fast Homey answers each device's writes, action runs and capability writes alike. */
  answerTimes: WriteAnswerTimes;
  batteryAppActions: HomeBatteryAppActions;
  inverterAppActions: InverterAppActions;
  applianceAppActions: ApplianceAppActions;
  chargingCurrentControl: ChargingCurrentControl;
  createCarWake(watch: EvNoDrawWatch): CarWakeHost;
  createChargingPhaseTransport(
    pause: (deviceId: string) => Promise<void>,
    currentPolicy: (deviceId: string) => EvChargingCurrentPolicy,
    writeCapability: (deviceId: string, write: CapabilityWrite) => Promise<void>,
  ): ChargingPhaseTransport;
};

export const createHomeyActionOwners = (
  deviceSdk: DeviceHomeySdk,
  snapshotStore: TransportSnapshotStore,
  logger: Logger,
  options: Pick<DeviceTransportOptions, 'acceptedFlowWrites' | 'settings' | 'externalPower'>,
): HomeyActionOwners => {
  const answerTimes = new WriteAnswerTimes(Date.now(), () => deviceSdk.getHealth()?.subscriptionState === 'subscribed');
  const access = new HomeyActionAccess(deviceSdk.runtime, logger, answerTimes);
  const cardInventory = new FlowActionCardInventory(logger);
  const batteryAppActions = new HomeBatteryAppActions(
    access,
    cardInventory,
    (deviceId) => snapshotStore.getTrackedRawDevice(deviceId),
    () => snapshotStore.getLatestRawDevices(),
    logger,
  );
  const inverterAppActions = new InverterAppActions(access, cardInventory, snapshotStore.getLastAcceptedRawDevice);
  const applianceAppActions = new ApplianceAppActions(
    access, cardInventory, () => [...snapshotStore.getLastAcceptedRawDevicesById().values()],
  );
  const chargingCurrentControl = new ChargingCurrentControl(
    deviceSdk.runtime.settings, access, cardInventory, logger,
    () => snapshotStore.getLatestRawDevices(),
    () => {
      const health = deviceSdk.getHealth();
      return { connected: health?.subscriptionState === 'subscribed', revision: health?.reconnectCount ?? 0 };
    },
    options.acceptedFlowWrites, options.settings, options.externalPower?.resolveHome,
    (deviceId) => snapshotStore.getSnapshotByDeviceId(deviceId)?.binaryControllable === true,
  );
  return { access, answerTimes, batteryAppActions, inverterAppActions, applianceAppActions, chargingCurrentControl,
    createCarWake: (watch) => new CarWakeHost(watch, access, cardInventory, () => snapshotStore.getLatestRawDevices()),
    createChargingPhaseTransport: (pause, currentPolicy, writeCapability) => new ChargingPhaseTransport(
      snapshotStore, options.settings, access, cardInventory, pause, currentPolicy, writeCapability,
    ),
  };
};
