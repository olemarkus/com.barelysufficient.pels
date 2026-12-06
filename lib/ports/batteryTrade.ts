import type { BatteryTradeAuthorization } from '../../packages/contracts/src/batteryPriceSchedule';
import type { HomeBatteryLevelObservation, HomeBatteryPowerObservation } from '../../packages/contracts/src/types';

export type BatteryTradeBalance = BatteryTradeAuthorization & {
  protectedLevel: number; remainingWh: number; saleUntilMs: number; saleW: number;
};
export type BatteryTrade = {
  purchases: {
    availableWh(id: string, cycle: string, limitWh: number, watts: number, now: number): number;
    reserve(id: string, cycle: string, limitWh: number, watts: number, until: number, now: number): boolean;
  };
  scheduleIsCurrent(id: string, authority: string): boolean;
  read(id: string): BatteryTradeBalance | 'unavailable' | undefined;
  mayHaveLiveLease(id: string, direction: number, nowMs: number): boolean;
  resetBuy(id: string): void;
  reserveDeviceEnergy(id: string, bound: import('../../packages/contracts/src/batteryPriceSchedule').BatteryEnergyBound,
    setpointW: number, untilMs: number, nowMs: number): number | undefined;
  noteBuy(id: string, auth: BatteryTradeAuthorization, untilMs: number, power: HomeBatteryPowerObservation,
    level: HomeBatteryLevelObservation, nowMs: number): void;
  observe(id: string, power: HomeBatteryPowerObservation, level: HomeBatteryLevelObservation,
    capacityKWh: number, nowMs: number): void;
  reserveSale(id: string, auth: BatteryTradeAuthorization, watts: number, untilMs: number, nowMs: number): boolean;
};
