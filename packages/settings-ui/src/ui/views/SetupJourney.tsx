import { resolveSetupGuidance, type SetupGuidance } from '../setupGuidance.ts';
import type { SetupDevice } from '../setupJobs.ts';
import type { DeviceDetailFocus } from '../cardActivation.ts';
import { nextSetupStep, type SetupPath } from '../setupPathModel.ts';
import type { SolarSetupAction } from '../setupDevices.ts';
import { CHARGING_BREAKS_HINT, CHARGING_BREAKS_LABEL } from '../chargingBreaksRecommendation.ts';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { MdSwitchElement } from '../dom.ts';
import type { SetupGoalChoices } from '../setupGoals.ts';
import type { SetupBatteryGoal } from '../setupBatteryPlan.ts';
import { setupPriorityReviewNote, type SetupPriorityFraming } from '../setupPriorityStep.ts';
import { BATTERY_PLAN_ORDER_LINE } from './ContinuousBatteryPlan.tsx';
import { AppBar } from './AppBar.tsx';
import {
  MdDecimalField,
  MdFilledButton, MdFilledTonalButton, MdTextButton, MdSwitch, readSwitchSelected,
} from './materialWebJSX.tsx';

export type SetupDeviceChoice = {
  id: string;
  name: string;
  detail: string;
  managed: boolean;
  /** The card can turn Managed by PELS on or off; where it cannot, its row is locked and the hint says why. */
  canManage: boolean;
  /** Setup is loading or saving: the switches wait and their rows dim until it settles. */
  busy: boolean;
  hint: string | null;
  /** "Avoid charging breaks" as saved, on a managed charger on 15-minute prices; `null` where it is not shown. */
  chargingBreaks: boolean | null;
  hasDevicePage: boolean;
};

export type SetupDeviceChoices = { state: 'loading' | 'unavailable' }
  | { state: 'ready'; devices: readonly SetupDeviceChoice[] };

type SetupDevicePickerProps = {
  choices: SetupDeviceChoices;
  deviceSetupAvailable?: boolean;
  onManaged: (id: string, value: boolean) => void;
  onChargingBreaks: (id: string, value: boolean) => void;
  onOpen: (id: string, focus: DeviceDetailFocus) => void;
  onRetry: () => void;
};

// A locked switch's row reads as locked, as on the device page. The Managed hint sits
// below the row rather than in it, so the reason a device cannot be managed stays legible.
const switchRowClass = (locked: boolean): string => (
  locked ? 'md-switch-row md-switch-row--disabled' : 'md-switch-row'
);

const ChargingBreaksSwitch = ({ device, onChange }: {
  device: SetupDeviceChoice;
  onChange: SetupDevicePickerProps['onChargingBreaks'];
}) => {
  const selected = device.chargingBreaks === true;
  // Every draw shows the stored choice: after a failed write the prop is unchanged, so
  // Preact would leave the switch where the owner flipped it.
  const toggle = useRef<MdSwitchElement>(null);
  useLayoutEffect(() => {
    if (toggle.current) toggle.current.selected = selected;
  });
  return <label class={switchRowClass(device.busy)}>
    <MdSwitch ref={toggle} selected={selected} disabled={device.busy}
      aria-label={`${CHARGING_BREAKS_LABEL} for ${device.name}`}
      onChange={(event: Event) => onChange(device.id, readSwitchSelected(event))} />
    <span class="md-switch-row__content">
      <span class="md-switch-row__label pels-text-settings-label">{CHARGING_BREAKS_LABEL}</span>
      <small class="field__hint">{CHARGING_BREAKS_HINT}</small>
    </span>
  </label>;
};

export const SetupDevicePicker = (props: SetupDevicePickerProps) => (
  <div class="setup-journey__devices">
    {props.choices.state === 'loading' && <p>Loading devices…</p>}
    {props.choices.state === 'unavailable' && <>
      <p>Device setup could not be read.</p>
      <MdTextButton type="button" onClick={props.onRetry}>Try again</MdTextButton>
    </>}
    {props.choices.state === 'ready' && props.choices.devices.map((device) => (
      <section class="pels-surface-card setup-journey__device" key={device.id} data-device-id={device.id}>
        <h3 class="plan-card__title">{device.name}</h3>
        <p class="pels-card-supporting">{device.detail}</p>
        <div>
          <label class={switchRowClass(device.busy || !device.canManage)}>
            <MdSwitch selected={device.managed} disabled={device.busy || !device.canManage}
              aria-label={`Manage ${device.name}`}
              onChange={(event: Event) => props.onManaged(device.id, readSwitchSelected(event))} />
            <span class="md-switch-row__content">
              <span class="md-switch-row__label pels-text-settings-label">Managed by PELS</span>
            </span>
          </label>
          {device.hint && <small class="field__hint">{device.hint}</small>}
          {device.chargingBreaks !== null && <ChargingBreaksSwitch device={device} onChange={props.onChargingBreaks} />}
        </div>
        {device.hasDevicePage && <MdTextButton type="button"
          onClick={() => props.onOpen(device.id, 'top')}>Device settings</MdTextButton>}
      </section>
    ))}
    {props.choices.state === 'ready' && props.choices.devices.length === 0
      && !props.deviceSetupAvailable && <p>No suitable devices found. Check the devices available in Homey.</p>}
  </div>
);

type SetupGoalPickerProps = {
  choices: SetupGoalChoices;
  preferSolar?: boolean;
  busy: boolean;
  onPrice: (id: string, enabled: boolean) => void;
  onNewSmartTask: (id: string) => void;
  onOpenSmartTask: (id: string) => void;
  /** Turn a battery's plan on with this usable capacity (kWh), or off (`null`). */
  onBatteryPlan: (id: string, enabled: boolean, capacityKWh: number | null) => Promise<void>;
  onOpen: (id: string, focus: DeviceDetailFocus) => void;
  onRetry: () => void;
};

type SolarGoalProps = {
  id: string;
  name: string;
  solar: SolarSetupAction;
  onOpen: (id: string, focus: DeviceDetailFocus) => void;
};

const SolarGoal = ({ id, name, solar, onOpen }: SolarGoalProps) => <>
  <MdTextButton type="button" aria-label={`${solar.actionLabel} for ${name}`} onClick={() => onOpen(id, solar.focus)}>
    {solar.actionLabel}
  </MdTextButton>
  {solar.hint && <p class="pels-card-supporting">{solar.hint}</p>}
</>;

// The same bounds as the battery page's capacity field and the setting's parser.
const parseCapacity = (value: string): number | null => {
  const capacity = Number(value);
  return value.trim() !== '' && Number.isFinite(capacity) && capacity >= 0.1 && capacity <= 500 ? capacity : null;
};

const formatCapacity = (kWh: number): string => `${Number(kWh.toFixed(2))} kWh`;

type BatteryGoalProps = {
  id: string;
  name: string;
  goal: Extract<SetupBatteryGoal, { state: 'ready' }>;
  busy: boolean;
  onBatteryPlan: SetupGoalPickerProps['onBatteryPlan'];
  onOpen: SetupGoalPickerProps['onOpen'];
};

/**
 * Plan charging with PELS, as the battery's device page names it. The plan
 * needs the battery's usable capacity, so the switch waits for one: a saved
 * capacity fills the field, and a battery never saved starts empty rather than
 * on a size PELS would only be guessing.
 */
const BatteryGoal = ({ id, name, goal, busy, onBatteryPlan, onOpen }: BatteryGoalProps) => {
  const [draft, setDraft] = useState(goal.capacityKWh === null ? '' : String(goal.capacityKWh));
  const [error, setError] = useState<string | null>(null);
  const capacity = parseCapacity(draft);
  const invalid = draft.trim() !== '' && capacity === null;
  return <>
    <label class="md-switch-row">
      {/* Material owns the checkbox state. Remount after a failed save so its
          native checkbox also returns to the unchanged accepted value. */}
      <MdSwitch key={error ?? 'saved'} selected={goal.enabled} disabled={busy || (!goal.enabled && capacity === null)}
        aria-label={`Plan charging with PELS for ${name}`}
        onChange={(event: Event) => {
          const enabled = readSwitchSelected(event);
          setError(null);
          void onBatteryPlan(id, enabled, enabled ? capacity : null).catch((caught: unknown) => {
            setError(caught instanceof Error && caught.message ? caught.message : 'Battery plan could not be saved. Try again.');
          });
        }} />
      <span class="md-switch-row__label pels-text-settings-label">Plan charging with PELS</span>
    </label>
    <p class="pels-card-supporting">
      PELS plans charging and household supply around your prices and solar. With planning off, PELS stores spare solar and otherwise uses the battery for your home, down to the minimum reserve.
    </p>
    {!goal.enabled && (
      <MdDecimalField class="setup-journey__battery-capacity" label="Usable capacity (kWh)" min="0.1" max="500" step="0.1" value={draft} disabled={busy}
        aria-label={`Usable capacity of ${name} in kWh`}
        {...(invalid ? { error: true, 'error-text': 'Enter 0.1 to 500 kWh.' } : {})}
        supporting-text="From your battery’s specification. PELS needs it to plan."
        onInput={(event: Event) => setDraft((event.currentTarget as HTMLInputElement).value)} />
    )}
    {goal.enabled && goal.othersPlanned && <p class="pels-card-supporting">{BATTERY_PLAN_ORDER_LINE}</p>}
    {goal.enabled && goal.capacityKWh !== null && (
      <p class="pels-card-supporting">
        {`Planned for ${formatCapacity(goal.capacityKWh)} usable capacity.`}
        {goal.simulating ? ' The plan runs once you start managing.' : ''}
      </p>
    )}
    {error && <p role="alert" class="pels-notice-warning">{error}</p>}
    {error && <MdTextButton type="button" data-settings-target="electricity-prices" data-setup-journey="prices">Electricity prices</MdTextButton>}
    <MdTextButton type="button" aria-label={`Device settings for ${name}`} onClick={() => onOpen(id, 'top')}>
      Device settings
    </MdTextButton>
  </>;
};

const BatteryGoalState = ({ id, name, goal, busy, onBatteryPlan, onOpen }: Omit<BatteryGoalProps, 'goal'> & {
  goal: SetupBatteryGoal;
}) => {
  if (goal.state === 'price_schedule') return <>
    <p class="pels-card-supporting">{goal.summary ?? 'Choose a charge target or trade stored energy with electricity prices.'}</p>
    <MdTextButton type="button" disabled={busy} onClick={() => onOpen(id, 'battery-price-schedule')}>
      Battery price scheduling
    </MdTextButton>
  </>;
  if (goal.state === 'ready') {
    // Keyed by the saved capacity, so a capacity that arrives or changes refills the field.
    return <>
      <p class="pels-card-supporting">{goal.enabled ? 'Battery plan is on' : 'Ready to configure'}</p>
      <BatteryGoal key={`${id}:${goal.capacityKWh ?? ''}`} id={id} name={name} goal={goal} busy={busy}
        onBatteryPlan={onBatteryPlan} onOpen={onOpen} />
    </>;
  }
  if (goal.state === 'loading') return <p class="pels-card-supporting">Loading battery plan…</p>;
  if (goal.state === 'observe_only') return <>
    <p class="pels-card-supporting">PELS can only observe this battery.</p>
    <p class="pels-card-supporting">{goal.reason}</p>
  </>;
  if (goal.state === 'unavailable') return <p class="pels-card-supporting">Battery plan settings could not be read.</p>;
  return <>
    <p class="pels-card-supporting">Needs setup. {goal.reason}</p>
    <MdTextButton type="button" aria-label={`Device settings for ${name}`} onClick={() => onOpen(id, goal.focus)}>
      Device settings
    </MdTextButton>
  </>;
};

export const SetupGoalPicker = (props: SetupGoalPickerProps) => (
  <div class="setup-journey__devices">
    {props.choices.state === 'loading' && <p>Loading devices…</p>}
    {props.choices.state === 'unavailable' && <>
      <p>Device setup could not be read.</p>
      <MdTextButton type="button" onClick={props.onRetry}>Try again</MdTextButton>
    </>}
    {props.choices.state === 'ready' && props.choices.devices.map((device) => (
      <section class="pels-surface-card setup-journey__device" key={device.id} data-device-id={device.id}>
        <h3 class="plan-card__title">{device.name}</h3>
        {device.powerReadingWays && <>
          <p class="pels-card-supporting">
            A smart task can run it in the cheapest hours once PELS knows its power. {device.powerReadingWays}
          </p>
          <MdTextButton type="button" aria-label={`Device settings for ${device.name}`}
            onClick={() => props.onOpen(device.id, 'power')}>Device settings</MdTextButton>
        </>}
        {props.preferSolar && device.solar && <SolarGoal id={device.id} name={device.name} solar={device.solar}
          onOpen={props.onOpen} />}
        {device.price && <>
          <label class="md-switch-row">
            <MdSwitch selected={device.price.enabled} disabled={props.busy}
              aria-label={`Price-based control for ${device.name}`}
              onChange={(event: Event) => props.onPrice(device.id, readSwitchSelected(event))} />
            <span class="md-switch-row__label pels-text-settings-label">Price-based control</span>
          </label>
          <p class="pels-card-supporting">Raises the temperature a little in cheap hours and lowers it in expensive ones.</p>
        </>}
        {device.smartTask?.state === 'none' && <>
          <p class="pels-card-supporting">{device.smartTask.charger
            ? 'A smart task charges to the level you set by a ready-by time, in the cheapest hours.'
            : 'A smart task reaches the goal you set by a ready-by time, in the cheapest hours.'}</p>
          <MdTextButton type="button" disabled={props.busy} aria-label={`New smart task for ${device.name}`}
            onClick={() => props.onNewSmartTask(device.id)}>
            New smart task
          </MdTextButton>
        </>}
        {device.smartTask?.state === 'open' && <>
          <p class="pels-card-supporting">{device.smartTask.summary}</p>
          <MdTextButton type="button" aria-label={`View the smart task for ${device.name}`}
            onClick={() => props.onOpenSmartTask(device.id)}>View task</MdTextButton>
        </>}
        {!props.preferSolar && device.solar && <SolarGoal id={device.id} name={device.name} solar={device.solar} onOpen={props.onOpen} />}
        {device.battery && <BatteryGoalState id={device.id} name={device.name} goal={device.battery} busy={props.busy}
          onBatteryPlan={props.onBatteryPlan} onOpen={props.onOpen} />}
      </section>
    ))}
  </div>
);

export type SetupHardCapChoice = {
  label: string;
  detail: string;
  canKeep: boolean;
  onKeep: () => void;
  onChange: () => void;
};

/** The optional Main fuse visit's offer and the action that switches the fuse on. */
export type SetupMainFuseOffer = {
  text: string;
  /** `null` while the form's Main fuse switch is already on. */
  onSet: (() => void) | null;
};

export type SetupJourneyHeaderProps = {
  title: string;
  /** The required steps done; `null` on the optional page, which is not one of them. */
  progress: string | null;
  detail: string | null;
  busy: boolean;
  canContinue: boolean;
  error: string | null;
  meterHelp: boolean;
  onReviewBatterySetup?: () => void;
  fluviusHelp: boolean;
  continueLabel: string;
  /** `false` on `Choose what PELS does` once setup is finished: there is no journey to go back to or on with. */
  journeyActions: boolean;
  onContinue: () => void;
  onCheckMeter: () => void;
  quarterHourAdvice: string | null;
  onQuarterHour: () => void;
  onDismissQuarterHour: (() => void) | null;
  capacityOffAction: boolean;
  onCapacityOff: () => void;
  onEnablePeakHours: (() => void) | null;
  hardCapChoice: SetupHardCapChoice | null;
  mainFuseOffer: SetupMainFuseOffer | null;
  /** The setup step still open when the simulation banner sent someone here; `null` hides the way out. */
  simulationExitStep: string | null;
  onOpenSimulation: () => void;
};

const SetupJourneyActions = ({
  busy, canContinue, continueLabel, onContinue, onEnablePeakHours,
}: Pick<SetupJourneyHeaderProps, 'busy' | 'canContinue' | 'continueLabel' | 'onContinue' | 'onEnablePeakHours'>) => (
  <div class="setup-recommendation-card__actions">
    <MdTextButton type="button" data-settings-target="recommendations">Back to setup</MdTextButton>
    {onEnablePeakHours === null ? (
      <MdFilledButton type="button" disabled={busy || !canContinue} onClick={onContinue}>
        {busy ? 'Saving…' : continueLabel}
      </MdFilledButton>
    ) : <>
      <MdTextButton type="button" disabled={busy || !canContinue} onClick={onContinue}>
        {continueLabel}
      </MdTextButton>
      <MdFilledButton type="button" disabled={busy} onClick={onEnablePeakHours}>
        {busy ? 'Saving…' : 'Turn on Peak demand target'}
      </MdFilledButton>
    </>}
  </div>
);

// Tonal, on its own row below the step's actions and any peak action: setting
// the fuse is the visit's offer, and Continue still skips it.
const SetupMainFuseAction = ({ offer, busy }: { offer: SetupMainFuseOffer | null; busy: boolean }) => (
  offer?.onSet ? (
    <div class="setup-recommendation-card__actions">
      <MdFilledTonalButton type="button" disabled={busy} onClick={offer.onSet}>
        Set main fuse
      </MdFilledTonalButton>
    </div>
  ) : null
);

export const SetupJourneyHeader = (props: SetupJourneyHeaderProps) => (
  <section class="pels-surface-card setup-journey" aria-label="Setup progress">
    <div class="setup-recommendation-card__header">
      <h3 class="plan-card__title">{props.title}</h3>
      {props.progress !== null && <span class="plan-chip plan-chip--muted">{props.progress}</span>}
    </div>
    {props.detail && <p class="pels-card-supporting">{props.detail}</p>}
    {props.mainFuseOffer && <p class="pels-card-supporting" data-setup-main-fuse-offer>{props.mainFuseOffer.text}</p>}
    {/* Tonal, not text: while it shows, Continue is disabled, so this is the
        step's next action and must not read as a peer of Back to setup. */}
    {props.capacityOffAction && (
      <div class="setup-recommendation-card__actions">
        <MdFilledTonalButton type="button" disabled={props.busy} onClick={props.onCapacityOff}>
          Turn off Peak demand target
        </MdFilledTonalButton>
      </div>
    )}
    {props.quarterHourAdvice && <div>
      <p class="pels-card-supporting">{props.quarterHourAdvice}</p>
      <div class="setup-recommendation-card__actions">
        <MdTextButton type="button" disabled={props.busy} onClick={props.onQuarterHour}>Use 15-minute average</MdTextButton>
        {props.onDismissQuarterHour && (
          <MdTextButton type="button" disabled={props.busy} onClick={props.onDismissQuarterHour}>Dismiss</MdTextButton>
        )}
      </div>
    </div>}
    {props.onReviewBatterySetup && (
      <MdTextButton type="button" disabled={props.busy} onClick={props.onReviewBatterySetup}>Review battery setup</MdTextButton>
    )}
    {props.meterHelp && <MdTextButton type="button" onClick={props.onCheckMeter}>Check meter</MdTextButton>}
    {props.fluviusHelp && <a href="https://www.fluvius.be/nl/meters-en-meterstanden/maak-je-meter-slim" target="_blank" rel="noopener noreferrer">Activate the Fluvius P1 port</a>}
    {props.simulationExitStep !== null && <div>
      <p class="pels-card-supporting">Continue setup with {props.simulationExitStep} before you start managing, or turn off simulation now.</p>
      <div class="setup-recommendation-card__actions">
        <MdTextButton type="button" onClick={props.onOpenSimulation}>Open Simulation mode</MdTextButton>
      </div>
    </div>}
    {props.error && <p role="alert" class="pels-notice-warning">{props.error}</p>}
    {props.hardCapChoice !== null && <div class="setup-recommendation-card__actions setup-journey__hard-cap">
      <MdFilledTonalButton
        type="button"
        disabled={props.busy || !props.hardCapChoice.canKeep}
        onClick={props.hardCapChoice.onKeep}
      >
        Keep {props.hardCapChoice.label}
      </MdFilledTonalButton>
      <MdTextButton type="button" disabled={props.busy} onClick={props.hardCapChoice.onChange}>
        Change peak demand target
      </MdTextButton>
    </div>}
    {props.journeyActions && <SetupJourneyActions {...props} />}
    <SetupMainFuseAction offer={props.mainFuseOffer} busy={props.busy} />
  </section>
);

export type SetupReviewDevice = SetupDevice & {
  status: string | null; configuration: readonly string[];
  /** A battery PELS can only watch: its status says so, and it waits for no job. */
  watchOnly: boolean;
};

export const resolveReviewNoJobNote = (guidance: SetupGuidance): string | null => {
  if (guidance.kind === 'configured' || guidance.kind === 'unchecked') return null;
  if (guidance.kind === 'blocked') return 'No device has a job PELS can act on yet. Complete device setup first.';
  return guidance.kind === 'goals'
    ? 'No device has a job yet, so PELS has nothing to control. Choose what PELS does to give one a job.'
    : 'No device has a job yet, so PELS has nothing to control. Turn on a power limit, '
      + 'or manage a device that can follow prices, take a Smart task or use solar.';
};

export type SetupReviewProps = {
  path: SetupPath | null;
  activeMode: string | null;
  priorityFraming: SetupPriorityFraming;
  intentLabel?: string;
  meterSummary: string | null;
  pricePreview?: string | null;
  previewPending?: boolean;
  waitingDevices?: boolean;
  devices: readonly SetupReviewDevice[];
  busy: boolean;
  error: string | null;
  solarNote: string | null;
  onRetry?: () => void;
  onStart: () => void;
  onContinue: () => void;
  /** Whether the Goals page offers an action that can give a device a job. */
  hasGoalActions: boolean;
  /** Back to `Choose what PELS does` while a managed device is listed there. */
  onChooseGoals: (() => void) | null;
  onOpenDevice?: (id: string, focus: DeviceDetailFocus) => void;
};

const PreviewDetails = (props: SetupReviewProps & { path: SetupPath }) => {
  if (props.path.priceOnly) return <>
    <p class="pels-card-supporting">{props.pricePreview ?? 'Waiting for a price for the current period.'}</p>
    {props.previewPending && <p class="pels-card-supporting">Waiting for the device preview.</p>}
    {props.waitingDevices && !props.previewPending && <p class="pels-card-supporting">
      You can start with the devices that are ready. PELS will manage each waiting device when its price plan is ready.
    </p>}
  </>;
  const priorityNote = setupPriorityReviewNote(props.priorityFraming);
  return priorityNote && props.activeMode !== null && props.devices.length > 1
    ? <p class="pels-card-supporting">{priorityNote}</p> : null;
};

const reviewButtons = (props: SetupReviewProps & { path: SetupPath }, guidance: SetupGuidance) => {
  const guide = props.path.simulating && !props.path.priceOnly && !nextSetupStep(props.path);
  const choose = guide && guidance.kind === 'goals' && props.onChooseGoals;
  const primaryDeviceId = guide && guidance.kind === 'blocked' && props.onOpenDevice ? guidance.deviceId : null;
  return {
    ChooseButton: choose ? MdFilledButton : MdTextButton,
    StartButton: choose || primaryDeviceId !== null ? MdTextButton : MdFilledButton,
    primaryDeviceId,
  };
};

const ReviewPanel = (props: SetupReviewProps & { path: SetupPath }) => {
  const complete = !nextSetupStep(props.path);
  const guidance = resolveSetupGuidance(props.devices, props.hasGoalActions);
  const note = resolveReviewNoJobNote(guidance);
  const { ChooseButton, StartButton, primaryDeviceId } = reviewButtons(props, guidance);
  return (
    <section class="pels-surface-card setup-journey">
      <h3 class="plan-card__title">{props.path.simulating ? 'Simulation mode is on' : 'Simulation mode is off'}</h3>
      {props.path.simulating && <p class="pels-card-supporting">
        PELS shows what it would do without changing your devices. Start managing lets it act on the controls you set.
      </p>}
      <dl class="setup-journey__summary">
        {props.intentLabel && <div><dt>Setup goal</dt><dd>{props.intentLabel}</dd></div>}
        {props.activeMode !== null && <div><dt>Active mode</dt><dd>{props.activeMode}</dd></div>}
        {props.path.steps.filter((step) => step.id !== 'devices').map((step) => (
          <div key={step.id}><dt>{step.title}</dt><dd>{step.id === 'power' && step.status === 'done' ? props.meterSummary ?? step.detail : step.detail}</dd></div>
        ))}
      </dl>
      <PreviewDetails {...props} />
      {props.devices.map((device) => {
        const { job } = device;
        const DeviceButton = device.id === primaryDeviceId ? MdFilledButton : MdTextButton;
        return (
          <div class="setup-journey__review-device" data-device-id={device.id} key={device.id}>
            <strong>{device.name}</strong>
            {device.configuration.map((line) => <p class="pels-card-supporting" key={line}>{line}</p>)}
            {((job.kind === 'none' && !device.watchOnly) || job.kind === 'configured') && <p class="pels-card-supporting">
              {job.kind === 'configured' ? job.description : 'Nothing for PELS to do yet'}
            </p>}
            {job.kind === 'blocked' && <p class="pels-card-supporting">{job.hint}</p>}
            {device.status && <p class="pels-card-supporting">{device.status}</p>}
            {job.kind === 'blocked' && props.onOpenDevice && (
              <DeviceButton type="button" disabled={props.busy}
                onClick={() => props.onOpenDevice?.(device.id, job.focus)}>
                {job.label}
              </DeviceButton>
            )}
          </div>
        );
      })}
      {props.path.offersEvCharger && (
        <MdTextButton type="button" data-settings-target="devices" data-setup-journey="devices">
          Choose an EV charger (optional)
        </MdTextButton>
      )}
      {note && <p class="pels-notice-info" data-setup-review="no-job">{note}</p>}
      {props.onChooseGoals && (
        <div class="setup-recommendation-card__actions">
          <ChooseButton type="button" disabled={props.busy} onClick={props.onChooseGoals}>
            Choose what PELS does
          </ChooseButton>
        </div>
      )}
      {props.solarNote && <p class="pels-notice-info">{props.solarNote}</p>}
      {props.error && <p role="alert" class="pels-notice-warning">{props.error}</p>}
      <div class="setup-recommendation-card__actions">
        {complete && props.path.simulating && (
          <StartButton type="button" disabled={props.busy || props.previewPending} onClick={props.onStart}>
            {props.busy ? 'Starting…' : 'Start managing'}
          </StartButton>
        )}
        {!complete && <MdFilledButton type="button" disabled={props.busy} onClick={props.onContinue}>Continue setup</MdFilledButton>}
        <MdTextButton type="button" data-settings-target="overview" disabled={props.busy}>
          {props.path.simulating ? 'Keep simulating' : 'Open Overview'}
        </MdTextButton>
      </div>
    </section>
  );
};

export const SetupReview = (props: SetupReviewProps) => (
  <>
    <AppBar title="Review setup" back={{ label: 'Back to setup', target: 'recommendations' }} />
    {props.path !== null && <ReviewPanel {...props} path={props.path} />}
    {props.path === null && (props.onRetry ? <>
      <p>Could not check your setup.</p>
      <MdTextButton type="button" disabled={props.busy} onClick={props.onRetry}>Try again</MdTextButton>
    </> : <p>Setup could not be read yet. Return to setup to check your settings.</p>)}
  </>
);
