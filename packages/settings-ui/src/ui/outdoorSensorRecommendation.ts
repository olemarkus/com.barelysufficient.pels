import type { WeatherAdvisorReadout } from '../../../contracts/src/weatherAdvisorTypes.ts';
import { SETTINGS_UI_WEATHER_ADVISOR_READOUT_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { callApi } from './homey.ts';
import { logSettingsError } from './logging.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';
import { asReadoutPayload } from './weatherInsight.ts';

/**
 * The outdoor temperature device weather insight reads, when Homey no longer
 * has it. History stops until the owner chooses another device, and nothing
 * else tells an owner who set weather insight up once and walked away.
 */
let removedDeviceId: string | null = null;
let readStatus: 'loading' | 'resolved' | 'unavailable' = 'loading';
let readGeneration = 0;

export const readOutdoorSensorRecommendationStatus = () => readStatus;

/** Reads the weather readout the Weather page shows. A failed read offers no card until a read succeeds. */
export const loadOutdoorSensorFacts = async (): Promise<void> => {
  const generation = ++readGeneration;
  try {
    const read = await callApi<WeatherAdvisorReadout>('GET', SETTINGS_UI_WEATHER_ADVISOR_READOUT_PATH);
    if (generation !== readGeneration) return;
    const payload = asReadoutPayload(read);
    readStatus = 'resolved';
    removedDeviceId = payload?.outdoorReading.status === 'removed' ? payload.settings.outdoorDeviceId : null;
  } catch (error) {
    if (generation !== readGeneration) return;
    readStatus = 'unavailable';
    await logSettingsError('Failed to read the outdoor device for recommendations', error, 'setup recommendations');
  }
};

/** One card per removed device: dismissing it hides that device, and a later removal shows again. */
export const resolveOutdoorSensorRecommendations = (deviceId: string | null): SetupRecommendation[] => (
  deviceId === null ? [] : [{
    id: `outdoor-sensor-removed:${encodeURIComponent(deviceId)}`,
    version: 1,
    category: 'recommendation',
    title: 'Outdoor temperature device removed',
    body: 'Homey no longer has the device PELS reads the outdoor temperature from, '
      + 'so weather insight has stopped learning. Choose another outdoor temperature device.',
    actionLabel: 'Choose device',
    target: { kind: 'panel', panelId: 'weather' },
  }]
);

export const readOutdoorSensorRecommendations = (): SetupRecommendation[] => (
  resolveOutdoorSensorRecommendations(readStatus === 'resolved' ? removedDeviceId : null)
);
