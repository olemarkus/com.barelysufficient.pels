import type { ComponentChildren } from 'preact';
import { layoutMeter, type MeterReading } from '../../../../../shared-domain/src/meterLayout.ts';

/**
 * A reading and its limit on one line, with the meter that draws them underneath.
 * `figure` leads the reading at display size.
 */
export const MeterFigure = ({ figure, reading, limit, children }: {
  figure?: string;
  reading: string;
  limit: string | null;
  children: ComponentChildren;
}) => (
  <div class="pels-meter-figure">
    <div class="pels-meter-figure__caption">
      <span>
        {figure !== undefined && <><span class="pels-meter-figure__value">{figure}</span>{' '}</>}
        {reading}
      </span>
      {limit !== null && <span class="pels-meter-figure__limit">{limit}</span>}
    </div>
    {children}
  </div>
);

/**
 * A bar for one figure against its limit, marked by a tick. The figures are
 * printed beside the bar, so it is hidden from screen readers.
 */
export const Meter = (reading: MeterReading) => {
  const layout = layoutMeter(reading);
  if (layout === null) return null;
  return (
    <div class="pels-meter-track" data-size={reading.thin ? 'thin' : undefined} aria-hidden="true">
      {layout.projected !== null && (
        <span class="pels-meter-track__fill" data-tone="projected" style={{ width: layout.projected }} />
      )}
      {layout.critical !== null && (
        <span class="pels-meter-track__fill" data-tone="critical" style={{ width: layout.critical }} />
      )}
      <span class="pels-meter-track__fill" style={{ width: layout.fill }} />
      {layout.limit !== null && <span class="pels-meter-track__marker" style={{ left: layout.limit }} />}
    </div>
  );
};
