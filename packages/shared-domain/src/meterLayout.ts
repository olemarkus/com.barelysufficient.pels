/** A figure against its limit, and how its meter shows it. */
export type MeterReading = {
  value: number;
  limit: number;
  /** Where the figure is heading. */
  projected?: number;
  /** Ends the track at the limit; otherwise there is room past it, so the limit never looks like the end of the bar. */
  thin?: boolean;
  /** Marks what is past the limit; a calm meter stays one colour past it. */
  alarming?: boolean;
};

/** Where a meter draws its parts, as widths and offsets of the track. */
export type MeterLayout = {
  fill: string;
  /** Drawn behind `fill`: the figure's whole length, so what is past the limit shows as critical. */
  critical: string | null;
  /** Drawn behind `fill`: where the figure is heading. */
  projected: string | null;
  /** The limit's tick, `null` when the limit is the end of the track. */
  limit: string | null;
};

/** `null` with nothing to scale by. */
export const layoutMeter = ({
  value, limit, projected = value, thin = false, alarming = false,
}: MeterReading): MeterLayout | null => {
  const furthest = Math.max(value, projected);
  const scale = Math.max(limit * (thin ? 1 : 1.2), furthest * (thin ? 1 : 1.05));
  if (scale <= 0) return null;
  const at = (amount: number): string => (
    `${Number(Math.max(0, Math.min(100, (amount / scale) * 100)).toFixed(2))}%`
  );
  const past = alarming && value > limit;
  return {
    fill: at(past ? limit : value),
    critical: past ? at(value) : null,
    projected: projected > value ? at(projected) : null,
    limit: limit < scale ? at(limit) : null,
  };
};
