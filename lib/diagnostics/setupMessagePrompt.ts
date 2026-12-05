import type { SettingsPort } from '../ports/homeyRuntime';
import { SETUP_MESSAGE_PENDING } from '../utils/settingsKeys';
import type { InstallAtBoot } from '../utils/settingsKeyList';

/**
 * Once, on the first boot of a new install: mark the first-run message to the
 * developer as unanswered, so the settings UI asks for it. An existing install
 * is never asked. The settings UI decides the market and clears the mark.
 */
export const markSetupMessagePending = (
  installAtBoot: InstallAtBoot,
  settings: Pick<SettingsPort, 'set'>,
): void => {
  if (installAtBoot !== 'new') return;
  settings.set(SETUP_MESSAGE_PENDING, true);
};
