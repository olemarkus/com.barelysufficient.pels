import {
  loadOutdoorSensorFacts,
  readOutdoorSensorRecommendations,
  readOutdoorSensorRecommendationStatus,
} from '../src/ui/outdoorSensorRecommendation.ts';
import { callApi } from '../src/ui/homey.ts';

vi.mock('../src/ui/homey.ts', () => ({ callApi: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn(async () => undefined) }));

const readout = (outdoorReading: unknown, outdoorDeviceId: string | null = 'outdoor-1') => ({
  kind: 'readout',
  payload: {
    state: 'learning',
    outlookDateKey: '2026-12-14',
    settings: { outdoorDeviceId, outdoorDeviceName: null },
    outdoorReading,
  },
});

describe('outdoor sensor recommendation', () => {
  it('asks for another outdoor device when Homey no longer has the configured one', async () => {
    vi.mocked(callApi).mockResolvedValueOnce(readout({ status: 'removed' }));
    await loadOutdoorSensorFacts();
    expect(readOutdoorSensorRecommendationStatus()).toBe('resolved');
    expect(readOutdoorSensorRecommendations()).toEqual([expect.objectContaining({
      id: 'outdoor-sensor-removed:outdoor-1',
      title: 'Outdoor temperature device removed',
      target: { kind: 'panel', panelId: 'weather' },
    })]);
  });

  it('stays away while the device reads, or only fails to read for now', async () => {
    vi.mocked(callApi).mockResolvedValueOnce(readout({ status: 'reading', tempC: 2 }));
    await loadOutdoorSensorFacts();
    expect(readOutdoorSensorRecommendations()).toEqual([]);

    vi.mocked(callApi).mockResolvedValueOnce(readout({ status: 'unreadable' }));
    await loadOutdoorSensorFacts();
    expect(readOutdoorSensorRecommendations()).toEqual([]);
  });

  it('stays away when weather insight is off', async () => {
    vi.mocked(callApi).mockResolvedValueOnce({ kind: 'inactive' });
    await loadOutdoorSensorFacts();
    expect(readOutdoorSensorRecommendationStatus()).toBe('resolved');
    expect(readOutdoorSensorRecommendations()).toEqual([]);
  });

  it('reports a failed read as unavailable and offers nothing from it', async () => {
    vi.mocked(callApi).mockRejectedValueOnce(new Error('offline'));
    await loadOutdoorSensorFacts();
    expect(readOutdoorSensorRecommendationStatus()).toBe('unavailable');
    expect(readOutdoorSensorRecommendations()).toEqual([]);
  });
});
