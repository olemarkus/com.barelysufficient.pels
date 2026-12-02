/** The Deye Cloud connection for Main's EV Smart tasks. Credentials are write-only. */
export type DeyeDischargeHoldSetup = {
  region: 'eu' | 'am' | 'india';
  email: string;
  password: string;
  appId: string;
  appSecret: string;
  deviceSn: string;
  acknowledgeRisk: true;
};

type DeyeConnectionStatus = {
  enabled: boolean;
  offered: true;
  connection: 'connected';
  region: DeyeDischargeHoldSetup['region'];
  deviceSn: string;
};

export type DeyeDischargeHoldStatus =
  | { connection: 'none'; enabled: false; offered: boolean; state: 'disabled' | 'unavailable' }
  | (DeyeConnectionStatus & { state: 'disabled' | 'ready' | 'hold_failed' | 'unavailable' })
  | (DeyeConnectionStatus & {
    state: 'pending' | 'held' | 'recovery_required';
    originalLimitA: number;
    orderId?: string;
  });
