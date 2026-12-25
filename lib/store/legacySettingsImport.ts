/**
 * What is left of the one-shot moves out of `homey.settings`: the key list the
 * retired-key cleanup reads.
 *
 * A key list that cannot be read concludes nothing: the caller tries again on
 * a later boot (`notes/persisted-settings-state.md`).
 */
import type { SettingsPort } from '../ports/homeyRuntime';

/**
 * The settings keys that match; `null` when the list itself cannot be read,
 * which concludes nothing. An empty list is an empty store, a fresh install's
 * first boot, which holds no legacy key (`notes/persisted-settings-state.md`).
 */
export const listLegacySettingsKeys = (
  settings: SettingsPort,
  matches: (key: string) => boolean,
): string[] | null => {
  try {
    return settings.getKeys().filter(matches);
  } catch {
    return null;
  }
};
