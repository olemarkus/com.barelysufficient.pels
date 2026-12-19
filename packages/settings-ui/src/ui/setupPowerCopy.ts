import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';

const formatSampleTime = (atMs: number): string => (
  new Date(atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
);

export const formatMeterReading = (kw: number, atMs: number): string => (
  `${Number(kw.toFixed(2))} kW · Updated ${formatSampleTime(atMs)}`
);

/** The market's optional Main fuse offer, with the meter's highest phase current while that reading is fresh. */
export const formatOptionalMainFuseDetail = (offer: string, load: SettingsUiPhaseLoad, nowMs: number): string => {
  if (load.state !== 'none' || load.measuredCurrent === undefined) return offer;
  const sample = load.measuredCurrent;
  const ageMs = nowMs - sample.atMs;
  if (ageMs < 0 || ageMs > 30_000) return offer;
  const amps = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(sample.amps);
  return `${offer} Your meter reports three phases. Confirm your connection type. `
    + `At ${formatSampleTime(sample.atMs)}, ${sample.phase} had the highest measured current (${amps} A).`;
};
