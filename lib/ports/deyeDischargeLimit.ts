/** Resolved Deye Cloud account and inverter for one battery. */
export type DeyeCloudCredentials = {
  region: 'eu' | 'am' | 'india';
  appId: string;
  appSecret: string;
  email: string;
  passwordHash: string;
  deviceSn: string;
};

export type DeyeWriteResult = { kind: 'submitted'; orderId: string } | { kind: 'authorization_rejected' };

/** Discharge-limit operations for one resolved inverter. */
export type DeyeDischargeLimitPort = {
  readLimit(credentials: DeyeCloudCredentials): Promise<number>;
  /** Resolve access before persisting a claim; the returned operation submits the write. */
  prepareLimitWrite(credentials: DeyeCloudCredentials, amps: number): Promise<() => Promise<DeyeWriteResult>>;
  readOrder(credentials: DeyeCloudCredentials, id: string): Promise<'pending' | 'failed' | 'succeeded'>;
};
