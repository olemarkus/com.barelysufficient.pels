import type { BatteryPriceScheduleRead } from '../../../contracts/src/batteryPriceSchedule.ts';

export const batteryPriceScheduleText: Record<BatteryPriceScheduleRead['state'], string> = {
  off: 'Battery price scheduling is off.',
  holding: 'The plan keeps the battery idle.',
  following_home: 'The plan lets the battery follow demand in the home.',
  waiting_for_control: 'Waiting for battery control.',
  waiting_for_battery: 'Waiting for battery readings.',
  waiting_for_prices: 'Waiting for electricity prices.',
  waiting_for_unit: 'Review the new electricity price unit and save.',
  charge_not_supported: 'This battery app cannot confirm when forced charging will end.',
  trade_not_supported: 'This battery app needs timed charging and discharging to trade.',
  charging_for_target: 'Scheduled to charge toward your target.',
  charging_for_trade: 'Scheduled to charge for a higher-priced period.',
  discharging_for_trade: 'Scheduled to discharge energy stored for this period.',
};
