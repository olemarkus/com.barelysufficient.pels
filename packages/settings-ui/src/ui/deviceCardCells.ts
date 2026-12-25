import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { dispatchOpenDeviceDetail } from './cardActivation.ts';
import { prefersTouch, setTooltip } from './tooltips.ts';

/**
 * The cells a Devices list row is built from, shared by the class groups and
 * the Appliances group so every row reads and behaves the same.
 */

const placeholder = (title: string): HTMLElement => {
  const dash = document.createElement('span');
  dash.className = 'pels-device-card__cell-placeholder';
  dash.setAttribute('aria-hidden', 'true');
  dash.textContent = '—';
  setTooltip(dash, title);
  return dash;
};

/** A switch cell; a disabled one shows the "—" placeholder, which says why on hover. */
export const buildRedesignSwitchCell = (
  switchEl: HTMLElement,
  disabled: boolean,
  title: string,
): HTMLElement => {
  const cell = document.createElement('div');
  cell.className = 'pels-device-card__cell';
  if (disabled) {
    cell.classList.add('pels-device-card__cell--disabled');
    cell.append(switchEl, placeholder(title));
  } else {
    cell.appendChild(switchEl);
  }
  return cell;
};

/** A column that does not apply to the row: the "—" placeholder alone. */
export const buildNotApplicableCell = (title: string): HTMLElement => {
  const cell = document.createElement('div');
  cell.className = 'pels-device-card__cell pels-device-card__cell--disabled';
  cell.appendChild(placeholder(title));
  return cell;
};

/** The row's chevron, opening the device's page. */
export const createDeviceDetailButton = (deviceId: string, name: string): HTMLElement => {
  const button = document.createElement('md-icon-button');
  button.className = 'pels-device-card__detail-button';
  button.setAttribute('type', 'button');
  const displayName = formatDisplayDeviceName(name);
  button.setAttribute('aria-label', `Open settings for ${displayName}`);
  // Touch tap = navigate; the click-triggered tooltip would open at the same
  // moment and strand itself over the detail overlay (see tooltips.ts).
  if (!prefersTouch()) setTooltip(button, `Open settings for ${displayName}`);

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('class', 'pels-device-card__detail-icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'm8.59 16.59 4.58-4.59-4.58-4.59L10 6l6 6-6 6-1.41-1.41z');
  path.setAttribute('fill', 'currentColor');
  icon.appendChild(path);
  button.appendChild(icon);

  button.addEventListener('click', () => {
    dispatchOpenDeviceDetail(deviceId, 'top');
  });
  return button;
};
