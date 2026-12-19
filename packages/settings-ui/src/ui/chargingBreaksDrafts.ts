/**
 * "Avoid charging breaks" as setup's charger card shows it before anything is
 * saved: on for a new charger unless the owner switched it off there. Turning
 * Managed by PELS on, from that card or any other path, saves an on choice
 * (`applyManagedOptInChargingBreaks`). A choice lasts the browser tab, so a
 * reload during setup keeps it; an off choice also outlives managing the
 * charger, so turning Managed off and on again does not turn it back on.
 */
const DRAFTS_KEY = 'pels.setupChargingBreaksDrafts';

const loadDrafts = (): Map<string, boolean> => {
  const loaded = new Map<string, boolean>();
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(DRAFTS_KEY) ?? '{}');
    if (raw && typeof raw === 'object') {
      for (const [id, value] of Object.entries(raw)) if (typeof value === 'boolean') loaded.set(id, value);
    }
  } catch {
    // sessionStorage may be unavailable inside the Homey iframe; choices then last the page.
  }
  return loaded;
};

const drafts = loadDrafts();

const persist = (): void => {
  try {
    window.sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)));
  } catch {
    // As above: the in-page choice still holds.
  }
};

/** The choice setup's card holds for a charger; `undefined` when it holds none. */
export const readChargingBreaksDraft = (deviceId: string): boolean | undefined => drafts.get(deviceId);

export const writeChargingBreaksDraft = (deviceId: string, selected: boolean): void => {
  if (drafts.get(deviceId) === selected) return;
  drafts.set(deviceId, selected);
  persist();
};

export const clearChargingBreaksDraft = (deviceId: string): void => {
  if (drafts.delete(deviceId)) persist();
};
