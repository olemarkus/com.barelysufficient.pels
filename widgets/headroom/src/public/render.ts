import { HEADROOM_WIDGET_COPY } from '../../../../packages/shared-domain/src/headroomWidgetCopy';
import type { MeterLayout } from '../../../../packages/shared-domain/src/meterLayout';
import type {
  HeadroomWidgetPayload,
  HeadroomWidgetPriceChip,
  HeadroomWidgetReadyPayload,
} from '../headroomWidgetTypes';

export type RenderTargets = {
  root: HTMLElement;
  figureEl: HTMLElement;
  unitEl: HTMLElement;
  limitEl: HTMLElement;
  barEl: HTMLElement;
  fillEl: HTMLElement;
  criticalEl: HTMLElement;
  markerEl: HTMLElement;
  lineEl: HTMLElement;
  chipEl: HTMLElement;
};

const TITLE = 'Available power';

const renderChip = (chipEl: HTMLElement, priceChip: HeadroomWidgetPriceChip | null): void => {
  const chip = chipEl;
  chip.hidden = priceChip === null;
  chip.textContent = priceChip?.label ?? '';
  chip.dataset.tone = priceChip?.tone ?? '';
};

const renderMeter = (targets: RenderTargets, meter: MeterLayout | null): void => {
  const { barEl, fillEl, criticalEl, markerEl } = targets;
  barEl.style.visibility = meter === null ? 'hidden' : 'visible';
  fillEl.style.width = meter?.fill ?? '0%';
  criticalEl.style.width = meter?.critical ?? '0%';
  markerEl.hidden = (meter?.limit ?? null) === null;
  markerEl.style.left = meter?.limit ?? '';
};

const renderReady = (targets: RenderTargets, payload: HeadroomWidgetReadyPayload): void => {
  const { root, figureEl, unitEl, limitEl, lineEl, chipEl } = targets;
  root.dataset.state = 'ready';
  root.dataset.stale = String(payload.stale);
  root.dataset.alarming = String(payload.alarming);
  figureEl.textContent = payload.figure;
  unitEl.textContent = payload.unit;
  limitEl.textContent = payload.limit ?? '';
  lineEl.textContent = payload.line;
  renderMeter(targets, payload.meter);
  renderChip(chipEl, payload.priceChip);
  root.setAttribute('aria-label', [
    TITLE, `${payload.figure} ${payload.unit}`, payload.limit, payload.line, payload.priceChip?.label,
  ].filter(Boolean).join('. '));
};

const renderEmpty = (targets: RenderTargets, subtitle: string): void => {
  const { root, figureEl, unitEl, limitEl, lineEl, chipEl } = targets;
  root.dataset.state = 'empty';
  root.dataset.stale = 'false';
  root.dataset.alarming = 'false';
  figureEl.textContent = subtitle;
  unitEl.textContent = '';
  limitEl.textContent = '';
  lineEl.textContent = '';
  renderMeter(targets, null);
  renderChip(chipEl, null);
  root.setAttribute('aria-label', `${TITLE}. ${subtitle}`);
};

export const renderWidget = (targets: RenderTargets, payload: HeadroomWidgetPayload | null): void => {
  if (payload?.state === 'ready') renderReady(targets, payload);
  else renderEmpty(targets, payload?.subtitle ?? HEADROOM_WIDGET_COPY.noDataSubtitle);
};
