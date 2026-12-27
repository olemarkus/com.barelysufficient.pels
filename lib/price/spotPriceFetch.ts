import { getDebugEmitter } from '../logging/logger';
import { httpRequest } from '../utils/httpRequest';

const emitPriceDebug = getDebugEmitter('price', 'price');

// A Norwegian day has at most 100 quarter-hour rows.
const MAX_RESPONSE_BYTES = 128 * 1024;

export type SpotPriceEntry = {
  startsAt: string;
  spotPriceExVat: number;
  currency: string;
};

export const fetchSpotPricesForDate = async (
  date: Date,
  priceArea: string,
  errorLog?: (...args: unknown[]) => void,
): Promise<SpotPriceEntry[]> => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  const url = `https://www.hvakosterstrommen.no/api/v1/prices/${year}/${month}-${day}_${priceArea}.json`;

  emitPriceDebug({ event: 'spot_price_fetch_started', url, priceArea });

  try {
    const response = await httpRequest(url, {
      headers: { Accept: 'application/json' },
      rejectRedirects: true,
      signal: AbortSignal.timeout(10_000),
      maxBodyBytes: MAX_RESPONSE_BYTES,
    });
    if (response.status === 404) {
      emitPriceDebug({ event: 'spot_price_fetch_no_data', date: `${year}-${month}-${day}` });
      return [];
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    const data = await response.json();

    if (!Array.isArray(data)) {
      errorLog?.('Spot prices: Unexpected response format');
      return [];
    }

    return data.map((entry: Record<string, unknown>) => ({
      startsAt: entry.time_start as string,
      spotPriceExVat: (entry.NOK_per_kWh as number) * 100,
      currency: 'NOK',
    }));
  } catch (error: unknown) {
    errorLog?.(`Spot prices: Failed to fetch prices for ${year}-${month}-${day}`, error);
    return [];
  }
};
