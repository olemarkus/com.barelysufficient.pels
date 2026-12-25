import { AlertsTimeline } from '../../lib/alerts/alertsTimeline';
import type { DeferredObjectiveEndedBus } from '../../lib/objectives/deferredObjectives/endedEventBus';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { TimerRegistry } from '../../lib/utils/timerRegistry';

/**
 * The app's one Alerts list, already following smart-task endings. The other
 * decisions it hears are handed to it where their owners are built: the
 * contest record (`createSteppedStores`), each home's capacity guard
 * (`createHomeCapacityGuard`) and Main's meter-silence notice
 * (`installMainMeterSilenceNotice`).
 */
export const createAlertsTimeline = (
  settings: SettingsPort,
  timers: TimerRegistry,
  endedBus: DeferredObjectiveEndedBus,
): AlertsTimeline => {
  const timeline = new AlertsTimeline(settings, timers);
  timeline.followSmartTaskEndings(endedBus);
  return timeline;
};
