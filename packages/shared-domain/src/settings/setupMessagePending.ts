/**
 * The `setup_message_pending` setting: a new install has not yet answered the
 * first-run question that asks the owner to tell the developer what they want
 * PELS to do, or to skip it.
 *
 * The runtime writes `true` once, on the first boot of a new install
 * (`lib/diagnostics/setupMessagePrompt.ts`). The settings UI asks while it is
 * `true` and the hub is outside Norway, and writes `false` on Send or Skip.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */

/** Read policy: pending only when explicitly `true`; absence is an install that was never asked. */
export const readSetupMessagePending = (raw: unknown): boolean => raw === true;
