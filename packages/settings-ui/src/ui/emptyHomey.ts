import { render } from 'preact';
import { missingDeviceCard, noHomeyDevices } from './dom.ts';
import { state } from './state.ts';

/** A Homey without devices says so, in place of a list or an offer of support. Returns whether it took the page. */
export const renderEmptyHomey = (list: HTMLElement): boolean => {
  const empty = state.homeyHasNoDevices;
  noHomeyDevices.hidden = !empty;
  missingDeviceCard.hidden = empty;
  if (!empty) return false;
  render(null, list);
  list.replaceChildren();
  return true;
};
