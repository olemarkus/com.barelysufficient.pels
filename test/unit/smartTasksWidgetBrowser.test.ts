// @vitest-environment jsdom
import { installWidget } from '../../widgets/smart_tasks/src/public/widgetApp';
import type { WidgetHomey, WidgetWindow } from '../../widgets/smart_tasks/src/public/widgetApp';
import { PREVIEW_SMART_TASKS_PAYLOAD } from '../../widgets/smart_tasks/src/public/previewPayloads';
import { renderTrajectoryChart } from '../../widgets/_shared/smartTaskDetail/trajectoryChart';
import { renderEndedDetail, resolveDetailTargets } from '../../widgets/_shared/smartTaskDetail/detailRender';
import type { DeferredPlanHistoryChartData } from '../../packages/shared-domain/src/deferredPlanHistoryChartData';
import type { SmartTasksWidgetPayload } from '../../widgets/smart_tasks/src/smartTasksWidgetTypes';
import {
  declaredValue,
  readCssRuleBlocks,
  registerFixedHeightFrameSuite,
  registerHiddenGuardSuite,
} from '../cssTestUtils';

// The renderer switches views (.list-view/.detail-view) and toggles the row
// list (.rows) plus the empty/overflow/detail lines by setting the `hidden`
// attribute, so a hidden view would stack on top of the visible one and the
// widget reads as frozen / unresponsive to taps without the blanket reset.
// See test/cssTestUtils.ts for the shared parsing + guard assertions.
registerHiddenGuardSuite({
  name: 'smart tasks widget hidden-element CSS',
  cssRelativePath: 'widgets/smart_tasks/public/index.css',
});

// Homey clipped this widget at its old 220 px manifest height because the
// runtime `setHeight` self-sizing never took effect. It now sits at the
// Budget and Price aspect ratio and scrolls inside the frame instead.
registerFixedHeightFrameSuite({ name: 'smart tasks widget frame', widget: 'smart_tasks' });

describe('smart tasks widget scroll regions', () => {
  const ruleBlocks = readCssRuleBlocks('widgets/smart_tasks/public/index.css');

  test.each(['.list-view', '.detail-body'])('%s scrolls inside the widget', (selector) => {
    expect(declaredValue(ruleBlocks, selector, 'overflow-y')).toBe('auto');
    expect(declaredValue(ruleBlocks, selector, 'overscroll-behavior')).toBe('contain');
    expect(declaredValue(ruleBlocks, selector, 'touch-action')).toBe('pan-y');
    // A flex child only scrolls when it may shrink below its content.
    expect(declaredValue(ruleBlocks, selector, 'min-height')).toBe('0');
  });

  test('the detail header stays put above the scrolling body', () => {
    expect(declaredValue(ruleBlocks, '.detail-header', 'flex')).toBe('0 0 auto');
  });

  test('the detail chart fills the room the text lines leave', () => {
    expect(declaredValue(ruleBlocks, '.detail-chart', 'flex')).toBe('1 1 auto');
    expect(declaredValue(ruleBlocks, '.tchart', 'flex')).toBe('1 1 auto');
    expect(declaredValue(ruleBlocks, '.detail-line', 'flex')).toBe('none');
  });
});

// Mirrors the production index.html markup the renderer queries against, so the
// controller wires up exactly as it would in the Homey webview.
const WIDGET_MARKUP = `
  <main id="widget-root" class="widget-root" data-state="ready" data-view="list" aria-label="Smart tasks">
    <section class="list-view" data-list-view>
      <ol class="rows" data-rows></ol>
      <p class="empty" data-empty hidden></p>
      <p class="empty-hint" data-empty-hint hidden></p>
      <p class="overflow" data-overflow hidden></p>
      <div class="ended" data-ended-section hidden>
        <p class="ended__heading" data-ended-heading></p>
        <ol class="rows ended__rows" data-ended-rows></ol>
      </div>
    </section>
    <section id="smart-task-detail" class="detail-view" data-detail-view hidden aria-live="polite">
      <header class="detail-header">
        <button type="button" class="back-btn" data-detail-back aria-label="Back to smart tasks">
          <span class="back-btn__icon" aria-hidden="true"></span>
          <span class="back-btn__name" data-detail-name></span>
        </button>
        <span class="chip" data-detail-chip></span>
      </header>
      <div class="detail-body">
        <p class="detail-line detail-line--target" data-detail-target></p>
        <p class="detail-line detail-line--deadline" data-detail-deadline hidden></p>
        <div class="detail-chart" data-detail-chart hidden></div>
        <p class="detail-line detail-line--why" data-detail-why hidden></p>
        <p class="detail-line detail-line--recourse" data-detail-recourse hidden></p>
        <p class="detail-line detail-line--meta" data-detail-meta hidden></p>
        <p class="detail-line detail-line--confidence" data-detail-confidence hidden></p>
      </div>
    </section>
  </main>
  <template id="row-template">
    <li class="row">
      <button type="button" class="row__btn" data-row-button aria-controls="smart-task-detail" aria-label="Smart task">
        <span class="row__name" data-row-name></span>
        <span class="row__values" data-row-values></span>
        <span class="row__eta" data-row-eta></span>
        <span class="chip" data-row-chip></span>
      </button>
    </li>
  </template>
  <template id="ended-row-template">
    <li class="row">
      <button type="button" class="row__btn" data-ended-button aria-controls="smart-task-detail" aria-label="Ended smart task">
        <span class="row__name" data-ended-name></span>
        <span class="row__values" data-ended-values></span>
        <span class="row__eta" data-ended-finished></span>
        <span class="chip" data-ended-chip></span>
      </button>
    </li>
  </template>
`;

const flushPromises = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

// The left-arrow chevron glyph the detail header used to leak as nav chrome on
// the dashboard surface (U+2190). Asserting on the codepoint keeps the test
// honest even if the markup author switches between &#8592; and the literal.
const LEFT_ARROW = '←';

describe('smart tasks widget detail view', () => {
  let activeController: ReturnType<typeof installWidget> | null = null;

  beforeEach(() => {
    // ?preview=1 renders the bundled PREVIEW_SMART_TASKS_PAYLOAD without an SDK.
    window.history.replaceState({}, '', '/?preview=1');
    delete (window as WidgetWindow).Homey;
    delete (window as WidgetWindow).onHomeyReady;
    document.body.innerHTML = WIDGET_MARKUP;
  });

  afterEach(() => {
    // Tear down the controller first: bootstrap() starts a 60s refresh interval +
    // document listeners; without destroy() they'd refresh against detached nodes
    // or leak open handles across tests.
    activeController?.destroy();
    activeController = null;
    document.body.className = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  const openHotWaterDetail = async (): Promise<void> => {
    activeController = installWidget(window as WidgetWindow, document);
    expect(activeController).not.toBeNull();
    await flushPromises();
    // The "Hot water" preview row is the one carrying a plan-meta recap line.
    const row = document.querySelector(
      '[data-row-button][data-device-id="preview-hot-water"]',
    ) as HTMLElement | null;
    expect(row).not.toBeNull();
    row?.click();
    await flushPromises();
  };

  test('detail header drops the leaked back-arrow glyph but keeps the back affordance', async () => {
    await openHotWaterDetail();

    const detailView = document.querySelector('[data-detail-view]') as HTMLElement;
    expect(detailView.hidden).toBe(false);

    const header = document.querySelector('.detail-header') as HTMLElement;
    // The back arrow is a masked SVG icon, never a text glyph — so it stays a
    // visible affordance without leaking a U+2190 into the header's text.
    expect(header.textContent).not.toContain(LEFT_ARROW);
    expect(header.querySelector('.back-btn__chevron')).toBeNull();

    // A VISIBLE back affordance: the icon is present alongside the labelled,
    // returnable button (the old build offered only unmarked tappable text).
    const backBtn = document.querySelector('[data-detail-back]') as HTMLButtonElement;
    expect(backBtn).not.toBeNull();
    expect(backBtn.querySelector('.back-btn__icon')).not.toBeNull();
    expect(backBtn.getAttribute('aria-label')).toBe('Back to smart tasks');
    backBtn.click();
    await flushPromises();
    expect(detailView.hidden).toBe(true);
    expect((document.querySelector('[data-list-view]') as HTMLElement).hidden).toBe(false);
  });

  test('shows a loading state until the first (slow) API response lands', async () => {
    // Not preview, and Homey present → the widget waits for onHomeyReady then
    // awaits homey.api(). A slow first call must read as "Loading…", not the
    // blank "No active smart tasks" empty state.
    window.history.replaceState({}, '', '/');
    (window as WidgetWindow).Homey = {};
    let resolveApi: ((value: SmartTasksWidgetPayload) => void) | null = null;
    const homey: WidgetHomey = {
      api: () => new Promise((res) => { resolveApi = (value) => res(value); }),
      ready: () => {},
    };
    activeController = installWidget(window as WidgetWindow, document);
    // `WidgetWindowBase.onHomeyReady` declares its param as `never` (the bridge
    // hands a widget-specific homey the installer narrows); the test drives the
    // bridge entry point with the concrete `WidgetHomey`.
    (window as WidgetWindow).onHomeyReady!(homey as never);
    await flushPromises();
    expect((document.querySelector('[data-empty]') as HTMLElement).textContent).toBe('Loading…');

    resolveApi!({ state: 'empty', subtitle: 'No active smart tasks', hint: null });
    await flushPromises();
    expect((document.querySelector('[data-empty]') as HTMLElement).textContent).toBe('No active smart tasks');
  });

  test('plan-meta recap renders the labelled estimate, keeping the banded range', async () => {
    await openHotWaterDetail();

    const meta = document.querySelector('[data-detail-meta]') as HTMLElement;
    expect(meta.hidden).toBe(false);
    // One-word label leads the dense recap so it is no longer the dimmest,
    // least-legible line; the banded energy range is preserved intact.
    expect(meta.textContent?.startsWith('Estimate ')).toBe(true);
    expect(meta.textContent).toContain('kWh');
  });

  test('renders the trajectory chart in the detail panel when the row carries chart data', async () => {
    await openHotWaterDetail();

    const chart = document.querySelector('[data-detail-chart]') as HTMLElement;
    expect(chart.hidden).toBe(false);
    const svg = chart.querySelector('svg.tchart');
    expect(svg).not.toBeNull();
    // Planned staircase + observed line both drawn.
    expect(chart.querySelector('.tchart__planned')).not.toBeNull();
    expect(chart.querySelector('.tchart__observed')).not.toBeNull();
    // Colour-coded legend names the series + the target value so the chart is
    // legible without a manual.
    const legendText = (chart.querySelector('.tchart__legend') as HTMLElement | null)?.textContent ?? '';
    expect(legendText).toContain('Planned');
    expect(legendText).toContain('Measured');
    expect(legendText).toContain('Target 55 °C');
    // The shaded run bands get a swatch + the canonical 'Scheduled' key, since
    // the on-chart bands are deliberately label-free at widget scale.
    expect(legendText).toContain('Scheduled');
    expect(chart.querySelector('.tchart__legend-item--band .tchart__legend-swatch')).not.toBeNull();
    // Y-axis scale labels give a near-flat series context.
    expect(chart.querySelectorAll('.tchart__axis').length).toBeGreaterThanOrEqual(2);
  });

  test('never asks Homey to resize the widget, on load or on the list→detail swap', async () => {
    // The old self-sizing called setHeight before Homey.ready() and deduped
    // the height, so it never took effect. The widget now fills its fixed
    // frame; a setHeight call would bring back the manifest-height mismatch.
    window.history.replaceState({}, '', '/');
    (window as WidgetWindow).Homey = {};
    const setHeight = vi.fn();
    const ready = vi.fn();
    const homey = {
      api: () => Promise.resolve(PREVIEW_SMART_TASKS_PAYLOAD),
      ready,
      setHeight,
    };

    activeController = installWidget(window as WidgetWindow, document);
    // `WidgetWindowBase.onHomeyReady` declares its param as `never`; the test
    // drives the bridge entry point with a client that also offers setHeight.
    (window as WidgetWindow).onHomeyReady!(homey as never);
    await flushPromises();
    expect(ready).toHaveBeenCalledTimes(1);

    const row = document.querySelector(
      '[data-row-button][data-device-id="preview-hot-water"]',
    ) as HTMLElement | null;
    expect(row).not.toBeNull();
    row?.click();
    await flushPromises();
    expect((document.querySelector('[data-detail-view]') as HTMLElement).hidden).toBe(false);
    expect(setHeight).not.toHaveBeenCalled();
  });

  test('lists recently-ended tasks and opens their final-trajectory detail on tap', async () => {
    activeController = installWidget(window as WidgetWindow, document);
    await flushPromises();

    const endedSection = document.querySelector('[data-ended-section]') as HTMLElement;
    expect(endedSection.hidden).toBe(false);
    const endedButtons = document.querySelectorAll('[data-ended-button]');
    expect(endedButtons.length).toBeGreaterThan(0);

    const evRow = document.querySelector(
      '[data-ended-button][data-history-id="preview-ev-ended"]',
    ) as HTMLElement | null;
    expect(evRow).not.toBeNull();
    evRow?.click();
    await flushPromises();

    const detailView = document.querySelector('[data-detail-view]') as HTMLElement;
    expect(detailView.hidden).toBe(false);
    // Outcome chip carries the producer-resolved label; the chart renders.
    expect((document.querySelector('[data-detail-chip]') as HTMLElement).textContent).toBe('Succeeded');
    const chart = document.querySelector('[data-detail-chart]') as HTMLElement;
    expect(chart.hidden).toBe(false);
    expect(chart.querySelector('svg.tchart')).not.toBeNull();
    // The headline is the progress recap; a Succeeded run shows its "reached at"
    // receipt line; the live-only estimate/confidence lines stay suppressed.
    expect((document.querySelector('[data-detail-target]') as HTMLElement).textContent).toContain('→');
    expect((document.querySelector('[data-detail-why]') as HTMLElement).textContent).toBe('reached at 06:00');
    expect((document.querySelector('[data-detail-meta]') as HTMLElement).hidden).toBe(true);
  });

  test('a Missed ended task shows its blameless why + budget recourse', async () => {
    activeController = installWidget(window as WidgetWindow, document);
    await flushPromises();
    const missedRow = document.querySelector(
      '[data-ended-button][data-history-id="preview-hot-water-past-ended"]',
    ) as HTMLElement | null;
    expect(missedRow).not.toBeNull();
    missedRow?.click();
    await flushPromises();

    expect((document.querySelector('[data-detail-chip]') as HTMLElement).textContent).toBe('Missed');
    const why = document.querySelector('[data-detail-why]') as HTMLElement;
    const recourse = document.querySelector('[data-detail-recourse]') as HTMLElement;
    expect(why.hidden).toBe(false);
    expect(why.textContent).toContain('Daily budget');
    expect(recourse.hidden).toBe(false);
    expect(recourse.textContent).toContain('Budget settings');
  });

  test('a run met at the car\'s own limit names the limit, then when it was done', () => {
    const targets = resolveDetailTargets(document)!;
    const sentence = "Your car's own charge limit is below this smart task's 80 % target."
      + ' PELS counted the run as done at 70 %.';
    renderEndedDetail(targets, {
      ...PREVIEW_SMART_TASKS_PAYLOAD.endedRows[0]!,
      outcomeLabel: 'Succeeded', reachedAtLabel: 'done at 06:10', whyLabel: sentence, recourseHint: null, chart: null,
    });
    expect(targets.detailWhyEl.textContent).toBe(sentence);
    expect(targets.detailMetaEl.hidden).toBe(false);
    expect(targets.detailMetaEl.textContent).toBe('done at 06:10');
  });
});

describe('renderTrajectoryChart', () => {
  const T = 1_700_000_000_000;
  const H = 60 * 60 * 1000;
  const baseChart = (over: Partial<DeferredPlanHistoryChartData> = {}): DeferredPlanHistoryChartData => ({
    mode: 'trajectory',
    unit: '°C',
    windowStartMs: T,
    windowEndMs: T + 3 * H,
    plannedOriginal: [],
    plannedFinal: null,
    plannedVisible: [],
    replanned: false,
    observed: [],
    runBands: [],
    target: 55,
    metAtMs: null,
    metMarkerValue: null,
    ...over,
  });

  let container: HTMLElement;
  beforeEach(() => { container = document.createElement('div'); });

  test('hides the chart when the only planned data is a single anchor and < 2 observed', () => {
    // A no-allocated-hours plan integrates to just the start anchor — not a line.
    const drawn = renderTrajectoryChart(container, baseChart({
      plannedOriginal: [{ atMs: T, value: 42 }],
      observed: [{ atMs: T, value: 42 }],
    }));
    expect(drawn).toBe(false);
    expect(container.querySelector('svg.tchart')).toBeNull();
    expect(container.querySelector('.tchart__legend')).toBeNull();
  });

  test('draws a planned staircase with >= 2 points and names it in the legend', () => {
    const drawn = renderTrajectoryChart(container, baseChart({
      plannedOriginal: [{ atMs: T, value: 42 }, { atMs: T + H, value: 48 }, { atMs: T + 2 * H, value: 55 }],
    }));
    expect(drawn).toBe(true);
    expect(container.querySelector('.tchart__planned')).not.toBeNull();
    expect(container.querySelector('.tchart__observed')).toBeNull();
    const legend = container.querySelector('.tchart__legend')?.textContent ?? '';
    expect(legend).toContain('Planned');
    expect(legend).not.toContain('Measured');
    // No run bands in this payload → no band key in the legend.
    expect(legend).not.toContain('Scheduled');
  });

  test('draws an observed-only chart (>= 2 samples, no planned)', () => {
    const drawn = renderTrajectoryChart(container, baseChart({
      observed: [{ atMs: T, value: 42 }, { atMs: T + H, value: 50 }],
    }));
    expect(drawn).toBe(true);
    expect(container.querySelector('.tchart__observed')).not.toBeNull();
    expect(container.querySelector('.tchart__planned')).toBeNull();
  });

  test('draws at the measured size so text keeps its token size', () => {
    // A tall tile hands the chart 300 × 180 px; the viewBox must be exactly
    // that (no fixed viewBox stretched onto the box), and the plot fills it.
    vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 300, height: 180, top: 0, left: 0, right: 300, bottom: 180, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    renderTrajectoryChart(container, baseChart({
      plannedOriginal: [{ atMs: T, value: 42 }, { atMs: T + 3 * H, value: 55 }],
      runBands: [{ fromMs: T, toMs: T + 3 * H }],
    }));
    const svg = container.querySelector('svg.tchart')!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 300 180');
    expect(svg.hasAttribute('preserveAspectRatio')).toBe(false);
    const band = container.querySelector('rect.tchart__band')!;
    expect(Number(band.getAttribute('width'))).toBeCloseTo(284, 0);
    expect(Number(band.getAttribute('height'))).toBeCloseTo(160, 0);
    vi.restoreAllMocks();
  });

  test('hides the chart for the legacy_kwh fallback mode', () => {
    const drawn = renderTrajectoryChart(container, baseChart({ mode: 'legacy_kwh', unit: null }));
    expect(drawn).toBe(false);
    expect(container.childNodes.length).toBe(0);
  });

  test('shades one scheduled-run band rect per payload range, behind the series', () => {
    renderTrajectoryChart(container, baseChart({
      plannedOriginal: [{ atMs: T, value: 42 }, { atMs: T + 3 * H, value: 55 }],
      runBands: [
        { fromMs: T, toMs: T + H },
        { fromMs: T + 2 * H, toMs: T + 3 * H },
      ],
    }));
    const bands = container.querySelectorAll('rect.tchart__band');
    expect(bands).toHaveLength(2);
    // Plot spans x 8..472 over the 3 h window → each 1 h band is ~154.7 wide.
    const first = bands[0]!;
    expect(Number(first.getAttribute('x'))).toBeCloseTo(8, 1);
    expect(Number(first.getAttribute('width'))).toBeCloseTo(464 / 3, 0);
    const second = bands[1]!;
    expect(Number(second.getAttribute('x'))).toBeCloseTo(8 + (2 * 464) / 3, 0);
    // Bands draw BEHIND the series: the band rect precedes the planned path.
    const svgChildren = [...container.querySelector('svg.tchart')!.children];
    expect(svgChildren.findIndex((el) => el.classList.contains('tchart__band')))
      .toBeLessThan(svgChildren.findIndex((el) => el.classList.contains('tchart__planned')));
    // The bands stay label-free on-chart; the legend carries their key as a
    // swatch + the canonical 'Scheduled' word (one item, however many bands).
    const bandItems = container.querySelectorAll('.tchart__legend-item--band');
    expect(bandItems).toHaveLength(1);
    expect(bandItems[0]!.textContent).toBe('Scheduled');
    expect(bandItems[0]!.querySelector('.tchart__legend-swatch')).not.toBeNull();
  });

  test('smooths the observed line (cubic segments) when ≥ 3 samples are available', () => {
    renderTrajectoryChart(container, baseChart({
      observed: [
        { atMs: T, value: 42 },
        { atMs: T + H, value: 46 },
        { atMs: T + 2 * H, value: 47 },
        { atMs: T + 3 * H, value: 51 },
      ],
    }));
    const d = container.querySelector('.tchart__observed')?.getAttribute('d') ?? '';
    expect(d).toContain('C');
    expect(d).not.toContain('L');
  });

  test('keeps a 2-point observed series as a straight segment (nothing to smooth)', () => {
    renderTrajectoryChart(container, baseChart({
      observed: [{ atMs: T, value: 42 }, { atMs: T + H, value: 50 }],
    }));
    const d = container.querySelector('.tchart__observed')?.getAttribute('d') ?? '';
    expect(d).toContain('L');
    expect(d).not.toContain('C');
  });

  test('hangs the y-axis labels off their value lines instead of striking through them', () => {
    // Target == data max, so the target guide sits exactly at the max line.
    renderTrajectoryChart(container, baseChart({
      plannedOriginal: [{ atMs: T, value: 42 }, { atMs: T + 3 * H, value: 55 }],
      target: 55,
    }));
    const axisLabels = container.querySelectorAll('text.tchart__axis');
    expect(axisLabels).toHaveLength(2);
    const targetLineY = Number(container.querySelector('.tchart__target')!.getAttribute('y1'));
    const maxLabelY = Number(axisLabels[0]!.getAttribute('y'));
    // Baseline strictly above the line it labels → the line can't strike it.
    expect(maxLabelY).toBeLessThan(targetLineY);
    // The min label hangs BELOW the planned line's start point (the data min).
    const plannedD = container.querySelector('.tchart__planned')!.getAttribute('d')!;
    const minPointY = Number(/^M[\d.]+ ([\d.]+)/.exec(plannedD)![1]);
    const minLabelY = Number(axisLabels[1]!.getAttribute('y'));
    expect(minLabelY).toBeGreaterThan(minPointY);
  });
});
