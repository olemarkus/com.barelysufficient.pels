import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';

const formatSampleTime = (atMs: number): string => (
  new Date(atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
);

export const formatMeterReading = (kw: number, atMs: number): string => (
  `${Number(kw.toFixed(2))} kW · Updated ${formatSampleTime(atMs)}`
);

const MAIN_FUSE_OFFER = 'Optional. Set your main fuse to protect each phase. '
  + 'One phase can overload even when solar on another offsets its draw.';

export const formatOptionalMainFuseDetail = (load: SettingsUiPhaseLoad, nowMs: number): string => {
  if (load.state !== 'none' || load.measuredCurrent === undefined) return MAIN_FUSE_OFFER;
  const sample = load.measuredCurrent;
  const ageMs = nowMs - sample.atMs;
  if (ageMs < 0 || ageMs > 30_000) return MAIN_FUSE_OFFER;
  const amps = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(sample.amps);
  return `${MAIN_FUSE_OFFER} Your meter reports three phases. Confirm your connection type. `
    + `At ${formatSampleTime(sample.atMs)}, ${sample.phase} had the highest measured current (${amps} A).`;
};
