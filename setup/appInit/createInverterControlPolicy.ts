import { InverterCurtailmentSettings } from '../../lib/solar/inverterCurtailmentSettings';
import type { InverterControlPolicy } from '../../lib/ports/inverterControl';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';

/** The solar owner's settings policy for this app lifetime. */
export const createInverterControlPolicy = (settings: SettingsPort): InverterControlPolicy => (
  new InverterCurtailmentSettings(settings)
);
