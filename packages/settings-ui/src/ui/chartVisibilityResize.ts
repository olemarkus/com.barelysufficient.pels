// `ResizeObserver` does not reliably fire when a chart container flips from
// `display:none` → visible, so charts stay at their last-known size (usually
// the 480 px hidden-tab fallback). The settings shell dispatches
// `pels:tab-shown` from `realtime.ts` after switching panels; this helper
// listens for it and resizes the chart on the next frame once layout settles.

const TAB_SHOWN_EVENT = 'pels:tab-shown';

export type ChartLike = {
  resize(opts?: { width?: number; height?: number }): void;
  getWidth(): number;
  getHeight(): number;
  isDisposed?(): boolean;
};

export type ChartSize = { width: number; height: number };

type ResolveChartSize = (element: HTMLElement) => ChartSize;

/**
 * Keeps a chart sized to its container: a `ResizeObserver` (where the browser
 * has one) plus the `pels:tab-shown` resize above. Returns the teardown, which
 * callers run before disposing the chart so old chart handles do not leak.
 *
 * A resize draws the whole chart again, and the observer also reports a new
 * chart and every hide and show of its page, so only a changed size resizes. A
 * hidden container measures 0 and leaves the chart as it is.
 */
export const attachChartResize = (
  container: HTMLElement,
  chart: ChartLike,
  resolveSize: ResolveChartSize,
): (() => void) => {
  const fit = () => {
    if (chart.isDisposed?.() || container.offsetWidth <= 0) return;
    const size = resolveSize(container);
    if (size.width === chart.getWidth() && size.height === chart.getHeight()) return;
    chart.resize(size);
  };
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
  resizeObserver?.observe(container);
  // rAF so flex/grid layout has settled after the panel's `display` flip —
  // without it, `clientWidth` can still read the stale 0 on some browsers.
  const onTabShown = () => requestAnimationFrame(fit);
  document.addEventListener(TAB_SHOWN_EVENT, onTabShown);
  return () => {
    resizeObserver?.disconnect();
    document.removeEventListener(TAB_SHOWN_EVENT, onTabShown);
  };
};
