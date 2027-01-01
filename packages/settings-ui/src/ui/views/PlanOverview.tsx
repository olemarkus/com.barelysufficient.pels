import { currentPricePeriod, resolveLiveSummarySignals } from '../livePriceSignals.ts';
import { MonthlyCapacityOverview } from './NorwayMonthlyCapacity.tsx';
import type { NorwayMonthlyCapacityRead } from '../../../../contracts/src/norwayMonthlyCapacity.ts';
import type { SettingsUiPhaseLoad } from '../../../../contracts/src/settingsUi/power.ts';
import { render, type VNode } from 'preact';
import { Card } from './components/Card.tsx';
import { Group } from './components/Group.tsx';
import { MdOutlinedButton, MdRipple, MdTextButton } from './materialWebJSX.tsx';
import { HeroSkeleton, PlanHero } from './PlanHero.tsx';
import { readCheapestUpcomingHour } from '../cheapestUpcomingHour.ts';
import type { HeroContext } from '../overviewHeroInput.ts';
import {
  HOME_SCOPE_OVERVIEW_UNAVAILABLE_BODY,
  HOME_SCOPE_OVERVIEW_UNAVAILABLE_HEADLINE,
} from '../homeScopeCopy.ts';
import {
  formatOverviewSmartTaskRowLine,
  type OverviewSmartTaskRow,
} from '../overviewSmartTaskRow.ts';
import { PlanSteppedCard } from './PlanSteppedCard.tsx';
import { PlanGenericCard, PlanTemperatureCard } from './PlanDeviceCards.tsx';
import type { PlanDeviceSnapshot, PlanSnapshot } from '../planTypes.ts';
import type { OverviewDeviceRow, OverviewDeviceRowsRead } from '../overviewDeviceRows.ts';
import type { SettingsUiPricesPayload } from '../../../../contracts/src/settingsUi/prices.ts';
import { resolveSolarNow, type SolarNowInput } from '../solarNow.ts';
import { SetupPathCard } from './SetupPathCard.tsx';
import { isSetupStepOpen } from '../setupPathModel.ts';
import type { SetupPathRead } from '../setupPathFacts.ts';
import type { OverviewMissedTask } from '../overviewMissedTask.ts';
import type { OverviewSmartTaskStatus } from '../overviewSmartTaskStatus.ts';
import type { OverviewControlWarning } from '../overviewControlWarnings.ts';
import { OverviewControlWarningIcon } from './OverviewControlWarning.tsx';
import { OverviewDecisionInfo } from './OverviewDecisionInfo.tsx';

type OverviewProps = {
  // One row per device PELS manages, from the DEVICE list joined to this
  // cycle's plan (`buildOverviewDeviceRows`). The device list is the list: a
  // row can be `undecided`, which is a device without a decision rather than a
  // missing device.
  // A missing membership/device read is distinct from a resolved empty roster.
  devices: OverviewDeviceRowsRead;
  controlWarnings: ReadonlyMap<string, OverviewControlWarning>;
  plan: PlanSnapshot | null;
  // True until the plan and the devices have both been read or refused. The page
  // then shows its skeleton alone: the parts that arrived first would be device
  // cards without a decision beside an empty hero.
  loading: boolean;
  // True once a plan payload has been delivered (even a null one). While
  // false the overview is still loading: keep showing the hero skeleton and
  // suppress the "No plan available yet" empty state, which would otherwise
  // flash as a premature verdict during a slow boot.
  planResolved: boolean;
  priceOnly?: boolean;
  // True when the selected part of the home answered `homeScope: unavailable`
  // (multi-home): the honest notice replaces the hero and cards — the flat
  // payload is the empty shape, and rendering it would fabricate a `0.0 kW`
  // reading nobody took.
  scopeUnavailable: boolean;
  prices: SettingsUiPricesPayload | null;
  solarNowInput: SolarNowInput | null;
  // The one smart-task failure/readiness row below the hero (null renders
  // nothing — no active tasks and no recent misses). Resolved in the
  // orchestrator (`planRedesign.ts`) so this view stays props-in.
  smartTaskRow: OverviewSmartTaskRow | null;
  missedTask: OverviewMissedTask | null;
  smartTaskStatuses: readonly OverviewSmartTaskStatus[];
  onSmartTaskAction: (action: OverviewSmartTaskStatus['action']) => void;
  phaseLoad: SettingsUiPhaseLoad;
  monthlyCapacity?: NorwayMonthlyCapacityRead;
  // Each charger's EV smart-task line, keyed by device id; the on/off card shows
  // it when its status carries no reason. Resolved in the orchestrator.
  evStateLines: ReadonlyMap<string, string>;
  // Explicit first-run setup state for the Main home. Meter areas resolve to
  // `complete`; Main remains `loading` until every required fact arrives.
  // Resolved in the orchestrator so this view stays props-in.
  setupPath: SetupPathRead;
  // Whether the device list ends with the way into Activity. Activity records
  // the Main home only, so the orchestrator offers it on the Main home alone.
  activityLink: boolean;
  dryRun: boolean;
  context: HeroContext;
  // Changes with each visit to the Overview (see `PlanHero`).
  visit: number;
  nowMs: number;
};

// One slim tappable pointer row: tap → the Smart tasks tab (the shell's
// `[data-settings-target]` delegate in boot.ts routes it — same mechanism as
// the Settings-hub cross-links). Exception-first ladder + copy live in
// `shared-domain/overviewSmartTaskRow.ts`; the device name may ellipsize at
// 320 px but the status text never truncates.
const SmartTaskRow = ({ row }: { row: OverviewSmartTaskRow }) => (
  <button
    type="button"
    id="plan-smart-task-row"
    class="pels-surface-card plan-smart-task-row clickable hy-nostyle"
    data-settings-target="deadlines"
    data-variant={row.variant}
    data-tone={row.tone}
    data-interactive
    aria-label={`${formatOverviewSmartTaskRowLine(row)} — open Smart tasks`}
  >
    <MdRipple aria-hidden="true" />
    <span class="plan-smart-task-row__dot" aria-hidden="true" />
    <span class="plan-smart-task-row__text">
      {row.deviceName !== null && (
        <span class="plan-smart-task-row__device">{row.deviceName}</span>
      )}
      <span class="plan-smart-task-row__status">
        {row.deviceName !== null ? ` — ${row.statusText}` : row.statusText}
      </span>
    </span>
    <span class="plan-smart-task-row__chevron" aria-hidden="true">›</span>
  </button>
);

const MissedTaskRow = ({ notice }: { notice: OverviewMissedTask | null }) => notice === null ? null : (
  <Card class="plan-smart-task-row plan-smart-task-row--missed" data-tone="warn">
    <span class="plan-smart-task-row__dot" aria-hidden="true" />
    <div class="plan-smart-task-row__text">
      <h2 class="plan-smart-task-row__missed-title">{notice.title}</h2>
      {notice.result !== null && <p>{notice.result}</p>}
      <div class="overview-decision-line">
        <p>{notice.reason}</p>
        <OverviewDecisionInfo title="What held this task back?" subject={notice.deviceName} items={notice.checks} />
      </div>
      <a class="plan-smart-task-row__missed-action" href={notice.href}>View missed task</a>
    </div>
  </Card>
);

const SmartTaskStatuses = ({ rows, onAction }: {
  rows: readonly OverviewSmartTaskStatus[];
  onAction: OverviewProps['onSmartTaskAction'];
}) => {
  if (rows.length === 0) return null;
  return (
    <Card class="plan-task-status" id="plan-smart-task-status" aria-labelledby="plan-task-status-title">
      <h2 class="pels-text-card-title" id="plan-task-status-title">Smart task status</h2>
      <ul class="plan-task-status__list">
        {rows.map((row) => (
          <li key={row.deviceId} class="plan-task-status__item" data-tone={row.tone} data-task-device-id={row.deviceId}>
            <h3 class="entity-name">{row.deviceName}</h3>
            <p class="plan-task-status__headline">{row.headline}</p>
            <div class="overview-decision-line">
              <p class="pels-card-supporting">{row.body}</p>
              <OverviewDecisionInfo
                title="What is this task waiting for?"
                subject={row.deviceName}
                items={row.checks}
              />
            </div>
            <div class="form__actions">
              <MdOutlinedButton
                type="button"
                {...('targetTab' in row.action && !row.action.deviceId
                  ? { 'data-settings-target': row.action.targetTab } : {})}
                onClick={() => onAction(row.action)}
              >
                {row.action.label}
              </MdOutlinedButton>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
};

// The retired `controlModel === 'temperature_target'` arm is gone, not lost:
// the producer derived that value FROM `deviceType === 'temperature'`
// (`resolveDefaultControlModel`), so for a non-stepped device the two arms were
// the same question asked twice.
const isTemperatureCard = (dev: PlanDeviceSnapshot): boolean => (
  dev.status.cardKind === 'temperature'
);

const PlanCard = ({
  dev,
  dryRun,
  nowMs,
  evStateLine,
  warning,
}: {
  dev: PlanDeviceSnapshot;
  dryRun: boolean;
  nowMs: number;
  evStateLine: string | null;
  warning?: OverviewControlWarning;
}) => {
  // The backend resolves card kind, including devices with a stored step ladder.
  if (dev.status.cardKind === 'stepped') {
    return <PlanSteppedCard dev={dev} dryRun={dryRun} nowMs={nowMs} warning={warning} />;
  }
  if (isTemperatureCard(dev)) {
    return <PlanTemperatureCard dev={dev} dryRun={dryRun} nowMs={nowMs} warning={warning} />;
  }
  return <PlanGenericCard dev={dev} dryRun={dryRun} nowMs={nowMs} evStateLine={evStateLine} warning={warning} />;
};

/**
 * A device PELS manages but has not decided anything for this cycle.
 *
 * Renders the device rather than a gap. Before this existed the whole surface
 * went blank whenever the plan was missing, so a missing CONTROL artefact was
 * indistinguishable from having no devices at all.
 *
 * It deliberately shows no state chip and no reason line: there is no decision
 * to describe, and a placeholder one would be a decision the planner never made.
 */
const PlanUndecidedCard = ({ row, warning }: {
  row: Extract<OverviewDeviceRow, { kind: 'undecided' }>;
  warning?: OverviewControlWarning;
}) => (
  <Card class="plan-card plan-card--undecided">
    <div class="plan-card__header">
      <div class="plan-card__title-wrap"><p class="entity-name">{row.device.name}</p></div>
      {warning && <OverviewControlWarningIcon key={warning.recommendation.version} warning={warning} />}
    </div>
    <p class="pels-card-supporting">{row.statusText}</p>
  </Card>
);

const OverviewDeviceCards = ({ devices, controlWarnings, evStateLines, dryRun, nowMs }: Pick<
  OverviewProps, 'devices' | 'controlWarnings' | 'evStateLines' | 'dryRun' | 'nowMs'
>) => {
  const standardCards: VNode[] = [];
  const lastResortCards: VNode[] = [];
  for (const row of devices.state === 'resolved' ? devices.rows : []) {
    const id = row.device.id;
    const warning = controlWarnings.get(id);
    if (row.kind === 'undecided') {
      standardCards.push(<PlanUndecidedCard key={id} row={row} warning={warning} />);
      continue;
    }

    const cards = row.plan.status.lastResort === true ? lastResortCards : standardCards;
    cards.push(
      <PlanCard
        key={id}
        dev={row.plan}
        dryRun={dryRun}
        nowMs={nowMs}
        evStateLine={evStateLines.get(id) ?? null}
        warning={warning}
      />,
    );
  }

  return (
    <div id="plan-cards" class="plan-cards">
      {standardCards}
      {lastResortCards.length > 0 && (
        <Group title="Last-resort devices" level={2}>{lastResortCards}</Group>
      )}
    </div>
  );
};

// Honest per-home state (multi-home), the Usage tab's `#usage-scope-unavailable`
// contract on the Preact surface: one notice card INSTEAD of the data sections.
// Copy comes from `homeScopeCopy.ts`, shared with the Usage notice.
const ScopeUnavailableNotice = () => (
  <Card
    class="plan-scope-unavailable"
    id="plan-scope-unavailable"
    aria-live="polite"
  >
    <p class="pels-text-card-title">{HOME_SCOPE_OVERVIEW_UNAVAILABLE_HEADLINE}</p>
    <p class="pels-card-supporting">{HOME_SCOPE_OVERVIEW_UNAVAILABLE_BODY}</p>
  </Card>
);

const PriceOnlyOverview = ({ prices, nowMs }: { prices: SettingsUiPricesPayload | null; nowMs: number }) => {
  const period = prices && currentPricePeriod(prices.priceTimeline, nowMs);
  const price = prices && resolveLiveSummarySignals(prices.combinedPrices, prices.priceTimeline, nowMs).priceText;
  return <section class="pels-surface-card">
    <h3 class="pels-text-card-title">Electricity prices</h3>
    <p class="pels-card-supporting">{period && price
      ? `Electricity is ${period.level} now · ${price}` : 'Waiting for a price for the current period.'}</p>
    <MdOutlinedButton type="button" data-settings-target="electricity-prices">View prices</MdOutlinedButton>
  </section>;
};

const OverviewHero = ({
  priceOnly, showHero, plan, prices, solarNowInput, phaseLoad, dryRun, context, visit, nowMs,
}: Pick<
  OverviewProps,
  'priceOnly' | 'plan' | 'prices' | 'solarNowInput' | 'phaseLoad' | 'dryRun' | 'context' | 'visit' | 'nowMs'
> & { showHero: boolean }) => {
  if (priceOnly) return <PriceOnlyOverview prices={prices} nowMs={nowMs} />;
  if (!showHero) return null;
  return (
    <PlanHero plan={plan} phaseLoad={phaseLoad} dryRun={dryRun} context={context} visit={visit}
      solarNow={resolveSolarNow(solarNowInput, nowMs)} cheapestHour={readCheapestUpcomingHour(prices, nowMs)} />
  );
};

// Below the device cards, where "why did this device do that?" is asked: the
// recorded states and reasons for every managed device, newest first. It needs
// a device to ask about.
const ActivityLink = ({ offered, devices }: { offered: boolean; devices: OverviewDeviceRowsRead }) => {
  if (!offered || devices.state !== 'resolved' || devices.rows.length === 0) return null;
  return (
    <div class="plan-activity-link">
      <MdTextButton type="button" id="plan-activity-link" data-settings-target="activity">
        View device activity
      </MdTextButton>
    </div>
  );
};

// The same placeholders as the static first-paint markup in index.html.
const OverviewSkeleton = () => (
  <div>
    <HeroSkeleton />
    <div id="plan-cards" class="plan-cards">
      <div class="pels-skeleton-stack" aria-hidden="true">
        <span class="pels-skeleton pels-skeleton--card" />
        <span class="pels-skeleton pels-skeleton--card" />
      </div>
    </div>
  </div>
);

const PlanOverviewRoot = ({
  devices, controlWarnings, plan, loading, planResolved, priceOnly, scopeUnavailable, prices, solarNowInput, smartTaskRow, phaseLoad, monthlyCapacity, evStateLines, setupPath,
  activityLink, dryRun, context, visit, nowMs, missedTask, smartTaskStatuses, onSmartTaskAction,
}: OverviewProps) => {
  if (scopeUnavailable) {
    return <div><ScopeUnavailableNotice /></div>;
  }
  if (loading) return <OverviewSkeleton />;

  // The empty state is now a DEVICE-list question, not a plan question. It used
  // to be both: with no plan the surface said "No plan available yet" and drew
  // no cards, so an owner with ten managed devices and no power reading saw the
  // same blank page as an owner with none. The cards come from the device list,
  // so a missing plan costs the DECISIONS, not the devices.
  //
  // `planResolved` still gates it. Before the first payload has been delivered
  // the surface is loading, and an empty-state verdict then would be a guess.
  //
  // The setup path's open Devices step outranks it: it says the same thing with
  // the rest of the path around it, so the two never render together.
  // With no plan it also waits for the setup facts: the skeleton above is still
  // saying "loading" then, and the card that will replace this message cannot be
  // drawn yet. With a plan it does not wait — the hero is drawn, the page is past
  // loading, and facts that never arrive (a failed capacity read) must not cost
  // an owner with nothing managed the one line telling them so.
  const emptyMessage = planResolved && devices.state === 'resolved' && devices.rows.length === 0
    && (plan !== null || setupPath.state !== 'loading')
    && (setupPath.state !== 'open' || !isSetupStepOpen(setupPath, 'devices'))
    // No "yet" — a returning user who unmanages their last device reaches
    // this state too (notes/ui-terminology.md, empty-state headline rule).
    ? 'No managed devices. Pick the devices PELS may manage.'
    : null;

  // The hero skeleton means "the plan is on its way", which is only true until
  // the first payload lands. A delivered `null` is the home having committed no
  // plan — permanently so for a home whose meter has never reported, since no
  // plan is built without a reading — and a shimmer there is a loading state
  // that never resolves. It draws nothing instead, the same answer the hero
  // already gives for a plan built without a measurement.
  //
  // It holds until the setup facts have arrived too. They load in parallel with
  // the plan, and with no plan, no card yet and no empty state, dropping the
  // skeleton first would leave a new install's Overview blank in between.
  const showHero = plan !== null || !planResolved || setupPath.state === 'loading';

  return (
    <div>
      {setupPath.state === 'open' && (
        <SetupPathCard path={setupPath.path} surface="overview" />
      )}
      <OverviewHero priceOnly={priceOnly} plan={plan} prices={prices} solarNowInput={solarNowInput}
        phaseLoad={phaseLoad} dryRun={dryRun} context={context} visit={visit} nowMs={nowMs} showHero={showHero} />
      <MonthlyCapacityOverview read={monthlyCapacity} />
      <div id="plan-hour-strip" class="plan-hour-strip" hidden />
      <SmartTaskStatuses rows={smartTaskStatuses} onAction={onSmartTaskAction} />
      <MissedTaskRow notice={missedTask} />
      {smartTaskRow !== null && <SmartTaskRow row={smartTaskRow} />}
      {devices.state === 'unavailable' && (
        <Card id="plan-devices-unavailable">
          <p class="pels-card-supporting">Devices couldn’t be loaded. Reopen this page to try again.</p>
        </Card>
      )}
      {emptyMessage && (
        // Same carded "empty → go configure" treatment as the Price-aware
        // devices zero state; on-surface text, not .muted — this line is the
        // page's primary instruction when nothing is managed. There is only one
        // empty state now: with the cards sourced from the device list, "no
        // devices" is the only way this surface can be empty, and it always has
        // the same next step.
        <div class="settings-form-card">
          <p id="plan-empty">{emptyMessage}</p>
          <div class="form__actions">
            <MdOutlinedButton type="button" id="plan-empty-manage-devices" data-settings-target="devices">
              Choose devices
            </MdOutlinedButton>
          </div>
        </div>
      )}
      <OverviewDeviceCards devices={devices} controlWarnings={controlWarnings} evStateLines={evStateLines}
        dryRun={dryRun} nowMs={nowMs} />
      <ActivityLink offered={activityLink} devices={devices} />
    </div>
  );
};

// ─── Mount and render ─────────────────────────────────────────────────────────

// NOTE: the caller must hand over an EMPTY (or Preact-managed) surface. The
// static `#plan-redesign-surface` markup in index.html ships a first-paint
// skeleton; Preact's first render into a non-empty container tries to ADOPT
// those static nodes as its own tree and strands the leftovers (`#plan-cards`
// + `data-overview-cards-placeholder`) as ghost cards below the real device
// list. `planRedesign.ts` clears the skeleton once before the first render.
export const renderPlanOverview = (surface: HTMLElement, props: OverviewProps): void => {
  render(<PlanOverviewRoot {...props} />, surface);
};
