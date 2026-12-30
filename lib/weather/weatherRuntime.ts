import { getLogger } from '../logging/logger';
import type { DailyTemperatures } from '../ports/dailyTemperature';
import type { SettingsPort } from '../ports/homeyRuntime';
import { resolveDailyTemperatures } from './dailyTemperatures';
import type { WeatherCollector } from './weatherCollector';
import { buildWeatherAdvisorSettings } from './weatherSettings';

const logger = getLogger('weather');

/** Owns the process's collector once weather collection or a history read needs it. */
export class WeatherRuntime {
  private collector?: WeatherCollector;
  private disposed = false;

  constructor(
    private readonly settings: SettingsPort,
    private readonly createCollector: () => WeatherCollector,
  ) {}

  start(): (() => void) | undefined {
    if (this.disposed) return undefined;
    const settings = buildWeatherAdvisorSettings({ settings: this.settings });
    const { enabled, outdoorDeviceId } = settings;
    if (!enabled || !outdoorDeviceId) {
      logger.info({ event: 'weather_collector_disabled', enabled });
      return undefined;
    }
    return this.requireCollector().start(settings);
  }

  isAdvisorEnabled(): boolean {
    return !this.disposed && buildWeatherAdvisorSettings({ settings: this.settings }).enabled;
  }

  getCurrentOutdoorTemperatureC(): number | undefined {
    return this.collector?.getCurrentOutdoorTemperatureC();
  }

  /** `undefined` while nothing collects: a history nobody extends says nothing about the coming days. */
  readDailyTemperatures(): DailyTemperatures | undefined {
    return this.collector?.isRunning() ? resolveDailyTemperatures(this.collector.getHistoryStateSnapshot()) : undefined;
  }

  requireCollector(): WeatherCollector {
    if (this.disposed) throw new Error('Budget history is unavailable during startup');
    this.collector ??= this.createCollector();
    return this.collector;
  }

  /** Prevent on-demand construction once app teardown begins. */
  dispose(): void {
    this.disposed = true;
  }
}
