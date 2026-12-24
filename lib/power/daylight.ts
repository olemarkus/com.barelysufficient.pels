const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;
const J2000_MS = Date.UTC(2000, 0, 1, 12);

/**
 * Whether the sun is above the horizon, from the standard low-precision solar
 * position (accurate to a small fraction of a degree, a minute or two at sunset).
 */
export function isSunUp(at: { latitude: number; longitude: number }, nowMs: number): boolean {
  const days = (nowMs - J2000_MS) / DAY_MS;
  const anomaly = (357.529 + 0.98560028 * days) * RAD;
  const meanLongitude = 280.459 + 0.98564736 * days;
  const ecliptic = (meanLongitude + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * RAD;
  const tilt = 23.439 * RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  const rightAscension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic));
  const siderealDeg = 280.46061837 + 360.98564736629 * days + at.longitude;
  const hourAngle = siderealDeg * RAD - rightAscension;
  const latitude = at.latitude * RAD;
  return Math.sin(latitude) * Math.sin(declination)
    + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle) > 0;
}
