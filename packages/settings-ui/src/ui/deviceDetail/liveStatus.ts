// Device-detail hero (2026-07 coherence train PR-5; onto the `.pels-hero`
// primitive 2026-08): the first block under the app bar shows the SAME
// producer-resolved state word + current draw the Overview card renders, so
// the page answers "is PELS seeing this device right now?" before the ~20
// controls below.
//
// Data source: the plan-snapshot device from the `/ui_plan` API cache (primed
// on every realtime plan push). Its backend-resolved status supplies the same
// state, power, fact, and reason text as the Overview card. Hidden when the plan
// carries no entry for the device (e.g. an unmanaged device opened from the
// Devices list) — no fabricated status.
import { SETTINGS_UI_PLAN_PATH } from '../../../../contracts/src/settingsUi/paths.ts';
import { type SettingsUiPlanPayload } from '../../../../contracts/src/settingsUi/plan.ts';
import { getApiReadModel } from '../homey.ts';
import { resolveDisplayPlanDeviceSnapshot } from '../planLiveData.ts';
import { currentMainPlan } from '../operatingMode.ts';
import { parsePlanSnapshot } from '../planSnapshotParse.ts';
import type { PlanDeviceSnapshot } from '../planTypes.ts';
import { openContextualProblemReport } from '../problemReportAction.ts';

const getRow = (): {
  row: HTMLElement;
  stateEl: HTMLElement;
  powerEl: HTMLElement;
  factEl: HTMLElement | null;
  targetEl: HTMLElement | null;
  reasonEl: HTMLElement;
  reportButton: HTMLElement | null;
} | null => {
  const row = document.getElementById('device-detail-live-status');
  const stateEl = document.getElementById('device-detail-live-state');
  const powerEl = document.getElementById('device-detail-live-power');
  const reasonEl = document.getElementById('device-detail-live-reason');
  if (!row || !stateEl || !powerEl || !reasonEl) return null;
  return {
    row,
    stateEl,
    powerEl,
    factEl: document.getElementById('device-detail-live-fact'),
    targetEl: document.getElementById('device-detail-live-target'),
    reasonEl,
    reportButton: document.getElementById('device-detail-live-report'),
  };
};

// Overlapping renders are last-wins: a slow plan read must not overwrite the
// row after the overlay switched device (or a fresher plan landed).
let renderSequence = 0;
export const renderDeviceDetailLiveStatus = async (deviceId: string): Promise<void> => {
  const mounts = getRow();
  if (!mounts) return;
  renderSequence += 1;
  const sequence = renderSequence;
  let dev: PlanDeviceSnapshot | undefined;
  try {
    const payload = await getApiReadModel<SettingsUiPlanPayload>(SETTINGS_UI_PLAN_PATH);
    // Cold API reads pass through the same required-status boundary as realtime
    // pushes before any presentation reaches the renderer.
    const plan = currentMainPlan(parsePlanSnapshot(payload?.plan));
    dev = plan?.devices?.find((candidate) => candidate.id === deviceId);
  } catch {
    dev = undefined;
  }
  if (sequence !== renderSequence) return;
  if (!dev) {
    mounts.row.hidden = true;
    return;
  }
  // Interpolate the same server-owned countdown as the Overview. An expired
  // in-text countdown hides its line; the state word stays, and the next
  // backend status supplies any transition.
  const nowMs = Date.now();
  dev = resolveDisplayPlanDeviceSnapshot(dev, nowMs);
  renderHeroRows({ mounts, dev });
  const { reportButton } = mounts;
  const { reason } = dev.status;
  if (reportButton) {
    reportButton.hidden = reason?.offersProblemReport !== true;
    reportButton.onclick = reason?.offersProblemReport === true
      ? () => openContextualProblemReport({ deviceId, message: reason.text }) : null;
  }
};

const renderHeroRows = (params: {
  mounts: NonNullable<ReturnType<typeof getRow>>;
  dev: PlanDeviceSnapshot;
}): void => {
  const { mounts, dev } = params;
  mounts.stateEl.textContent = dev.status.label;
  mounts.row.dataset.stateKind = dev.status.kind;
  mounts.powerEl.textContent = dev.status.powerText ?? '';
  // The header has room for the setpoint sentence, so the fact line above it
  // carries only the reading; without one it is the card's fact line.
  const targetDetail = dev.status.targetDetail ?? '';
  if (mounts.factEl) {
    const factText = targetDetail !== '' && dev.status.reading?.kind === 'temperature'
      ? `${dev.status.reading.currentC.toFixed(1)} °C` : dev.status.factText ?? '';
    mounts.factEl.textContent = factText;
    mounts.factEl.hidden = factText === '';
  }
  if (mounts.targetEl) {
    mounts.targetEl.textContent = targetDetail;
    mounts.targetEl.hidden = targetDetail === '';
  }
  const reasonText = dev.status.reason?.text ?? '';
  mounts.reasonEl.textContent = reasonText;
  mounts.reasonEl.dataset.tone = dev.status.reason?.tone ?? 'neutral';
  mounts.reasonEl.hidden = reasonText === '';
  mounts.row.hidden = false;
};

export const hideDeviceDetailLiveStatus = (): void => {
  renderSequence += 1;
  const mounts = getRow();
  if (mounts) mounts.row.hidden = true;
};
