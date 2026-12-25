/**
 * One home's mode read, owned by its mode catalog (`lib/home/homeModeCatalog.ts`):
 * the active operating mode and the mode-to-device target map. Both answer the
 * catalog's last good snapshot.
 */
export type HomeModeRead = {
  getOperatingMode(): string;
  getModeDeviceTargets(): Record<string, Record<string, number>>;
};
