import type { createWeatherCollector } from './createWeatherCollector';

// Keep startup and settings-driven reloads synchronous. The literal path also
// lets the build retain this module when pruning unreachable files.
export const loadWeatherCollectorFactory = (): typeof createWeatherCollector => {
  const factory = require('./createWeatherCollector') as typeof import('./createWeatherCollector');
  return factory.createWeatherCollector;
};
