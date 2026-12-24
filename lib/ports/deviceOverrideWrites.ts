/**
 * Hears a write to a device override settings key. The override owner
 * (`DeviceOverridePlanInputs` in `lib/overrides/deviceOverrides.ts`) answers
 * `true` when the temperature the plan uses for that device changed, so the
 * settings handler asks for a rebuild only then.
 */
export type DeviceOverrideWriteListener = {
  noteWritten(key: string): boolean;
};
