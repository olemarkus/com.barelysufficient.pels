import type { BatteryEfficiencyLearner } from '../battery/batteryEfficiencyLearner';
import type { DeviceControlSettings } from '../device/deviceControlSettings';
import type { PowerCalibrationStore } from '../device/devicePowerCalibrationStore';
import type { EvCarOfferLimitStore } from '../device/evCarOfferLimitStore';
import type { FlowBackedDeviceState } from '../device/flowBackedDeviceState';
import { createAreaProfilesHolder } from '../home/homeDataHolders';
import { createSmartTaskDataHolder } from '../objectives/deferredObjectives/smartTaskDataHolder';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { HomeTrackerPersistence } from '../power/homeTrackerPersistence';
import { createScheduleDataHolder } from '../schedules/scheduleDataHolder';
import { createLateDataHolder } from './lateDataHolder';
import { createSettingsDataHolders } from './settingsDataHolders';

type UnnamedHolder = Omit<DeviceDataHolder, 'name'>;

/** The running app's owners of per-device data. */
export type DeviceDataOwners = Parameters<typeof createSmartTaskDataHolder>[0] & {
  readonly homey: { readonly settings: SettingsPort };
  readonly deviceControlSettings: DeviceControlSettings;
  readonly flowBacked: Pick<FlowBackedDeviceState, 'dataHolders'>;
  readonly mainTracker: Pick<HomeTrackerPersistence, 'deviceProfiles'>;
  /** Built while the app starts. */
  readonly capacityGuard?: { readonly phaseLearner: { readonly dataHolder: UnnamedHolder } };
};

/** The meter areas' control loops. */
type RunningAreas = NonNullable<ReturnType<Parameters<typeof createAreaProfilesHolder>[1]>>
  & { reloadModeCatalogs(): void };

/** The learning stores that open with the userdata database and close with it. */
export type OpenLearningStores = {
  readonly powerCalibration?: Pick<PowerCalibrationStore, 'dataHolder'>;
  readonly ev?: {
    readonly carLink: { readonly dataHolder: UnnamedHolder };
    readonly offerLimits: Pick<EvCarOfferLimitStore, 'dataHolder'>;
  };
};

/**
 * Everything PELS holds for a device, in the order it is cleared: its Smart
 * task and schedules first, so neither writes for it again, then what the
 * owner set, then what PELS has learned.
 */
export const createDeviceDataHolders = (
  app: DeviceDataOwners,
  mainModes: { reload(): void },
  getAreas: () => RunningAreas | undefined,
  batteryEfficiency: Pick<BatteryEfficiencyLearner, 'dataHolder'>,
  getScheduleService: Parameters<typeof createScheduleDataHolder>[0],
  getLearningStores: () => OpenLearningStores,
): readonly DeviceDataHolder[] => {
  const { settings } = app.homey;
  return [
    createSmartTaskDataHolder(app),
    createScheduleDataHolder(getScheduleService, settings),
    ...createSettingsDataHolders(settings, app.deviceControlSettings, () => {
      mainModes.reload();
      getAreas()?.reloadModeCatalogs();
    }),
    ...app.flowBacked.dataHolders,
    createLateDataHolder('power_calibration_devices', () => getLearningStores().powerCalibration?.dataHolder),
    createLateDataHolder('ev_car_link_state', () => getLearningStores().ev?.carLink.dataHolder),
    createLateDataHolder('ev_car_offer_limits', () => getLearningStores().ev?.offerLimits.dataHolder),
    createLateDataHolder('device_phase_learning', () => app.capacityGuard?.phaseLearner.dataHolder),
    batteryEfficiency.dataHolder,
    app.mainTracker.deviceProfiles,
    createAreaProfilesHolder(settings, getAreas),
  ];
};
