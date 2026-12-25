// Conservative-high bootstrap kWh-per-percent for EV SoC objectives without a
// learned profile yet, read by the energy resolution
// (`profileEnergyResolution.ts`). Over-booking
// is harmless (the device stops at target SoC) but under-booking risks
// missing the deadline; ~100 kWh covers the upper end of consumer EVs.
export const BOOTSTRAP_EV_SOC_KWH_PER_PERCENT = 1.0;
