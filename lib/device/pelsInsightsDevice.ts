const INSIGHTS_DRIVER = ':pels_insights';

/** PELS's own device in Homey. It shows what PELS reads, so it is never a meter or a device to manage. */
export const isPelsInsightsDevice = (device: { driverId: string }): boolean => (
  device.driverId.endsWith(INSIGHTS_DRIVER)
);
