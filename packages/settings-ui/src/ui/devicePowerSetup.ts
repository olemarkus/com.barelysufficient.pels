import type { DevicePowerSetupEntry } from '../../../contracts/src/settingsUi/devices.ts';
import {
  findSetupEntry, readDevicePowerSetup, readMeteringSocketChoice,
  readSetupEntryWithSockets, type DevicePowerSetupView,
} from './devicePowerSetupSockets.ts';
import type { MdDialog } from '@material/web/dialog/dialog.js';
import { describeSetupReadbackError, readGuidedControls, renderGuidedReview, renderManagedSockets, type GuidedControls }
  from './guidedDeviceSetupPresentation.ts';
import {
  canReviewWiring, CHOOSE_SWITCH, hasSwitchChoice, hasUsableSwitch,
  sourceChangeWarning, sourceHelp, sourceOptions, switchOptions,
} from './devicePowerSetupChoices.ts';
import { mountDevicePowerHistoryImport } from './devicePowerHistoryImport.ts';
import { trackSetupSave } from './setupJourneyState.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { persistDeviceSetup, persistPowerLimitControl, type SetupDraft } from './devicePowerSetupWrites.ts';
import { applyManagedOptInLimit } from './deviceDetail/managedOptInLimit.ts';
import {
  canEnableLastResort, isLastResortOpen, isNowMeasured, LAST_RESORT_SENTENCE, offersLastResort, syncLastResort,
  typedPowerFigure, withPowerLimitIntent,
} from './devicePowerSetupLastResort.ts';
import { state } from './state.ts';
import { refreshDeviceTemperatureSetup, renderDeviceTemperatureSetup } from './deviceTemperatureSetup.ts';
import {
  buildDevicePowerSetupForm, readSelectValue, readSetupFields, renderSourceChangeNotice, setupControl, updateOptions,
  type SetupFields, type SetupPart,
} from './devicePowerSetupMarkup.ts';

export { acceptDevicePowerSetup, hasDevicePowerSetup, readDeviceSetupEntries } from './devicePowerSetupSockets.ts';

const companionTarget = (entry: DevicePowerSetupEntry | undefined) => entry?.usedBy;

export const devicePowerSetupHint = (deviceId: string): string | null => {
  const entry = findSetupEntry(deviceId);
  if (entry?.usedBy) {
    const targetName = findSetupEntry(entry.usedBy)?.name;
    return targetName ? `Used to measure ${formatDisplayDeviceName(targetName)}.` : 'Used as a power source.';
  }
  if (entry?.sourceId && !entry.sourceReady) {
    return readMeteringSocketChoice(entry, entry.sourceId)
      ? 'Waiting for a power reading from the metering socket.'
      : 'Metering socket unavailable. Choose another power source under Power.';
  }
  return null;
};

/** A saved choice that stopped working. Unlike the setup hint, it never blocks Managed. */
export const devicePowerSetupWarning = (deviceId: string): string | null => {
  const entry = findSetupEntry(deviceId);
  if (!entry) return null;
  if (entry.binarySwitchId && !entry.binarySwitches?.some(({ id }) => id === entry.binarySwitchId)) {
    return 'Selected on/off control unavailable. Check the device in Homey or change it under Setup.';
  }
  return null;
};

export const LAST_RESORT_NEEDS_MANAGED_HINT = 'Turn on Managed by PELS to use last-resort control.';

/** The last-resort line for a device card or page, which also says when Managed is missing. */
export const resolveLastResortHint = (
  setup: ReturnType<typeof readLastResortSetup>, managed: boolean,
): string | undefined => (
  setup?.maximumW !== undefined && !managed ? LAST_RESORT_NEEDS_MANAGED_HINT : setup?.hint
);

export const isLastResortOffered = (deviceId: string): boolean => (
  isLastResortOpen(findSetupEntry(deviceId))
);

export const offersLastResortWithoutMeter = (deviceId: string): boolean => {
  const entry = findSetupEntry(deviceId);
  return isLastResortOpen(entry) && !entry?.sourceId && !entry?.usedBy;
};

export function readLastResortSetup(deviceId: string) {
  const entry = findSetupEntry(deviceId);
  if (entry?.lastResortMaximumW === undefined || entry.sourceId) return undefined;
  if (canEnableLastResort(entry, entry.binarySwitchId ?? '')) {
    return {
      hint: LAST_RESORT_SENTENCE,
      maximumW: entry.lastResortMaximumW,
    };
  }
  return {
    hint: entry.lastResortAvailable === false && hasUsableSwitch(entry, entry.binarySwitchId ?? '')
      ? 'Now measured. Use the reading under Power.'
      : 'Check Power-limit control under Power.',
  };
}

export const readDevicePowerSetupDetail = (deviceId: string) => {
  const entry = findSetupEntry(deviceId);
  if (!entry) return undefined;
  return {
    lastResort: readLastResortSetup(deviceId),
  };
};

export const isLastResortConfigured = (deviceId: string): boolean => (
  readDevicePowerSetup().devices.some((entry) => (
    entry.id === deviceId && entry.lastResortMaximumW !== undefined && !entry.sourceId
  ))
);

export const isDeviceReservedBySetup = (deviceId: string): boolean => (
  Boolean(companionTarget(findSetupEntry(deviceId)))
);

const WAIT_FOR_READING = 'Meter saved. Make sure it’s on in Homey. Wait for its first power reading, then check again.';

const acceptedDraft = (entry: DevicePowerSetupEntry | undefined): SetupDraft => ({
  source: entry?.sourceId ?? '',
  switchId: entry?.binarySwitchId ?? '',
  lastResort: entry?.lastResortMaximumW !== undefined,
  maximum: entry?.lastResortMaximumW?.toString() ?? '',
});

const sameSetupDraft = (left: SetupDraft, right: SetupDraft): boolean => (
  left.source === right.source && left.switchId === right.switchId
  && left.lastResort === right.lastResort && left.maximum === right.maximum
);

function hasUnavailableEdit(entry: DevicePowerSetupEntry, draft: SetupDraft): boolean {
  const sourceUnavailable = Boolean(draft.source && draft.source !== entry.sourceId
    && readMeteringSocketChoice(entry, draft.source)?.state !== 'selectable');
  const switchUnavailable = Boolean(draft.switchId && draft.switchId !== entry.binarySwitchId
    && !hasUsableSwitch(entry, draft.switchId));
  return sourceUnavailable || switchUnavailable;
}

export const allowLastResortPriorityMove = (dragged: HTMLElement, related: HTMLElement): boolean => (
  isLastResortConfigured(dragged.dataset.deviceId ?? '') === isLastResortConfigured(related.dataset.deviceId ?? '')
);

function renderSwitchPart(
  part: NonNullable<SetupFields['binary']>, entry: DevicePowerSetupEntry | undefined, draft: SetupDraft,
  disabled: boolean, guided: boolean,
): void {
  const { select, field, help } = part;
  updateOptions(select, switchOptions(entry, draft.switchId, guided), draft.switchId);
  select.disabled = disabled;
  field.hidden = !entry || !hasSwitchChoice(entry);
  const switching = draft.switchId && draft.switchId !== CHOOSE_SWITCH;
  const prompt = guided ? 'Choose what PELS can switch off when power needs to be reduced.'
    : 'Choose which switch PELS uses for power limiting.';
  help.textContent = switching && !hasUsableSwitch(entry, draft.switchId)
    ? 'PELS cannot use this switch right now.' : prompt;
}

export type GuidedDeviceSetupActions = {
  refresh: () => Promise<boolean>;
  manage: (id: string, enabled: boolean) => Promise<boolean>;
  managedDisabledReason: (id: string) => string | null;
  offersHomeyEnergy: (id: string) => boolean;
  /** The ways to limit a device without a power reading, naming only those it has. */
  powerGuidance: (id: string) => string;
  simulation: () => boolean;
};

class DevicePowerSetupForm {
  private selectedId = '';
  private draft: SetupDraft | undefined;
  private awaitingReadback = false;
  private confirmedSetup: { homeId: DevicePowerSetupEntry['homeId']; draft: SetupDraft } | undefined;
  private saving = false;
  private reviewing = false;
  private status = '';
  private readonly historyImport;
  /** A device page's last-resort switch, the Power-limit control of a device without a power reading. */
  private readonly powerLimitSwitch: boolean;

  constructor(
    private readonly container: HTMLElement,
    private readonly fields: SetupFields,
    private readonly guided?: GuidedControls,
  ) {
    this.powerLimitSwitch = !guided && !fields.source && !fields.binary && fields.lastResort !== undefined;
    const { source, binary, lastResort, save } = fields;
    this.historyImport = mountDevicePowerHistoryImport(container, () => refreshDeviceSetup());
    if (source) source.select.onchange = () => this.edit();
    if (binary) binary.select.onchange = () => this.edit();
    if (lastResort) {
      lastResort.toggle.onchange = () => {
        this.edit();
        if (this.powerLimitSwitch) void this.switchPowerLimitControl(lastResort.toggle.selected);
      };
      lastResort.maximum.oninput = () => this.edit();
      if (this.powerLimitSwitch) lastResort.maximum.addEventListener('change', () => { void this.submit(); });
      lastResort.nowMeasuredAction.onclick = () => { void this.switchToMeasured(); };
    }
    if (this.powerLimitSwitch) save.hidden = true;
    save.onclick = () => {
      if (this.guided && !this.reviewing) {
        this.reviewing = true;
        this.status = '';
        this.render();
      } else {
        const operation = () => this.submit();
        if (this.guided) void trackSetupSave(`wiring:${this.selectedId}`, operation);
        else void operation();
      }
    };
    if (guided) {
      const { dismiss, dialog } = guided;
      dismiss.onclick = () => {
        if (this.reviewing) {
          this.reviewing = false;
          this.status = '';
          this.render();
        } else {
          void dialog.close();
        }
      };
      dialog.addEventListener('cancel', (event) => {
        if (this.saving) event.preventDefault();
      });
    }
  }

  open(id: string): void {
    const entry = findSetupEntry(id);
    if (!this.guided || !entry || this.saving) return;
    this.selectedId = id;
    this.confirmedSetup = undefined;
    this.clearDraft();
    this.status = '';
    this.reviewing = false;
    if (hasSwitchChoice(entry) && (!entry.configured || !hasUsableSwitch(entry, entry.binarySwitchId ?? ''))) {
      this.draft = { ...acceptedDraft(entry), switchId: CHOOSE_SWITCH };
    }
    this.render();
    void this.guided.dialog.show();
  }

  /** The saved setup as this form shows it; the Power-limit switch also shows control that awaits a maximum. */
  private accepted(entry: DevicePowerSetupEntry | undefined): SetupDraft {
    const draft = acceptedDraft(entry);
    return this.powerLimitSwitch ? withPowerLimitIntent(entry, draft) : draft;
  }

  /**
   * Power-limit control on is saved at once, so it holds until a valid maximum adds the grant; off removes both.
   * The switch stays locked while that write runs, so a quick off cannot be lost behind it.
   */
  private async switchPowerLimitControl(on: boolean): Promise<void> {
    const id = this.selectedId;
    let controlSaved = !on || state.controllableMap[id] === true;
    if (!controlSaved) {
      this.saving = true;
      this.render();
      controlSaved = await persistPowerLimitControl(id, true).finally(() => { this.saving = false; });
      if (!controlSaved) this.clearDraft();
      this.render();
    }
    if (controlSaved && !this.fields.save.disabled) await this.submit();
    else await refreshDeviceSetup();
  }

  private updateSave(entry: DevicePowerSetupView | undefined): void {
    const current = this.draft ?? this.accepted(entry);
    const { lastResort } = this.fields;
    const invalidLastResort = lastResort ? syncLastResort(lastResort, entry, current, !this.guided) : false;
    if (this.saving && lastResort) {
      lastResort.toggle.disabled = true;
      lastResort.maximum.disabled = true;
      lastResort.nowMeasuredAction.disabled = true;
    }
    this.fields.save.disabled = this.saving || !entry || (!this.confirmedReviewedSetup(current)
      && (invalidLastResort || !this.canSaveWiring(entry, current)));
  }

  private canSaveWiring(entry: DevicePowerSetupView, draft: SetupDraft): boolean {
    const wiringReady = this.guided ? canReviewWiring(entry, draft) : !sameSetupDraft(draft, this.accepted(entry));
    return !companionTarget(entry) && wiringReady && !hasUnavailableEdit(entry, draft);
  }

  private readCurrentDraft(entry: DevicePowerSetupEntry | undefined): SetupDraft {
    const accepted = this.accepted(entry);
    if (!this.confirmedSetup && this.awaitingReadback && this.draft && entry?.configured
      && sameSetupDraft(this.draft, accepted)) {
      this.clearDraft();
    }
    return this.draft ?? accepted;
  }

  show(deviceId: string | undefined): void {
    if (deviceId !== this.selectedId && !this.saving) {
      this.clearDraft();
      this.selectedId = deviceId ?? '';
    }
    this.render();
  }

  /** A device page's part shows only where it applies to that device. */
  private isShown(entry: DevicePowerSetupView | undefined): boolean {
    if (!entry || companionTarget(entry)) return false;
    if (this.fields.source) return entry.sources.length > 0 || Boolean(entry.sourceId);
    if (this.fields.binary) return hasSwitchChoice(entry);
    return offersLastResort(entry, this.draft ?? this.accepted(entry));
  }

  render(): void {
    const entry = readSetupEntryWithSockets(this.selectedId, Boolean(this.fields.source));
    if (!this.guided) {
      this.container.hidden = !this.isShown(entry);
      if (this.container.hidden) {
        this.historyImport?.hide();
        return;
      }
    }
    const current = this.readCurrentDraft(entry);
    const disabled = this.saving || !entry || Boolean(companionTarget(entry));
    const { source, binary, lastResort, details } = this.fields;
    details.hidden = !entry || this.reviewing;
    if (source) this.renderSource(source, entry, current, disabled);
    if (binary) renderSwitchPart(binary, entry, current, disabled, Boolean(this.guided));
    if (lastResort) {
      if (lastResort.toggle.selected !== current.lastResort) lastResort.toggle.selected = current.lastResort;
      if (lastResort.maximum.value !== current.maximum) lastResort.maximum.value = current.maximum;
    }
    if (this.guided) {
      this.renderPowerChoices(entry, current);
      const simulation = guidedActions?.simulation() === true;
      renderGuidedReview(this.guided, entry, current, this.reviewing, simulation, this.status);
      this.guided.dismiss.disabled = this.saving;
      this.fields.save.textContent = this.primaryActionLabel();
    }
    this.updateSave(entry);
  }

  private renderSource(
    part: NonNullable<SetupFields['source']>, entry: DevicePowerSetupView | undefined, draft: SetupDraft,
    disabled: boolean,
  ): void {
    const { field, select, help, sourceChange } = part;
    updateOptions(select, sourceOptions(entry, draft.source), draft.source);
    select.disabled = disabled;
    help.textContent = sourceHelp(entry, draft.source, Boolean(this.guided));
    renderSourceChangeNotice(sourceChange, sourceChangeWarning(entry, draft.source, Boolean(this.guided)));
    this.historyImport?.show(entry, draft.source, disabled || this.awaitingReadback);
    if (!this.guided) return;
    // Without a socket to choose, the ways that remain say it all.
    field.hidden = !draft.source && (entry?.ownPowerW !== undefined
      || (entry?.sources.length === 0 && this.offersPowerChoices(entry, draft)));
    select.hidden = !draft.source && entry?.sources.length === 0;
    renderManagedSockets(part.managedSockets, entry, this.saving, (id) => { void this.releaseSocket(id); });
  }

  private offersHomeyEnergy(draft: SetupDraft): boolean {
    return !draft.source && !draft.lastResort && guidedActions?.offersHomeyEnergy(this.selectedId) === true;
  }

  private offersPowerChoices(entry: DevicePowerSetupEntry | undefined, draft: SetupDraft): boolean {
    return this.offersHomeyEnergy(draft) || offersLastResort(entry, draft);
  }

  private renderPowerChoices(entry: DevicePowerSetupEntry | undefined, draft: SetupDraft): void {
    const choices = this.fields.powerChoices;
    if (!choices) return;
    choices.homeyEnergy.hidden = !this.offersHomeyEnergy(draft);
    choices.heading.hidden = !this.offersPowerChoices(entry, draft);
    choices.heading.textContent = guidedActions?.powerGuidance(this.selectedId) ?? '';
  }

  private primaryActionLabel(): string {
    if (!this.reviewing) return 'Review setup';
    return this.status === WAIT_FOR_READING ? 'Check meter' : 'Add to PELS';
  }

  private async releaseSocket(id: string): Promise<void> {
    const entry = findSetupEntry(this.selectedId);
    if (this.saving || !entry || !guidedActions || readMeteringSocketChoice(entry, id)?.state !== 'managed') return;
    this.saving = true;
    this.status = '';
    this.render();
    try {
      const refreshed = await guidedActions.manage(id, false) && await guidedActions.refresh();
      const accepted = refreshed ? findSetupEntry(entry.id) : undefined;
      if (accepted && readMeteringSocketChoice(accepted, id)?.state === 'selectable') {
        this.confirmedSetup = undefined;
        this.draft = { ...(this.draft ?? acceptedDraft(entry)), source: id };
      } else {
        this.status = 'Could not confirm the socket is ready to use as a meter. Try again or choose another socket.';
      }
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private clearDraft(): void {
    this.draft = undefined;
    this.awaitingReadback = false;
  }

  /** The edited parts over the saved setup; parts this form does not show stay as saved. */
  private edit(): void {
    if (this.saving) return;
    const entry = findSetupEntry(this.selectedId);
    const { source, binary, lastResort } = this.fields;
    const draft = { ...this.accepted(entry), ...this.draft };
    this.awaitingReadback = false;
    this.confirmedSetup = undefined;
    const turnedOn = lastResort?.toggle.selected === true && !draft.lastResort;
    const maximum = lastResort ? lastResort.maximum.value : draft.maximum;
    this.draft = {
      source: source ? readSelectValue(source.select) : draft.source,
      switchId: binary ? readSelectValue(binary.select) : draft.switchId,
      lastResort: lastResort ? lastResort.toggle.selected : draft.lastResort,
      maximum: turnedOn && maximum === '' ? typedPowerFigure(this.selectedId) : maximum,
    };
    this.status = '';
    this.render();
  }

  /** Hand a last-resort relay that is now measured to ordinary power limiting. */
  private async switchToMeasured(): Promise<void> {
    const entry = findSetupEntry(this.selectedId);
    if (!entry || this.saving || !isNowMeasured(entry)) return;
    this.saving = true;
    this.render();
    try {
      const draft = { ...acceptedDraft(entry), lastResort: false, maximum: '' };
      if (await persistDeviceSetup(readDevicePowerSetup(), entry, draft)) {
        await applyManagedOptInLimit(entry.id, () => {}, () => true);
      }
      this.clearDraft();
      await refreshDeviceSetup();
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private confirmedReviewedSetup(draft: SetupDraft) {
    const confirmed = this.confirmedSetup;
    return this.reviewing && confirmed && sameSetupDraft(draft, confirmed.draft) ? confirmed : undefined;
  }

  private async submit(): Promise<void> {
    const entry = findSetupEntry(this.selectedId);
    if (!entry || this.fields.save.disabled) return;
    const current = this.draft ?? this.accepted(entry);
    const confirmed = this.confirmedReviewedSetup(current);
    this.saving = true;
    this.render();
    try {
      if (confirmed) await this.finishGuided(confirmed.homeId, confirmed.draft, true);
      else await this.save(entry, current);
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async save(entry: DevicePowerSetupEntry, current: SetupDraft): Promise<void> {
    const maximum = !current.source && current.lastResort ? Number(current.maximum) : undefined;
    const submitted = { ...current, lastResort: maximum !== undefined, maximum: maximum?.toString() ?? '' };
    // The Power-limit switch turned off turns that setting off too; other forms leave it alone.
    const saved = await persistDeviceSetup(readDevicePowerSetup(), entry, submitted)
      && (!this.powerLimitSwitch || submitted.lastResort || state.controllableMap[entry.id] !== true
        || await persistPowerLimitControl(entry.id, false));
    if (saved) {
      this.draft = submitted;
      this.awaitingReadback = true;
    }
    if (this.guided) await this.finishGuided(entry.homeId, submitted, saved);
    else await refreshDeviceSetup();
  }

  private async finishGuided(
    homeId: DevicePowerSetupEntry['homeId'], submitted: SetupDraft, saved: boolean,
  ): Promise<void> {
    if (!guidedActions || !this.guided) return;
    const deviceId = this.selectedId;
    const refreshed = await guidedActions.refresh();
    const accepted = findSetupEntry(deviceId);
    const readback = refreshed && accepted?.homeId === homeId ? accepted : undefined;
    if (!saved || !readback?.configured || !sameSetupDraft(submitted, acceptedDraft(readback))) {
      if (readback) this.confirmedSetup = undefined;
      this.status = describeSetupReadbackError(submitted, readback && acceptedDraft(readback));
      return;
    }
    this.confirmedSetup = { homeId, draft: submitted };
    this.draft = submitted;
    this.awaitingReadback = false;
    if (readback.sourceId && !readback.sourceReady) {
      this.status = WAIT_FOR_READING;
      return;
    }
    if (!await guidedActions.manage(deviceId, true)) {
      this.status = describeManagementRefusal(deviceId, guidedActions);
      return;
    }
    await this.guided.dialog.close();
  }
}

const describeManagementRefusal = (id: string, actions: GuidedDeviceSetupActions): string => (
  devicePowerSetupHint(id) ?? actions.managedDisabledReason(id)
  ?? 'Could not confirm that PELS is managing this device. Try again.'
);

let refreshDeviceSetup: () => Promise<void> = async () => {};
let guidedActions: GuidedDeviceSetupActions | undefined;
const setupForms = new WeakMap<HTMLElement, DevicePowerSetupForm>();

function formFor(
  container: HTMLElement, parts: readonly SetupPart[], guided?: GuidedControls,
): DevicePowerSetupForm | undefined {
  const existing = setupForms.get(container);
  if (existing) return existing;
  const host = container.querySelector<HTMLElement>('[data-setup-host]') ?? container;
  if (!setupControl(host, 'details')) buildDevicePowerSetupForm(host, container.id, parts, !guided);
  const fields = readSetupFields(container);
  if (!fields) return undefined;
  if (guided) fields.save.id = `${container.id}-save`;
  const form = new DevicePowerSetupForm(container, fields, guided);
  setupForms.set(container, form);
  return form;
}

/** Each part of a device's setup, in the device-page section it belongs to. */
const DEVICE_PAGE_PARTS: readonly (readonly [string, SetupPart])[] = [
  ['device-detail-power-meter', 'source'],
  ['device-detail-binary-switch', 'switch'],
  ['device-detail-last-resort', 'lastResort'],
];

const devicePageContainers = (): HTMLElement[] => DEVICE_PAGE_PARTS.flatMap(([id]) => {
  const container = document.getElementById(id);
  return container ? [container] : [];
});

/** Give the setup forms, on the Devices page and on a device's own page, what they act through. */
export function connectDevicePowerSetup(actions: GuidedDeviceSetupActions): void {
  guidedActions = actions;
  refreshDeviceSetup = async () => { await actions.refresh(); };
}

export function renderDevicePowerSetup(): void {
  devicePageContainers().forEach((container) => setupForms.get(container)?.render());
  refreshDeviceTemperatureSetup();
  const dialog = document.querySelector<MdDialog>('#device-power-setup');
  if (dialog?.open) setupForms.get(dialog)?.render();
}

export function openGuidedDeviceSetup(id: string): void {
  const dialog = document.querySelector<MdDialog>('#device-power-setup');
  const guided = dialog && readGuidedControls(dialog);
  if (guided) formFor(guided.dialog, ['source', 'switch', 'powerChoices', 'lastResort'], guided)?.open(id);
}

/** Show the setup parts for the device whose page is open, or hide them. */
export function renderDeviceDetailPowerSetup(deviceId: string | undefined): void {
  for (const [id, part] of DEVICE_PAGE_PARTS) {
    const container = document.getElementById(id);
    if (container) formFor(container, [part])?.show(deviceId);
  }
  renderDeviceTemperatureSetup(deviceId, readDevicePowerSetup, () => refreshDeviceSetup());
}
