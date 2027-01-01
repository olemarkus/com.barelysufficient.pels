import { HEADROOM_WIDGET_COPY } from '../../../../packages/shared-domain/src/headroomWidgetCopy';
import {
  applyPreviewTheme,
  createRefreshLoop,
  reloadIfOrphaned,
  installWidget as installSharedWidget,
  type WidgetController as SharedWidgetController,
  type WidgetHomeyBase,
  type WidgetWindowBase,
} from '../../../_shared/widgetRuntime';
import { widgetErrorReporter } from '../../../_shared/widgetClientLog';
import { resolveHeadroomPreviewPayload } from './previewPayloads';
import { renderWidget, type RenderTargets } from './render';
import type { HeadroomWidgetPayload } from '../headroomWidgetTypes';

const REFRESH_INTERVAL_MS = 10 * 1000;
const LOAD_ERROR_SUBTITLE = HEADROOM_WIDGET_COPY.loadErrorSubtitle;

export type WidgetWindow = WidgetWindowBase;

export type WidgetHomey = WidgetHomeyBase;

export type WidgetController = SharedWidgetController<WidgetHomey>;

export const resolveTargets = (widgetDocument: Document): RenderTargets | null => {
  const root = widgetDocument.getElementById('widget-root');
  const figureEl = widgetDocument.querySelector('[data-figure]');
  const unitEl = widgetDocument.querySelector('[data-unit]');
  const limitEl = widgetDocument.querySelector('[data-limit]');
  const barEl = widgetDocument.querySelector('[data-bar]');
  const fillEl = widgetDocument.querySelector('[data-fill]');
  const criticalEl = widgetDocument.querySelector('[data-critical]');
  const markerEl = widgetDocument.querySelector('[data-marker]');
  const lineEl = widgetDocument.querySelector('[data-line]');
  const chipEl = widgetDocument.querySelector('[data-price]');
  if (
    !(root instanceof HTMLElement)
    || !(figureEl instanceof HTMLElement)
    || !(unitEl instanceof HTMLElement)
    || !(limitEl instanceof HTMLElement)
    || !(barEl instanceof HTMLElement)
    || !(fillEl instanceof HTMLElement)
    || !(criticalEl instanceof HTMLElement)
    || !(markerEl instanceof HTMLElement)
    || !(lineEl instanceof HTMLElement)
    || !(chipEl instanceof HTMLElement)
  ) {
    return null;
  }
  return {
    root, figureEl, unitEl, limitEl, barEl, fillEl, criticalEl, markerEl, lineEl, chipEl,
  };
};

export const createWidgetController = (params: {
  targets: RenderTargets;
  widgetDocument: Document;
  widgetWindow: WidgetWindow;
}): WidgetController => {
  const { targets, widgetDocument, widgetWindow } = params;
  let homeyRef: WidgetHomey | null = null;
  let initialRenderDone = false;
  let loadSequence = 0;
  let destroyed = false;
  const reporter = widgetErrorReporter('headroom', () => homeyRef);

  const loadAndRender = async (): Promise<void> => {
    const loadId = ++loadSequence;
    try {
      const searchParams = new URLSearchParams(widgetWindow.location.search);
      const preview = searchParams.get('preview') === '1';
      applyPreviewTheme(widgetDocument, searchParams);
      const payload: HeadroomWidgetPayload = preview || !homeyRef
        ? resolveHeadroomPreviewPayload(searchParams.get('state'))
        : await homeyRef.api('GET', '/headroom') as HeadroomWidgetPayload;
      if (destroyed || loadId !== loadSequence) return;
      renderWidget(targets, payload);
      reporter.flush();
    } catch (error) {
      if (destroyed || loadId !== loadSequence) return;
      if (reloadIfOrphaned(error, widgetWindow)) return;
      reporter.report('error', 'Failed to load headroom widget', error);
      renderWidget(targets, { state: 'empty', subtitle: LOAD_ERROR_SUBTITLE });
    } finally {
      if (!destroyed && loadId === loadSequence && !initialRenderDone && homeyRef?.ready) {
        homeyRef.ready();
        initialRenderDone = true;
      }
    }
  };

  const refresh = createRefreshLoop({
    widgetWindow,
    widgetDocument,
    intervalMs: REFRESH_INTERVAL_MS,
    onTick: () => { void loadAndRender(); },
  });

  const bootstrap = (homey: WidgetHomey | null): void => {
    if (homey && homey === homeyRef) return;
    homeyRef = homey;
    void loadAndRender();
    refresh.start();
    refresh.bindVisibility();
  };

  const destroy = (): void => {
    destroyed = true;
    refresh.stop();
  };

  return { bootstrap, destroy, loadAndRender };
};

export const installWidget = (
  widgetWindow: WidgetWindow,
  widgetDocument: Document,
): WidgetController | null => installSharedWidget<RenderTargets, WidgetHomey, WidgetWindow>({
  widgetWindow,
  widgetDocument,
  resolveTargets,
  createController: createWidgetController,
});
