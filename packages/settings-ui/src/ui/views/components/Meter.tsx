import type { ComponentChildren } from 'preact';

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
 * A bar for one figure against its limit, marked by a tick. `projected` draws
 * where the figure is heading behind it. `alarming` turns what is past the limit
 * red; a calm meter stays one colour past it. The figures are printed beside the
 * bar, so it is hidden from screen readers.
 */
export const Meter = ({ value, limit, projected = value, thin = false, alarming = false }: {
  value: number;
  limit: number;
  projected?: number;
  thin?: boolean;
  alarming?: boolean;
}) => {
  const furthest = Math.max(value, projected);
  // Room to the right of the tick, so the limit never looks like the end of the bar.
  const scale = Math.max(limit * (thin ? 1 : 1.2), furthest * (thin ? 1 : 1.05));
  if (scale <= 0) return null;
  const width = (amount: number): string => `${Math.max(0, Math.min(100, (amount / scale) * 100))}%`;
  const past = alarming && value > limit;
  return (
    <div class="pels-meter-track" data-size={thin ? 'thin' : undefined} aria-hidden="true">
      {projected > value && <span class="pels-meter-track__fill" data-tone="projected" style={{ width: width(projected) }} />}
      {past && <span class="pels-meter-track__fill" data-tone="critical" style={{ width: width(value) }} />}
      <span class="pels-meter-track__fill" style={{ width: width(past ? limit : value) }} />
      {limit < scale && <span class="pels-meter-track__marker" style={{ left: width(limit) }} />}
    </div>
  );
};
