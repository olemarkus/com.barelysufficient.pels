import { describe, expect, it, vi } from 'vitest';
import { BackgroundTasksController } from '../../setup/backgroundTasksController';
import { TeardownRegistry } from '../../lib/utils/teardownRegistry';
import { partialDouble } from '../helpers/partialDouble';
import type { AppContext } from '../../lib/app/appContext';
import type { WeatherCollector } from '../../lib/weather/weatherCollector';
import { WeatherRuntime } from '../../lib/weather/weatherRuntime';
import { WEATHER_ADVISOR_SETTINGS } from '../../lib/utils/settingsKeys';
import type { AppMemoryUsageSampler } from '../../lib/diagnostics/appMemoryFootprint';
import { MockSettings } from '../mocks/homey';

/**
 * `WeatherCollector.start()` returns `() => this.stop()` — a closure over the
 * SAME instance, not over that run's resources. A controller that starts the
 * replacement before stopping the predecessor therefore tears down the run it
 * just began, and the collector stays dead for the rest of the process.
 */
const buildCollectorDouble = (): { collector: WeatherCollector; isRunning: () => boolean } => {
  let running = false;
  const stop = (): void => { running = false; };
  const collector = partialDouble<WeatherCollector>({
    start: () => {
      stop();
      running = true;
      return stop;
    },
  });
  return { collector, isRunning: () => running };
};

const buildController = (teardown: TeardownRegistry): BackgroundTasksController => (
  new BackgroundTasksController(
    partialDouble<AppContext>({}), teardown, partialDouble<AppMemoryUsageSampler>({}),
  )
);

describe('BackgroundTasksController teardown ordering', () => {
  it('creates weather collection on live enable and stops it on disable', () => {
    const controller = buildController(new TeardownRegistry());
    const settings = new MockSettings();
    const { collector, isRunning } = buildCollectorDouble();
    const createCollector = vi.fn(() => collector);
    const weather = new WeatherRuntime(settings, createCollector);

    controller.startWeatherCollector(weather);
    expect(weather.getCurrentOutdoorTemperatureC()).toBeUndefined();
    expect(createCollector).not.toHaveBeenCalled();

    settings.set(WEATHER_ADVISOR_SETTINGS, { enabled: true });
    controller.startWeatherCollector(weather);
    expect(createCollector).not.toHaveBeenCalled();

    settings.set(WEATHER_ADVISOR_SETTINGS, { enabled: true, outdoorDeviceId: 'outdoor' });
    controller.startWeatherCollector(weather);
    controller.startWeatherCollector(weather);
    expect(isRunning()).toBe(true);
    expect(createCollector).toHaveBeenCalledOnce();

    settings.set(WEATHER_ADVISOR_SETTINGS, { enabled: false });
    controller.startWeatherCollector(weather);
    expect(isRunning()).toBe(false);

    weather.dispose();
    expect(() => weather.requireCollector()).toThrow('Budget history is unavailable during startup');
  });

  it('leaves the weather collector RUNNING after a restart with the same instance', () => {
    const teardown = new TeardownRegistry();
    const controller = buildController(teardown);
    const { collector, isRunning } = buildCollectorDouble();

    controller.startWeatherCollector(collector);
    expect(isRunning()).toBe(true);

    // The reload path (`AppRuntimeApi.reloadWeatherCollector`) hands back the
    // same collector object on every weather-settings change.
    controller.startWeatherCollector(collector);
    expect(isRunning()).toBe(true);

    controller.startWeatherCollector(collector);
    expect(isRunning()).toBe(true);
  });

  it('stops the collector on teardown', () => {
    const teardown = new TeardownRegistry();
    const controller = buildController(teardown);
    const { collector, isRunning } = buildCollectorDouble();

    controller.startWeatherCollector(collector);
    controller.stopAll();
    expect(isRunning()).toBe(false);
  });

  it('holds nothing when there is no collector, and still stops a previous one', () => {
    const teardown = new TeardownRegistry();
    const controller = buildController(teardown);
    const { collector, isRunning } = buildCollectorDouble();

    controller.startWeatherCollector(collector);
    controller.startWeatherCollector(undefined);
    expect(isRunning()).toBe(false);
    expect(teardown.has('weatherCollector')).toBe(false);
  });

  it('stopAll is idempotent', () => {
    const teardown = new TeardownRegistry();
    const controller = buildController(teardown);
    const stop = vi.fn();
    teardown.register('perfLog', stop);

    controller.stopAll();
    controller.stopAll();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
