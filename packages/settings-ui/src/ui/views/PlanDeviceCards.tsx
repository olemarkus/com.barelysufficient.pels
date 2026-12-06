import { h, type ComponentChildren } from 'preact';
import { useRef, useLayoutEffect, useState } from 'preact/hooks';
import { MdElevation, MdRipple } from './materialWebJSX.tsx';
import { Chip } from './components/Chip.tsx';
import { chipToneForState, chipToneForOutcome } from './components/chipTone.ts';
import {
  isDimmedDisplayStateKind,
  resolvePlanCardStatusChip,
  type PlanCardStatusChip,
  type PlanDisplayStateKind,
} from '../../../../shared-domain/src/planCardGrammar.ts';
import {
  BUDGET_EXEMPT_CARD_ACTION_COPY,
  budgetExemptCardActionAriaLabel,
  formatStarvationRescueArmedCaption,
  resolveDisclosedRescuePermissions,
  shouldOfferBudgetExemptCardAction,
  STARVATION_RESCUE_WIDGET_COPY,
} from '../../../../shared-domain/src/planStarvation.ts';
import { BoltIcon } from './icons.tsx';
import {
  formatGrantedRescuePermissionsLine,
} from '../../../../shared-domain/src/smartTaskCopy/permissionsCopy.ts';
import { formatDisplayDeviceName } from '../../../../shared-domain/src/displayDeviceName.ts';
import { HOMEY_ENERGY_SETUP_DOCS_URL } from '../../../../shared-domain/src/homeyEnergySetup.ts';
import { resolveDisplayPlanDeviceSnapshot } from '../planLiveData.ts';
import { cardActivationProps, dispatchOpenDeviceDetail } from '../cardActivation.ts';
import {
  createStarvationRescue,
  isStarvationRescuable,
  previewStarvationRescue,
} from '../starvationRescue.ts';
import { hasActiveDeadlineObjective } from '../state.ts';
import { buildDeadlineHref } from '../deadlineUrls.ts';
import type { PlanDeviceSnapshot } from '../planTypes.ts';
import type { OverviewControlWarning } from '../overviewControlWarnings.ts';
import { OverviewControlWarningIcon } from './OverviewControlWarning.tsx';
import { OverviewDeviceWarningIcon } from './OverviewDeviceWarning.tsx';
import { openContextualProblemReport } from '../problemReportAction.ts';
import { OverviewDecisionInfo } from './OverviewDecisionInfo.tsx';

const stopActivation = (event: Event): void => {
  event.stopPropagation();
};

const handleChipKeyDown = (event: KeyboardEvent): void => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.stopPropagation();
  // Anchors don't activate on Space by default; suppress page scroll so we
  // can treat Space as activation on keyup, matching the parent card model.
  if (event.key === ' ') event.preventDefault();
};

const handleChipKeyUp = (event: KeyboardEvent): void => {
  if (event.key === 'Enter') {
    event.stopPropagation();
    return;
  }
  if (event.key !== ' ') return;
  event.stopPropagation();
  event.preventDefault();
  const target = event.currentTarget;
  if (target instanceof HTMLAnchorElement) target.click();
};

export const DeadlineChip = (
  { deviceId, deviceName, nowMs }: { deviceId: string; deviceName?: string; nowMs: number },
) => {
  if (!hasActiveDeadlineObjective(deviceId, nowMs)) return null;
  // Screen readers otherwise hear only the chip text ("Smart task") + link
  // role; in a clickable card the chip's destination is then ambiguous.
  // Naming it after the device disambiguates from the parent card-navigation
  // hit-target. Spec dated 2026-05-16.
  const displayName = deviceName ? formatDisplayDeviceName(deviceName) : '';
  const ariaLabel = displayName !== '' ? `Smart task for ${displayName}` : 'Smart task';
  return (
    <a
      class="plan-chip plan-chip--info plan-chip--link"
      href={buildDeadlineHref(deviceId)}
      onClick={stopActivation}
      onKeyDown={handleChipKeyDown}
      onKeyUp={handleChipKeyUp}
      aria-label={ariaLabel}
      data-tooltip="Open smart task"
    >
      Smart task
    </a>
  );
};

// The chips that mark how PELS treats the device, after its state.
const CardMarkChips = ({ dev }: { dev: PlanDeviceSnapshot }) => (
  <>
    {dev.status.override === true && <span class="plan-chip plan-chip--info" data-override-chip>Override</span>}
    {dev.status.lastResort === true && <span class="plan-chip plan-chip--info" data-last-resort-chip>Last resort</span>}
  </>
);

// Contextual rescue surfaced on a device card that PELS is holding back BY THE
// DAILY BUDGET (the releasable case): triggers the SAME bounded budget-exempt
// rescue as the held-back widget's "Let it run now" — a fresh deferred objective
// carrying `exemptFromBudget` (≈ now+3h, until the device reaches its normal
// target). It is NOT a deep-link to the standing per-device toggle; a budget
// exemption is always bounded to a smart task (feedback_hard_cap_is_physical).
//
// Two-step confirm (the canonical settings-UI armed-button pattern): the first
// tap arms (and best-effort previews the bounded "By …" window), the second
// commits. A `<button>` activates on Enter/Space natively; we only suppress
// propagation so the parent card's whole-surface tap (which would open the
// device-detail overlay) does not also fire.
//
// GATED on the rescue's REAL preconditions: held back
// (`shouldOfferBudgetExemptCardAction`, from card data) AND server-confirmed
// rescuable (task-free + a known target; `isStarvationRescuable`, mirroring
// `getStarvedRescueDevices`). A device with its own smart task or no known
// target never renders the chip. That set is a snapshot, so a stale chip can
// still be rejected on create — rare, and handled by the reject copy rather than
// prevented. It is NOT gated on which constraint holds the device: the rescue
// clears room on both axes, up to but never above the hard cap.
// `arming` is the window between the first tap and the preview landing. It is a
// distinct state (not `armed`) because Confirm must not be committable until the
// granted-permission disclosure has rendered.
type RescueChipState = 'idle' | 'arming' | 'armed' | 'busy';

export const BudgetExemptChip = ({
  dev,
}: {
  dev: PlanDeviceSnapshot;
}) => {
  const [chipState, setChipState] = useState<RescueChipState>('idle');
  // The previewed deadline (when a preview ran) is echoed to the create call so
  // a confirm left open across an hour boundary persists what the user saw.
  const [deadlineAtMs, setDeadlineAtMs] = useState<number | undefined>(undefined);
  // The armed caption: the rescue's consequence today (over today's budget, or
  // within the hard cap when no budget is on) and the server-formatted
  // local "By {time}" anchor, so the bounded horizon is visible on touch. Both come
  // from the same preview response as `deadlineAtMs`; the producer formats the
  // time in the Homey timezone so the view does no Date math (mirrors the widget).
  const [caption, setCaption] = useState<string | null>(null);
  // The permissions the per-device gate ACTUALLY granted, listed verbatim under
  // the caption. The rescue requests all three, but
  // `AppSmartTaskApi.gateCandidateExtraPermissions` drops any that would be inert
  // on this device — so this is read from the preview's already-gated
  // `grantedRescuePermissions`, never the request, and it can neither claim a
  // permission the write will drop nor hide one it will persist (the pause grant
  // holds other devices off, which the user must see before authorising).
  const [permissionsLine, setPermissionsLine] = useState<string | null>(null);
  const [powerLimitNote, setPowerLimitNote] = useState<string | null>(null);

  if (!shouldOfferBudgetExemptCardAction(dev.starvation)) return null;
  if (!isStarvationRescuable(dev.id)) return null;

  const displayName = dev.name ? formatDisplayDeviceName(dev.name) : '';
  const ariaLabel = budgetExemptCardActionAriaLabel(displayName);

  const arm = (): void => {
    setChipState('arming');
    // The preview is what resolves BOTH the bounded window and the gated
    // permission set. Confirm stays disabled until it lands, because the rescue
    // requests permissions that hold other devices back: committing before the
    // disclosure has rendered would persist a grant the user never saw. A
    // successful preview always carries `grantedRescuePermissions` — the producer
    // attaches it on the `unavailable` path too — so this cannot deadlock on a
    // house that simply has no price data yet.
    //
    // A rejected preview drops back to idle (the controller surfaces why): the
    // rescue is re-armable, and losing one tap is the right trade against
    // authorising an undisclosed grant.
    void previewStarvationRescue(dev.id).then((response) => {
      if (!response.ok) {
        setChipState('idle');
        return;
      }
      setDeadlineAtMs(response.deadlineAtMs);
      setCaption(formatStarvationRescueArmedCaption(response.dailyBudgetEnabled, response.deadlineLabel));
      setPermissionsLine(formatGrantedRescuePermissionsLine(resolveDisclosedRescuePermissions(
        response.estimate.grantedRescuePermissions, response.dailyBudgetEnabled,
      )));
      const { atPowerLimitNow } = response.estimate;
      setPowerLimitNote(atPowerLimitNow === undefined ? null : STARVATION_RESCUE_WIDGET_COPY.atPowerLimitNote[atPowerLimitNow]);
      setChipState('armed');
    }).catch(() => setChipState('idle'));
  };

  const commit = (): void => {
    setChipState('busy');
    void createStarvationRescue(dev.id, deadlineAtMs).finally(() => {
      // The device drops out of the rescuable set on success, so the chip stops
      // rendering; on failure, return to idle so the user can retry.
      setChipState('idle');
      setDeadlineAtMs(undefined);
      setCaption(null);
      setPermissionsLine(null);
      setPowerLimitNote(null);
    });
  };

  const activate = (event: Event): void => {
    event.stopPropagation();
    // `arming` and `busy` are both non-committable: the former because the
    // permission disclosure has not rendered yet, the latter because a create is
    // already in flight.
    if (chipState === 'busy' || chipState === 'arming') return;
    if (chipState === 'idle') arm();
    else commit();
  };

  const armed = chipState === 'armed';
  const arming = chipState === 'arming';
  const busy = chipState === 'busy';
  const label = busy || arming
    ? STARVATION_RESCUE_WIDGET_COPY.rescuePending
    : armed
      ? BUDGET_EXEMPT_CARD_ACTION_COPY.confirmLabel
      : BUDGET_EXEMPT_CARD_ACTION_COPY.label;

  return (
    <span class="plan-card__rescue">
      <button
        type="button"
        class={`plan-chip plan-chip--info plan-chip--link plan-chip--leading-icon hy-nostyle${armed ? ' confirming' : ''}`}
        onClick={activate}
        onKeyDown={stopActivation}
        onKeyUp={stopActivation}
        disabled={busy || arming}
        aria-label={ariaLabel}
        data-tooltip={BUDGET_EXEMPT_CARD_ACTION_COPY.tooltip}
      >
        <BoltIcon class="plan-chip__icon" />
        {label}
      </button>
      {armed && caption !== null && (
        <p class="plan-card__rescue-caption" onClick={stopActivation}>
          {caption}
        </p>
      )}
      {armed && permissionsLine !== null && (
        <p class="plan-card__rescue-perms" onClick={stopActivation}>
          {permissionsLine}
        </p>
      )}
      {armed && powerLimitNote !== null && (
        <p class="plan-card__rescue-note" onClick={stopActivation}>
          {powerLimitNote}
        </p>
      )}
    </span>
  );
};



// Display presentation for the card's state word + `data-state-kind` styling
// hook. `resolveDisplayStateKind` applies the two card-grammar rules on top of
// the raw plan state: a hold/wait reason upgrades `idle` to `held`, and
// simulation collapses PELS-acted kinds to the factual device state (the
// hypothetical action lives in the reason line, never the bold state word).
// Single status chip per card (ladder in `planCardGrammar.ts`) — `rescue`
// renders the interactive two-step `BudgetExemptChip`; `status` renders a
// plain toned chip. The Smart-task badge is an identity/route badge and may
// coexist with this one chip.
const PlanCardStatusChipView = ({
  dev,
  displayKind,
  dryRun,
}: {
  dev: PlanDeviceSnapshot;
  displayKind: PlanDisplayStateKind;
  dryRun: boolean;
}) => {
  const chip: PlanCardStatusChip | null = resolvePlanCardStatusChip({
    displayKind,
    dryRun,
    starvation: dev.starvation,
    rescueEligible: shouldOfferBudgetExemptCardAction(dev.starvation)
      && isStarvationRescuable(dev.id),
    boostActive: dev.boostActive,
    budgetExempt: dev.budgetExempt === true,
  });
  if (chip === null) return null;
  if (chip.type === 'rescue') return <BudgetExemptChip dev={dev} />;
  return (
    <Chip tone={chipToneForOutcome(chip.tone)} data-tooltip={chip.tooltip}>
      {chip.label}
    </Chip>
  );
};

type ProgressEl = HTMLElement & { value?: number };
type PowerReadout = { text: string; variant: PlanDeviceSnapshot['status']['powerVariant'] };

const CooldownProgress = ({
  remainingSec,
  baseSec,
  tone,
}: {
  remainingSec: number | null;
  baseSec: number | null;
  tone: string;
}) => {
  const ref = useRef<ProgressEl>(null);
  const show = baseSec !== null && remainingSec !== null && remainingSec > 0;
  const ratio = show ? Math.max(0, Math.min(1, remainingSec! / Math.max(1, baseSec!))) : 0;

  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.hidden = !show;
    ref.current.value = ratio;
    ref.current.setAttribute('value', String(ratio));
  });

  return h('md-circular-progress', {
    ref,
    class: 'plan-state-chip__timer',
    'data-tone': tone,
    'aria-hidden': 'true',
  } as Record<string, unknown>);
};

// ─── Plan card shell ──────────────────────────────────────────────────────────

const PLAN_CARD_KIND_CLASS = {
  generic: 'plan-card',
  temperature: 'plan-card plan-card--temperature',
  stepped: 'plan-card plan-card--stepped',
} as const;

type PlanCardShellProps = {
  // The live-display snapshot (`resolveDisplayPlanDeviceSnapshot`).
  dev: PlanDeviceSnapshot;
  dryRun: boolean;
  nowMs: number;
  kind: keyof typeof PLAN_CARD_KIND_CLASS;
  // Header chip ahead of the status chip: the generic card's cooldown
  // countdown, null on the other cards.
  leadingChip: ComponentChildren;
  warning?: OverviewControlWarning;
  // The card's body below the header: its state row and lines.
  children: ComponentChildren;
};

const resolvePlanCardTitle = (dev: PlanDeviceSnapshot, displayName: string) => {
  const activation = cardActivationProps(dev.id);
  const label = `Open device details for ${displayName}`;
  if (dev.status.reason?.chargingStartChecks === undefined) {
    return {
      activation: { ...activation, tabIndex: 0, role: 'button' as const, 'aria-label': label },
      content: displayName,
    };
  }
  // The ⓘ and the title are separate controls when there is a checklist.
  return {
    activation: { onClick: activation.onClick },
    content: (
      <button type="button" class="hy-nostyle plan-card__title-action" aria-label={label}>
        {displayName}
      </button>
    ),
  };
};

// The frame every plan card shares: the surface that opens device details and
// the header with the title, the status chip and the smart-task chip.
export const PlanCardShell = ({ dev, dryRun, nowMs, kind, leadingChip, warning, children }: PlanCardShellProps) => {
  const { kind: stateKind, reason } = dev.status;
  const cardClasses = [
    `pels-surface-card device-row ${PLAN_CARD_KIND_CLASS[kind]} clickable`,
    isDimmedDisplayStateKind(stateKind) ? 'plan-card--dim' : '',
  ].filter(Boolean).join(' ');
  const displayName = formatDisplayDeviceName(dev.name);
  const title = resolvePlanCardTitle(dev, displayName);
  return (
    <div
      class={cardClasses}
      data-device-id={dev.id}
      data-state-kind={stateKind}
      {...title.activation}
    >
      <MdElevation aria-hidden="true" />
      <MdRipple aria-hidden="true" />

      <div class="plan-card__header">
        <div class="plan-card__title-wrap">
          <h3 class="plan-card__title">{title.content}</h3>
        </div>
        <div class="plan-card__chips">
          {warning && <OverviewControlWarningIcon key={warning.recommendation.version} warning={warning} />}
          {dev.status.powerVariant === 'before_switch_off' && (
            <OverviewDeviceWarningIcon
              title="Power reading is from before switch-off"
              body="The device reported this power before Homey showed it was off. The figure updates when the device sends another reading."
              onOpenDevice={() => dispatchOpenDeviceDetail(dev.id, 'top')}
            />
          )}
          {dev.status.powerLimitingNeedsReading === true && (
            <OverviewDeviceWarningIcon
              title="Power limiting unavailable"
              body="PELS needs a power reading from this device to limit it."
              onOpenDevice={() => dispatchOpenDeviceDetail(dev.id, 'top')}
            />
          )}
          {dev.status.needsChargerAppUpdate === true && (
            <OverviewDeviceWarningIcon
              title="Update the charger’s app"
              body="Built-in current control needs a newer version of the charger’s app in Homey. Until you update it, PELS limits this charger by pausing and resuming charging."
              onOpenDevice={() => dispatchOpenDeviceDetail(dev.id, 'top')}
            />
          )}
          {leadingChip}
          <PlanCardStatusChipView dev={dev} displayKind={stateKind} dryRun={dryRun} />
          <DeadlineChip deviceId={dev.id} deviceName={dev.name} nowMs={nowMs} />
          <CardMarkChips dev={dev} />
        </div>
      </div>
      {children}
      {dev.status.reason?.offersHomeyEnergySetup === true && (
        <a
          class="plan-card__quiet-link"
          href={HOMEY_ENERGY_SETUP_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={stopActivation}
          onKeyDown={handleChipKeyDown}
          onKeyUp={handleChipKeyUp}
        >
          Set up power use in Homey
        </a>
      )}
      {dev.status.reason?.offersPhaseSetting === true && (
        <button
          type="button"
          class="hy-nostyle plan-card__quiet-link"
          onClick={(event) => {
            event.stopPropagation();
            dispatchOpenDeviceDetail(dev.id, 'electrical-connection');
          }}
        >
          Set phase
        </button>
      )}
      {reason?.offersProblemReport === true && (
        <button
          type="button"
          class="hy-nostyle plan-card__quiet-link"
          onClick={(event) => {
            event.stopPropagation();
            openContextualProblemReport({ deviceId: dev.id, message: reason.text });
          }}
          onKeyDown={stopActivation}
          onKeyUp={stopActivation}
        >
          Report a problem
        </button>
      )}
      {dev.status.reason?.offersCarConfirmation === true && (
        <button
          type="button"
          class="hy-nostyle plan-card__quiet-link"
          onClick={(event) => {
            event.stopPropagation();
            dispatchOpenDeviceDetail(dev.id, 'car');
          }}
        >
          Confirm car
        </button>
      )}
    </div>
  );
};

// ─── Generic plan card ────────────────────────────────────────────────────────

type PlanDeviceReasonLineProps = {
  reason: PlanDeviceSnapshot['status']['reason'];
  fallback?: string | null;
  subject: string;
  className: string;
};

export const PlanDeviceReasonLine = ({ reason, fallback, subject, className }: PlanDeviceReasonLineProps) => {
  const content = reason?.text ?? fallback;
  if (!content) return null;
  const line = <p class={className} data-tone={reason?.tone}>{content}</p>;
  const checks = reason?.chargingStartChecks;
  if (checks === undefined) return line;
  return (
    <div class="plan-card__reason-with-info">
      {line}
      <OverviewDecisionInfo
        subject={formatDisplayDeviceName(subject)}
        title="What needs to happen before charging starts?"
        items={checks}
      />
    </div>
  );
};

export const PlanGenericCard = ({
  dev,
  dryRun,
  nowMs,
  evStateLine,
  warning,
}: {
  dev: PlanDeviceSnapshot;
  dryRun: boolean;
  nowMs: number;
  // The charger's EV smart-task line, resolved by the orchestrator; null when
  // the device has none.
  evStateLine: string | null;
  warning?: OverviewControlWarning;
}) => {
  const displayDev = resolveDisplayPlanDeviceSnapshot(dev, nowMs);
  const presentation = displayDev.status;

  const countdown = presentation.reason?.countdown;
  const remainingSec = countdown ? Math.max(0, Math.ceil((countdown.endsAtMs - nowMs) / 1000)) : null;
  const baseSec = countdown?.totalSec ?? null;
  const hasTimer = baseSec !== null && remainingSec !== null && remainingSec > 0;
  const powerReadout: PowerReadout | null = presentation.powerText === null ? null
    : { text: presentation.powerText, variant: presentation.powerVariant };

  return (
    <PlanCardShell
      dev={displayDev}
      dryRun={dryRun}
      nowMs={nowMs}
      kind="generic"
      warning={warning}
      // The state word lives in the below-title state row; the header chip
      // returns only to anchor the cooldown countdown ring, which the state row
      // cannot show.
      leadingChip={hasTimer && (
        <span class="plan-state-chip-wrap">
          <Chip
            tone={chipToneForState(presentation.tone)}
            data-state-kind={presentation.kind}
            data-state-tone={presentation.tone}
            role="img"
            aria-label={presentation.label}
            data-tooltip={presentation.label}
          >
            {presentation.label}
          </Chip>
          <CooldownProgress remainingSec={remainingSec} baseSec={baseSec} tone={presentation.tone} />
        </span>
      )}
    >
      {/* One anatomy for every card: the bold canonical state word sits below
          the title with the kW right-aligned on the same row. The state word
          is always the state vocabulary (never an action sentence) — in the
          reported-load conflict the "Reported N kW" fact plus the reason line
          carry the conflict, and in simulation the word stays factual while
          the reason line reads hypothetically. */}
      <div class="plan-card__state-row">
        <span class="plan-card__state-label">{presentation.label}</span>
        {powerReadout && (
          <span class="plan-card__state-power" data-variant={powerReadout.variant}>{powerReadout.text}</span>
        )}
      </div>

      {/* The device's own facts, between the state row and the reason: a
          home battery's charge level (and, in its own mode, its direction). */}
      {presentation.factText !== null && <span class="plan-card__secondary-line">{presentation.factText}</span>}
      <PlanDeviceReasonLine reason={presentation.reason} fallback={evStateLine}
        subject={displayDev.name} className="plan-card__reason" />
    </PlanCardShell>
  );
};

// ─── Temperature card ─────────────────────────────────────────────────────────

export const PlanTemperatureCard = ({
  dev,
  dryRun,
  nowMs,
  warning,
}: {
  dev: PlanDeviceSnapshot;
  dryRun: boolean;
  nowMs: number;
  warning?: OverviewControlWarning;
}) => {
  const displayDev = resolveDisplayPlanDeviceSnapshot(dev, nowMs);
  const presentation = displayDev.status;
  const temperatureLine = presentation.factText;
  const reasonLine = presentation.reason?.text ?? null;
  const reasonTooltip = presentation.reason?.detail;
  const reasonTone = presentation.reason?.tone;

  return (
    <PlanCardShell dev={displayDev} dryRun={dryRun} nowMs={nowMs} kind="temperature" leadingChip={null} warning={warning}>
      {/* Same anatomy as the generic/stepped cards: the state word distinguishes
          a quiet on-device (`Idle`) from affirmative binary-off evidence
          (`Off`), while a held thermostat reads `Limited` like every other
          held card. */}
      <div class="plan-card__state-row">
        <span class="plan-card__state-label">{presentation.label}</span>
        {/* No power reading, no figure: a thermostat PELS plans for its
            setpoints alone shows nothing rather than a placeholder. */}
        {presentation.powerText !== null && (
          <span class="plan-card__state-power">{presentation.powerText}</span>
        )}
      </div>

      {temperatureLine !== null && <p class="plan-card__temp-line">{temperatureLine}</p>}
      {reasonLine !== null && (
        <p class="plan-card__temp-reason" data-tone={reasonTone} data-tooltip={reasonTooltip}>{reasonLine}</p>
      )}
    </PlanCardShell>
  );
};
