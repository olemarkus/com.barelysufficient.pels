/** Battery-side scheduling with device observations and published import/feed-in quotes. */
export type BatteryChargeDeadline =
  | { kind: 'once'; atMs: number }
  | { kind: 'daily'; localTime: string };

export type BatteryPriceScheduleConfig = {
  chargeTarget?: { percent: number; readyBy: BatteryChargeDeadline };
  trade?: { maximumOutputKW: number };
};

export type BatteryPriceScheduleState =
  | 'off' | 'waiting_for_control' | 'waiting_for_battery' | 'waiting_for_prices'
  | 'waiting_for_unit' | 'charge_not_supported' | 'trade_not_supported'
  | 'holding' | 'following_home' | 'charging_for_target' | 'charging_for_trade' | 'discharging_for_trade';

export type BatteryPriceScheduleRead = {
  state: BatteryPriceScheduleState;
  canCharge: boolean;
  canTrade: boolean;
  followsHome: boolean;
  /** Omitted when there is no authority to command. Zero is a managed hold. */
  command?: { setpointW: number; validUntilMs: number; trade?: BatteryTradeAuthorization; bound?: BatteryEnergyBound };
};

/** A committed buy or sale carries its economic identity through the serialized storage command. */
export type BatteryTradeAuthorization = {
  cycle: string;
  sellAtMs: number;
  sellEndsAtMs: number;
  buyUnitCost: number;
  /** On a purchase, the maximum gross AC input the matched sale could use. */
  maximumPurchaseWh?: number;
  efficiency: number;
};

/** Maximum AC energy this *reported* state of charge can still fund in the chosen direction. */
export type BatteryEnergyBound = {
  levelObservedAtMs: number; levelPercent: number; signedW: number; powerObservedAtMs: number; availableWh: number;
};
