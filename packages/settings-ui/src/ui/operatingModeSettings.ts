import { h, render } from 'preact';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  areMeterAreasInUse, getShownPanelHomeId, isHomeScopeHealthy, readHomeMembership,
  refreshHomeScopeAndNotify, subscribeToHomeScope,
} from './homeScope.ts';
import { readMainOperatingMode, saveOperatingMode, type OperatingModeSnapshot } from './operatingMode.ts';
import { state } from './state.ts';
import { currentSetupJourney } from './setupJourneyState.ts';
import { readSetupReview } from './setupPathFacts.ts';
import { nextSetupStep } from './setupPathModel.ts';
import { showTab } from './tabNavigation.ts';
import { HomeOperatingMode } from './views/HomeOperatingMode.tsx';

let reviewed: OperatingModeSnapshot | null = null;
let busy = false;
let error: string | null = null;

const changeMode = async (expected: OperatingModeSnapshot): Promise<void> => {
  if (busy) return;
  busy = true;
  error = null;
  renderMode();
  try {
    const mode = expected.mode === 'metered' ? 'price_only' : 'metered';
    await saveOperatingMode(expected, mode);
    await refreshHomeScopeAndNotify();
    const saved = readMainOperatingMode();
    if (saved?.mode !== mode) throw new Error('Could not confirm the new setting. Reopen this page to check it.');
    reviewed = null;
    if (mode === 'price_only' && currentSetupJourney() === 'power') {
      const path = readSetupReview();
      const next = path && nextSetupStep(path);
      showTab(next?.target.panel ?? 'setup-review', next?.id ?? 'review');
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : 'Could not save home control settings.';
    reviewed = null;
    await refreshHomeScopeAndNotify();
  } finally {
    busy = false;
    renderMode();
  }
};

const renderMode = (): void => {
  const root = document.getElementById('main-operating-mode');
  if (!root) return;
  const mode = readMainOperatingMode();
  const inMain = getShownPanelHomeId() === MAIN_HOME_ID;
  document.body.classList.toggle('pels-main-price-only', inMain && mode?.mode === 'price_only');
  root.hidden = !inMain || (!mode && readHomeMembership().state === 'loading');
  if (root.hidden) return;
  const healthy = isHomeScopeHealthy();
  if (!healthy || mode?.generation !== reviewed?.generation || mode?.mode !== reviewed?.mode) reviewed = null;
  const pending = reviewed;
  render(h(HomeOperatingMode, {
    mode, hasAreas: areMeterAreasInUse(), healthy, busy, error, simulating: state.dryRun, reviewing: pending !== null,
    onChange: () => {
      if (!mode || !healthy) return;
      if (pending !== null) void changeMode(pending);
      else { reviewed = mode; error = null; renderMode(); }
    },
    onCancel: () => { reviewed = null; error = null; renderMode(); },
  }), root);
};

export const initOperatingModeSettings = (): void => {
  subscribeToHomeScope(renderMode);
  document.addEventListener('pels:tab-shown', () => { reviewed = null; error = null; renderMode(); });
  renderMode();
};
