import type { HubCoordinatesResult } from '../solar/pvForecastStore';

export async function readReportCountryCode(
  readCoordinates: () => Promise<HubCoordinatesResult>,
): Promise<string | undefined> {
  try {
    const location = await readCoordinates();
    if (location.kind !== 'resolved') return undefined;
    const { latitude, longitude } = location.coordinates;
    const { iso1A2Code } = await import('@rapideditor/country-coder');
    return iso1A2Code([longitude, latitude], { level: 'territory' }) ?? undefined;
  } catch {
    // Missing location evidence must not prevent a daily report.
    return undefined;
  }
}
