// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderWidget, type RenderTargets } from '../../widgets/headroom/src/public/render';
import {
  PREVIEW_HEADROOM_PAYLOADS,
  resolveHeadroomPreviewPayload,
} from '../../widgets/headroom/src/public/previewPayloads';
import {
  createWidgetController,
  installWidget,
  resolveTargets,
  type WidgetHomey,
  type WidgetWindow,
} from '../../widgets/headroom/src/public/widgetApp';
import type { HeadroomWidgetReadyPayload } from '../../widgets/headroom/src/headroomWidgetTypes';

const MARKUP = /<body[^>]*>([\s\S]*?)<script/u
  .exec(readFileSync(path.resolve(__dirname, '../../widgets/headroom/public/index.html'), 'utf8'))?.[1] ?? '';

const setMarkup = (): void => {
  document.body.innerHTML = MARKUP;
};

const targetsOf = (): RenderTargets => resolveTargets(document) as RenderTargets;

const READY = PREVIEW_HEADROOM_PAYLOADS.available;

const flushPromises = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('headroom widget browser', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState({}, '', '/');
    delete (window as WidgetWindow).Homey;
    delete (window as WidgetWindow).onHomeyReady;
    setMarkup();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.className = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  test('prints the reading, its limit, the line and the price', () => {
    const targets = targetsOf();
    renderWidget(targets, READY);

    expect(targets.root.textContent?.replace(/\s+/gu, ' ').trim())
      .toBe('3.2 kW now Reduces near 7.0 kW 3.8 kW available Price low');
    expect(targets.root.getAttribute('aria-label'))
      .toBe('Available power. 3.2 kW now. Reduces near 7.0 kW. 3.8 kW available. Price low');
    expect(targets.fillEl.style.width).toBe(READY.meter?.fill);
    expect(targets.markerEl.style.left).toBe(READY.meter?.limit);
    expect(targets.chipEl.dataset.tone).toBe('ok');
  });

  test('alarms only when the payload does, and clears it again', () => {
    const targets = targetsOf();
    renderWidget(targets, PREVIEW_HEADROOM_PAYLOADS.over);
    expect(targets.root.dataset.alarming).toBe('true');
    expect(targets.criticalEl.style.width).toBe(PREVIEW_HEADROOM_PAYLOADS.over.meter?.critical);

    renderWidget(targets, PREVIEW_HEADROOM_PAYLOADS.holding);
    expect(targets.root.dataset.alarming).toBe('false');
    expect(targets.criticalEl.style.width).toBe('0%');
  });

  test('hides the bar without a limit and the chip without a price to mark', () => {
    const targets = targetsOf();
    renderWidget(targets, { ...READY, limit: null, meter: null, priceChip: null });

    expect(targets.barEl.style.visibility).toBe('hidden');
    expect(targets.limitEl.textContent).toBe('');
    expect(targets.chipEl.hidden).toBe(true);
  });

  test('renders the empty state with accessible fallback copy', () => {
    const targets = targetsOf();
    renderWidget(targets, null);

    expect(targets.root.dataset.state).toBe('empty');
    expect(targets.figureEl.textContent).toBe('No data yet');
    expect(targets.root.getAttribute('aria-label')).toBe('Available power. No data yet');
  });

  test('boots preview data without Homey and renders ready', async () => {
    window.history.replaceState({}, '', '/?preview=1');
    const controller = createWidgetController({
      targets: targetsOf(),
      widgetDocument: document,
      widgetWindow: window as WidgetWindow,
    });

    await controller.loadAndRender();

    expect(document.getElementById('widget-root')?.dataset.state).toBe('ready');
    controller.destroy();
  });

  test('does not render or call ready() when an in-flight load resolves after destroy()', async () => {
    let resolveApi: (payload: HeadroomWidgetReadyPayload) => void = () => {};
    const apiPromise = new Promise<HeadroomWidgetReadyPayload>((resolve) => {
      resolveApi = resolve;
    });
    const ready = vi.fn();
    const homey: WidgetHomey = {
      api: vi.fn().mockReturnValue(apiPromise),
      ready,
    };
    const targets = targetsOf();
    const controller = createWidgetController({
      targets,
      widgetDocument: document,
      widgetWindow: window as WidgetWindow,
    });

    controller.bootstrap(homey); // starts loadAndRender, suspended on the pending api
    await flushPromises();
    expect(targets.root.dataset.state).not.toBe('ready'); // nothing rendered yet

    controller.destroy(); // tear down before the load resolves
    resolveApi(READY);
    await flushPromises();

    // The late resolution must not touch the torn-down DOM, nor call ready().
    expect(targets.root.dataset.state).not.toBe('ready');
    expect(ready).not.toHaveBeenCalled();
  });

  test('renders the load-error subtitle when the Homey API call fails', async () => {
    const ready = vi.fn();
    const homey: WidgetHomey = {
      api: vi.fn().mockRejectedValue(new Error('boom')),
      ready,
    };
    const controller = createWidgetController({
      targets: targetsOf(),
      widgetDocument: document,
      widgetWindow: window as WidgetWindow,
    });

    controller.bootstrap(homey);
    await flushPromises();

    expect(document.querySelector('[data-figure]')?.textContent).toBe('Reopen the dashboard');
    expect(ready).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  test('installs the widget entrypoint and returns null without the root', () => {
    const controller = installWidget(window as WidgetWindow, document);
    expect(controller).not.toBeNull();
    expect(typeof (window as WidgetWindow).onHomeyReady).toBe('function');
    controller?.destroy();

    document.body.innerHTML = '<main></main>';
    expect(installWidget(window as WidgetWindow, document)).toBeNull();
  });
});

describe('resolveHeadroomPreviewPayload', () => {
  it('selects by ?state= and falls back to the available-power default', () => {
    expect(resolveHeadroomPreviewPayload('over')).toBe(PREVIEW_HEADROOM_PAYLOADS.over);
    expect(resolveHeadroomPreviewPayload(null)).toBe(PREVIEW_HEADROOM_PAYLOADS.available);
    expect(resolveHeadroomPreviewPayload('bogus')).toBe(PREVIEW_HEADROOM_PAYLOADS.available);
  });
});
