import { Chip } from './components/Chip.tsx';
import { InformationIcon } from './icons.tsx';
import type { ChipTone } from './components/chipTone.ts';
import type { CapacityPeriodMinutes, GridImportCeiling } from '../../../../contracts/src/capacitySettings.ts';
import { capacityPeriodEnergyKWh } from '../../../../shared-domain/src/settings/capacityPeriod.ts';
import { capacityPeriodNoun } from '../capacityPeriodCopy.ts';
import type { ComponentChild } from 'preact';
import { computeProjectedPeriodEnergyKWh, isProjectedOverHardCap } from '../../../../shared-domain/src/hourEnergyProjection.ts';
import {
  buildDecisionSentence as buildSharedDecisionSentence,
  resolveSupplyingBatteries,
  resolveWouldSupplyBatteries,
  computeEnergyBarScaleKWh,
  formatAboveSafePaceSubline,
  formatCheapestUpcomingHour,
  formatEnergyMeterMarkerLabels,
  formatEnergyUsedOfBudgetParts,
  formatHeroHeadline,
  formatSafePaceMeterMarkerLabels,
  formatProjectedEnergySubline,
  formatSafePaceSubline,
  type HeroHeadline,
  type HeroMeterMarkerLabels,
  resolveDutchHeroFacts,
  type HeroContext,
} from '../planHeroSummary.ts';
import {
  formatGridImportCeilingName, formatHeroInfoTooltip,
  formatHourlyPaceExplanation,
  formatHardCapEnergyTooltip,
  type HeroHardCap,
  formatSafePaceComposition,
  formatSafePaceTooltip,
  resolveSafePaceSourceText,
} from '../planHeroTooltips.ts';
import type { PlanDeviceSnapshot, PlanMetaSnapshot, PlanSnapshot } from '../planTypes.ts';
import type { SettingsUiPricesPayload } from '../../../../contracts/src/settingsUi/prices.ts';
import { resolveCostDisplayFromCombinedPrices, resolveInlinePriceUnit } from '../priceUnit.ts';
import { normalizeCombinedPrices } from '../combinedPrices.ts';
import {
  formatSolarNowSubline,
  resolveSolarNow,
  type SolarNowInput,
} from '../../../../shared-domain/src/solar/solarNow.ts';
import { MdIconButton } from './materialWebJSX.tsx';

type HeroStatus = 'on-track' | 'above-safe-pace' | 'projected-over-budget' | 'over-hard-cap' | 'dry-run';

const HERO_STATUS_LABEL: Partial<Record<HeroStatus, string>> = {
  'above-safe-pace': 'Above reduction threshold',
  'projected-over-budget': 'Above budget',
  'over-hard-cap': 'Projected over target',
  'dry-run': 'Simulation mode',
};

const HERO_STATUS_CHIP_TONE: Record<HeroStatus, ChipTone> = {
  'on-track': 'muted',
  'above-safe-pace': 'warn',
  'projected-over-budget': 'warn',
  'over-hard-cap': 'alert',
  'dry-run': 'warn',
};

const HERO_STATUS_DATA_TONE: Record<HeroStatus, string> = {
  'on-track': 'ok',
  'above-safe-pace': 'warn',
  'projected-over-budget': 'warn',
  'over-hard-cap': 'alert',
  'dry-run': 'warn',
};

const resolveHeroStatus = (
  headline: HeroHeadline,
  devices: PlanDeviceSnapshot[],
  dryRun: boolean,
  projectionTone: ProjectionTone | null,
  projectedOverHardCap: boolean,
): HeroStatus => {
  // "Above hard cap" is a trajectory judgement: projected this-hour energy
  // exceeds the cap's hourly kWh. Instantaneous kW above the cap is NOT a
  // breach — the cap is an hourly-average tariff-step ceiling, and safe pace
  // legitimately exceeds it late in an under-used hour (see
  // `notes/ui-terminology.md` § "Hard cap is an hourly ceiling"). Keyed on the
  // standalone flag, not `projectionTone === 'critical'`: the tone only exists
  // when the energy bar does (`hourBudgetKWh > 0`), and a zero-allocation
  // daily-budget hour must not silence the app's only red alarm.
  if (projectedOverHardCap) return 'over-hard-cap';
  // Surface the simulation-mode chip whenever there is anything the decision
  // sentence has to phrase hypothetically — that includes devices stuck `held`
  // from before simulation was enabled, and a battery that would hold the
  // limit (the measured draw above safe pace is what it would cover).
  if (dryRun && devices.some((d) => isWouldLimitDevice(d) || isLimitedDevice(d) || isWouldSupplyBattery(d))) {
    return 'dry-run';
  }
  if (headline.overSoftLimit) return 'above-safe-pace';
  if (projectionTone === 'warning') return 'projected-over-budget';
  return 'on-track';
};

const isLimitedDevice = (device: PlanDeviceSnapshot): boolean => device.status.limited;
const isResumingDevice = (device: PlanDeviceSnapshot): boolean => device.status.kind === 'resuming';
const isSheddableManagedRunningDevice = (device: PlanDeviceSnapshot): boolean => device.status.canEaseOff;
const isBreachingControlOffDevice = (device: PlanDeviceSnapshot): boolean => device.status.controlOffDrawing;
const isWouldLimitDevice = (device: PlanDeviceSnapshot): boolean => device.status.wouldLimit;
const isWouldSupplyBattery = (device: PlanDeviceSnapshot): boolean => device.homeBattery?.wouldSupplyKw !== undefined;

// Decision sentence priority order. Voice + wording live in shared-domain
// (`planHeroSummary.buildDecisionSentence`) so that a runtime log breadcrumb,
// if one is ever added, quotes the UI's phrasing instead of restating it (see
// `feedback_ui_text_shared_with_logs.md`); nothing in the runtime imports that
// module today. The ladder is documented in `notes/overview-hero-spec.md`
// § "Decision sentence".
//
// This adapter narrows the local view-model (devices array, projection tone)
// to the counts and booleans the shared helper takes — keeping the helper
// independent of UI types.
// Named only when one phase holds every limited device; a mixed hold keeps the house-level line.
const resolveHeldForPhase = (limited: readonly PlanDeviceSnapshot[]): { heldForPhase?: 'L1' | 'L2' | 'L3' } => {
  const phases = new Set(limited.map((device) => device.status.heldForPhase));
  const [only] = phases;
  return phases.size === 1 && only !== undefined ? { heldForPhase: only } : {};
};

/**
 * What the period's projection starts from: the measured energy and draw, or
 * in Simulation mode the ones live control would have (`withControlOn`), so
 * the projection, its tone and the hard-cap verdict follow the plan shown.
 */
const resolveProjectionBasis = (meta: PlanMetaSnapshot): { usedKWh: number; drawKw: number } => (
  meta.withControlOn ?? { usedKWh: meta.usedKWh, drawKw: meta.totalKw }
);

const buildDecisionSentence = ({
  devices,
  context,
  projectedOverHardCap,
  peakTargetOnTrackKw,
  projectionTone,
  meta,
}: {
  devices: PlanDeviceSnapshot[];
  context: HeroContext;
  projectedOverHardCap: boolean;
  peakTargetOnTrackKw?: number;
  projectionTone: ProjectionTone | null;
  meta: PlanMetaSnapshot;
}): { text: string; positive: boolean } => {
  const limited = devices.filter(isLimitedDevice);
  return buildSharedDecisionSentence({
    managedDeviceCount: devices.length,
    limitedCount: limited.length,
    resumingCount: devices.filter(isResumingDevice).length,
    dryRun: context.dryRun,
    jobs: context.jobs,
    ...resolveDutchHeroFacts(devices, context),
    projectedOverHardCap,
    peakTargetOnTrackKw,
    projectedOverBudget: projectedOverHardCap
      || projectionTone === 'warning' || projectionTone === 'critical',
    // In simulation, judged by the draw with control on (`withControlOn`), as the plan is.
    gridImportHigh: meta.gridImportTargetKw !== null && resolveProjectionBasis(meta).drawKw > meta.gridImportTargetKw,
    ...(meta.powerIsMeasured && meta.unrelievedPhase ? { unrelievedPhase: meta.unrelievedPhase } : {}),
    ...(meta.powerIsMeasured && meta.exportPhase ? { exportPhase: meta.exportPhase } : {}),
    ...resolveHeldForPhase(limited),
    safePaceKw: meta.softLimitKw,
    capacityPeriodMinutes: meta.capacityPeriodMinutes,
    deferredObjectiveAvoidCount: limited.filter((d) => d.status.holdCause === 'smart_task').length,
    smartTaskDoneCount: limited.filter((d) => d.status.holdCause === 'smart_task_done').length,
    solarSurplusWaitingCount: limited.filter((d) => d.status.holdCause === 'solar_surplus').length,
    dailyBudgetLimitedCount: limited.filter((d) => d.status.holdCause === 'daily_budget').length,
    resumeWaitCount: limited.filter((d) => d.status.holdCause === 'resume_wait').length,
    // Counted over ALL devices, not just `limited`: the breaching device has
    // Power-limit control off (`controllable === false` → not held), and a
    // still-sheddable managed device is one PELS could yet ease off (running).
    capacityControlOffCount: devices.filter(isBreachingControlOffDevice).length,
    sheddableManagedRunningCount: devices.filter(isSheddableManagedRunningDevice).length,
    supplyingBatteries: resolveSupplyingBatteries(devices),
    wouldSupplyBatteries: resolveWouldSupplyBatteries(devices),
  });
};

// ─── Power bar helpers ────────────────────────────────────────────────────────

const pctOf = (kw: number, scaleKw: number): number =>
  Math.max(0, Math.min(100, (kw / scaleKw) * 100));

type BarScale = {
  total: number;
  controlled: number;
  uncontrolled: number;
  safePaceKw: number;
  gridImportCeiling: GridImportCeiling;
  scaleKw: number;
  softLimitSource: Exclude<PlanMetaSnapshot['softLimitSource'], null>;
  budgetPaceKw: number | null;
  projectedExemptKw: number | null;
  periodMinutes: CapacityPeriodMinutes;
};

type MeterMarker = {
  kind: 'projected' | 'target' | 'cap';
  positionPct: number;
  tone?: MeterTone;
  tooltip?: string;
  // Short legend label and screen-reader label, sourced from the local
  // `planHeroSummary` helpers so the two bar legends use the same wording.
  labels: HeroMeterMarkerLabels;
};

type MeterTone = 'good' | 'warning' | 'critical';
type ProjectionTone = 'good' | 'warning' | 'critical';

const clampPct = (value: number): number => Math.max(0, Math.min(100, value));

const computePowerBarScale = (
  headline: HeroHeadline,
  meta: PlanMetaSnapshot,
): BarScale | null => {
  // `meta.softLimitKw` alone: it is required on the wire, and the
  // `?? capacitySoftLimitKw ?? 0` chain this used to carry was two fallbacks
  // deep on a value the planner writes every cycle. A zero safe pace is a real
  // state, not an absent one (a spent capacity period, an exhausted daily
  // budget): the bar draws all of the draw as overflow against a tick at zero,
  // and the split still renders.
  const { softLimitKw: safePaceKw, softLimitSource } = meta;
  if (safePaceKw === null || softLimitSource === null || safePaceKw < 0) return null;
  const total = Math.max(0, headline.totalKw);
  const controlled = Math.max(0, Math.min(total, headline.controlledKw));
  // Derive background as the residual after the managed segment. `totalKw`,
  // `controlledKw`, and `uncontrolledKw` are each rounded independently in the
  // plan meta, so using `headline.uncontrolledKw` directly can make the rendered
  // bar (managed + background) disagree with the headline kW value. Computing
  // the residual keeps the segmented gauge consistent with the number above it
  // and ensures over-threshold tones reflect the full draw.
  const uncontrolled = Math.max(0, total - controlled);
  // This is an instantaneous-power gauge: its scale follows current draw and
  // the safe pace PELS reacts to. The capacity-period hard cap belongs on the
  // energy bar in kWh, not on this axis.
  const gridScaleKw = meta.gridImportCeiling.kind === 'off' ? [] : [meta.gridImportCeiling.limitKw * 1.2];
  const scaleKw = Math.max(safePaceKw * 1.2, ...gridScaleKw, total * 1.05);
  // Nothing drawn against a zero pace leaves no scale to place anything on.
  if (scaleKw <= 0) return null;
  return {
    total,
    controlled,
    uncontrolled,
    safePaceKw,
    gridImportCeiling: meta.gridImportCeiling,
    scaleKw,
    softLimitSource,
    budgetPaceKw: meta.budgetPaceKw,
    projectedExemptKw: meta.projectedExemptKw,
    periodMinutes: meta.capacityPeriodMinutes,
  };
};

type EnergyBarScale = {
  usedKWh: number;
  budgetKWh: number;
  // The hard cap expressed as this hour's kWh ceiling (cap kW × 1 h). The
  // budget is `cap − safety margin`, so this sits above `budgetKWh`; crossing
  // it is what "Above hard cap" means (an hourly-average tariff-step boundary,
  // never an instantaneous kW comparison).
  hardCapKWh: number | null;
  /** Which hard cap `hardCapKWh` is (the configured one, or this month's peak) and the configured one. */
  hardCap: HeroHardCap;
  controlledKWh: number;
  uncontrolledKWh: number;
  projectedKWh: number | null;
  /** In Simulation mode, the energy so far as live control would have it; the projection follows it. */
  withControlOnKWh: number | null;
  periodMinutes: CapacityPeriodMinutes;
};

const computeEnergyBarScale = (meta: PlanMetaSnapshot): EnergyBarScale | null => {
  const { usedKWh, hourControlledKWh, hourUncontrolledKWh } = meta;
  const budgetKWh = meta.hourBudgetKWh;
  // Only the real question survives: a zero allocation means there is no energy
  // bar to draw. `usedKWh` and `budgetKWh` are both required on the wire, so
  // the two `typeof` checks that used to sit here asked whether the planner had
  // done its job.
  if (meta.capacitySoftLimitKw === null || !meta.capacityPeriodCoverageComplete || budgetKWh <= 0) return null;
  const { totalKw, minutesRemaining } = meta;
  // The zero floor for net-export hours lives in the shared helper (also used
  // by the `pels_status` producer for the "Above hard cap" trajectory flag).
  // Keep `null` (no power/time signal) distinct from a clamped 0.
  const basis = resolveProjectionBasis(meta);
  const projectedKWh = totalKw !== null && minutesRemaining !== null
    ? computeProjectedPeriodEnergyKWh(basis.usedKWh, basis.drawKw, minutesRemaining)
    : null;
  return {
    usedKWh,
    budgetKWh,
    hardCapKWh: capacityPeriodEnergyKWh(meta.hardCapLimitKw, meta.capacityPeriodMinutes),
    hardCap: meta,
    controlledKWh: typeof hourControlledKWh === 'number' ? Math.max(0, hourControlledKWh) : 0,
    uncontrolledKWh: typeof hourUncontrolledKWh === 'number' ? Math.max(0, hourUncontrolledKWh) : 0,
    projectedKWh,
    withControlOnKWh: meta.withControlOn?.usedKWh ?? null,
    periodMinutes: meta.capacityPeriodMinutes,
  };
};

// 'critical' = on pace past the hard cap itself — the hour is projected to
// land on a higher tariff step, the one genuinely alarming trajectory. The
// cap rung is checked FIRST via the shared predicate (same verdict as the
// `pels_status` producer's `projectedOverHardCap`; the good-band tolerance
// must never mask it) and never fires when no cap is known. 'warning' = on
// pace past the hourly budget — usually cap − safety margin, but the tighter
// daily-pacing allocation when that binds — which exists to absorb exactly
// this, so it stays a warn.
const resolveProjectionTone = (scale: EnergyBarScale): ProjectionTone => {
  if (scale.projectedKWh === null) return 'good';
  if (isProjectedOverHardCap({ projectedKWh: scale.projectedKWh, hardCapKWh: scale.hardCapKWh })) {
    return 'critical';
  }
  const overage = scale.projectedKWh - scale.budgetKWh;
  const tolerance = Math.max(scale.budgetKWh * 0.02, 0.05);
  if (overage <= tolerance) return 'good';
  return 'warning';
};

// ─── Sub-components ───────────────────────────────────────────────────────────

// Overview hero answers "am I OK right now?". The chip rail is pared back to
// the live status signal. Mode and
// price-level chips were demoted in PR9 (owner walk 2026-05-17): mode is a
// stable filter belonging to page chrome, and price-level is a Budget concern.
// See notes/overview-hero-spec.md § "Chip row".
const HeroChipRow = ({ heroStatus, meta }: { heroStatus: HeroStatus; meta: PlanMetaSnapshot }) => {
  const { capacityPeriodMinutes } = meta;
  const gridBinding = meta.softLimitSource === 'grid';
  // The old freshness chip ('Delayed'/'No data') is retired: staleness is the
  // global no-readings banner's fact, rendered above the hero (owner ruling
  // 2026-08-31 — banner only).
  const statusLabel = gridBinding && heroStatus === 'above-safe-pace'
    ? 'Grid import pressure' : HERO_STATUS_LABEL[heroStatus] ?? null;
  return (
    <div class={statusLabel ? 'plan-hero__chips' : 'plan-hero__chips plan-hero__chips--icon-only'}>
      <div class="plan-hero__chip-rail">
        {statusLabel && <Chip tone={HERO_STATUS_CHIP_TONE[heroStatus]}>{statusLabel}</Chip>}
      </div>
      <MdIconButton
        class="plan-hero__info-button"
        type="button"
        aria-label="About this card"
        data-tooltip={formatHeroInfoTooltip(
          capacityPeriodMinutes, meta.capacitySoftLimitKw !== null, meta.gridImportCeiling,
        )}
      >
        <InformationIcon class="plan-hero__info-icon" width="20" height="20" />
      </MdIconButton>
    </div>
  );
};

// Power bar segments: [managed][background][free], rendered as proportional
// blocks against `scaleKw`. The trailing rendered segment carries the
// over-threshold tone when the cumulative draw is past the safe pace, so the
// tone follows what is actually drawn (`controlled + uncontrolled`) rather
// than a separate `total` that may include unaccounted load. When the
// background segment is absent (managed load alone exceeds the threshold) the
// managed segment becomes the trailing block and carries the tone — otherwise
// a green bar would silently under-report a threshold violation. There is
// deliberately no instantaneous over-hard-cap tone: the cap is an
// hourly-average ceiling, so the alert story lives on the chip/rim and the
// energy bar's projection marker instead.
const PowerMeterSegments = ({
  scale,
  isLimiting,
}: {
  scale: BarScale;
  isLimiting: boolean;
}) => {
  const managedPct = pctOf(scale.controlled, scale.scaleKw);
  const backgroundPct = pctOf(scale.uncontrolled, scale.scaleKw);
  const drawnKw = scale.controlled + scale.uncontrolled;
  const overSafePace = drawnKw > scale.safePaceKw;
  // The overflow tone is applied to the trailing visible segment. Background
  // gets it whenever it is present; managed gets it only when background is
  // absent so the two segments never both carry the tone.
  const managedTrailing = backgroundPct <= 0;
  // Gentle managed-segment breathing (v2.7.3) is the hero's single live
  // moment: 3.5s opacity oscillation while PELS is actively limiting. The CSS
  // rule respects `prefers-reduced-motion: reduce`.
  return (
    <span class="pels-meter-segments" aria-hidden="true">
      {managedPct > 0 && (
        <span
          class="pels-meter-segments__seg pels-meter-segments__seg--managed"
          style={{ width: `${managedPct}%` }}
          data-over-safe-pace={managedTrailing && overSafePace ? '' : undefined}
          data-limiting={isLimiting ? '' : undefined}
        />
      )}
      {backgroundPct > 0 && (
        <span
          class="pels-meter-segments__seg pels-meter-segments__seg--background"
          style={{ width: `${backgroundPct}%` }}
          data-over-safe-pace={overSafePace ? '' : undefined}
        />
      )}
    </span>
  );
};

const PelsMeterTrack = ({
  fill,
  markers,
}: {
  fill: ComponentChild;
  markers: MeterMarker[];
}) => (
  <div class="pels-meter-track">
    {fill}
    {markers.map((marker) => (
      // `role="img"` + `aria-label` give screen readers the same content the
      // sighted user sees on the tippy.js tooltip wired by `data-tooltip`.
      // Avoid native `title=` here because `setTooltip` strips it when
      // `data-tooltip` is present (see `tooltips.ts`) — native tooltips would
      // also stack on top of the tippy popover.
      <span
        key={marker.kind}
        role="img"
        aria-label={marker.labels.aria}
        class={`pels-meter-track__marker pels-meter-track__marker--${marker.kind}`}
        style={{ left: `${clampPct(marker.positionPct)}%` }}
        data-tone={marker.tone}
        data-tooltip={marker.tooltip}
      />
    ))}
  </div>
);

// Sublegend rendered below a meter for every marker it carries. A marker's
// meaning otherwise lives only in its `aria-label` + a tippy.js tooltip, and
// the tooltip is non-discoverable on touch (no hover) — so even a SINGLE
// marker (the safe-pace tick on the power bar) needs a visible key, not just a
// colour cue. Hidden from screen readers
// (`aria-hidden`) because the per-marker `aria-label` already describes each
// marker.
const MeterLegend = ({ markers }: { markers: MeterMarker[] }) => {
  if (markers.length < 1) return null;
  return (
    <div class="plan-hero__legend" aria-hidden="true">
      {markers.map((marker) => (
        <span key={marker.kind} class="plan-hero__legend-item">
          <span
            class={`plan-hero__legend-swatch plan-hero__legend-swatch--${marker.kind}`}
            data-tone={marker.tone}
          />
          <span class="plan-hero__legend-label">{marker.labels.short}</span>
        </span>
      ))}
    </div>
  );
};

const PowerMeter = ({ scale, isLimiting }: { scale: BarScale; isLimiting: boolean }) => {
  // A binding grid target is drawn as its ceiling's tick below, never as a safe pace.
  const markers: MeterMarker[] = scale.softLimitSource === 'grid' ? [] : [{
    kind: 'target',
    positionPct: pctOf(scale.safePaceKw, scale.scaleKw),
    tooltip: formatSafePaceTooltip(scale.safePaceKw, scale.softLimitSource, scale.periodMinutes, {
      budgetPaceKw: scale.budgetPaceKw,
      projectedExemptKw: scale.projectedExemptKw,
    }),
    labels: formatSafePaceMeterMarkerLabels(scale.safePaceKw),
  }];
  const grid = scale.gridImportCeiling;
  if (grid.kind === 'on') {
    const label = `${formatGridImportCeilingName(grid)} ${grid.limitKw.toFixed(1)} kW`;
    markers.push({
      kind: 'cap',
      positionPct: pctOf(grid.limitKw, scale.scaleKw),
      tooltip: 'PELS reduces flexible loads before this level, using the latest observed grid import.',
      labels: { short: label, aria: label },
    });
  }
  return (
    <>
      <PelsMeterTrack fill={<PowerMeterSegments scale={scale} isLimiting={isLimiting} />} markers={markers} />
      <MeterLegend markers={markers} />
    </>
  );
};

// Two mutually exclusive sublines under the Power-now headline, matching
// `notes/overview-hero-spec.md` § "Power now":
//   - on track:           "PELS starts reducing loads near 12.0 kW · set by this hour's pace"
//   - above safe pace:    "1.5 kW above the reduction threshold (12.0 kW · set by today's budget)"
// The subline only ever compares against the safe pace PELS reacts to — never
// against the hard cap, which is an hourly-average ceiling, not an
// instantaneous threshold.
//
// The source clause is the hero's half of the 2026-08-02 split: the hero names
// the ceiling limiting the HOUSE, device cards state what each device needs.
// Since the cards stopped repeating it, this is where the owner learns it — so
// it is visible text, not the hover tooltip it used to be (nothing hovers in the
// Homey WebView).
// When the grid target binds, the subline names the setting that sets the ceiling
// (Grid import limit or Main fuse) and the level where PELS starts acting.
// "Starts" keeps it conditional: it shows the threshold whether or not import has reached it.
const formatGridImportSubline = (ceiling: GridImportCeiling, targetKw: number): string => {
  const threshold = `PELS starts reducing loads near ${targetKw.toFixed(2)} kW`;
  return ceiling.kind === 'off' ? threshold : `${formatGridImportCeilingName(ceiling)} ${ceiling.limitKw.toFixed(1)} kW · ${threshold}`;
};

const resolvePowerSubline = (headline: HeroHeadline, meta: PlanMetaSnapshot): string => {
  const source = meta.softLimitSource;
  if (headline.softLimitKw === null || source === null) return 'Power limits off';
  if (source === 'grid') return formatGridImportSubline(meta.gridImportCeiling, headline.softLimitKw);
  const sourceText = resolveSafePaceSourceText(source, meta.capacityPeriodMinutes);
  return headline.overSoftLimit
    ? formatAboveSafePaceSubline(headline.totalKw, headline.softLimitKw, sourceText)
    : formatSafePaceSubline(headline.softLimitKw, sourceText);
};

const PowerSection = ({
  headline,
  meta,
  isLimiting,
  solarNowText,
  hasControllableDevice,
}: {
  headline: HeroHeadline;
  meta: PlanMetaSnapshot;
  isLimiting: boolean;
  solarNowText: string | null;
  hasControllableDevice: boolean;
}) => {
  const scale = computePowerBarScale(headline, meta);
  const hourlyPaceExplanation = formatHourlyPaceExplanation(meta);
  const safePaceComposition = scale === null || scale.softLimitSource === 'grid' ? null : formatSafePaceComposition(
    scale.safePaceKw,
    scale.softLimitSource,
    {
      budgetPaceKw: scale.budgetPaceKw,
      projectedExemptKw: scale.projectedExemptKw,
    },
  );
  // M3: one tonal story per surface. The hero rim + status chip already carry
  // the warn/alert signal — the headline tone stays neutral.
  return (
    <div class="plan-hero__section">
      <p class="plan-hero__section-label eyebrow">Power now</p>
      <div class="plan-hero__headline plan-hero__metric">
        <span class="plan-hero__metric-value">{headline.totalKw.toFixed(1)}</span>
        {' '}
        <span class="plan-hero__metric-qualifier">kW</span>
      </div>
      <div class="plan-hero__subline">
        {resolvePowerSubline(headline, meta)}
      </div>
      {hourlyPaceExplanation && <p class="pels-card-supporting">{hourlyPaceExplanation}</p>}
      {solarNowText !== null && (
        <div class="plan-hero__subline plan-hero__subline--muted" id="plan-hero-solar-now">
          {solarNowText}
        </div>
      )}
      {scale && (
        <div class="plan-hero__bar-group">
          <PowerMeter scale={scale} isLimiting={isLimiting} />
          {/* A known-zero split renders ("managed is idle"), but only when the
              house actually has a device PELS can control — for background-only
              households `sumControlledUsageKw` answers a known 0 forever, and a
              permanent "Managed 0.0 kW" line is noise, not reassurance.

              There is no `splitKnown` term any more. It tested
              `controlledKw !== null` — the half that ALWAYS resolves — and the
              headline only exists once the view has established there is a
              meter reading, so both halves are known by construction here. */}
          {hasControllableDevice && (
            <div class="plan-hero__energy-support">
              Managed {scale.controlled.toFixed(1)} kW · Background {scale.uncontrolled.toFixed(1)} kW
            </div>
          )}
          {safePaceComposition !== null && (
            <div class="plan-hero__energy-support plan-hero__safe-pace-composition">
              {safePaceComposition}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const resolveEnergyFillTone = (scale: EnergyBarScale): MeterTone => (
  scale.usedKWh > scale.budgetKWh ? 'warning' : 'good'
);

const EnergyMeterFill = ({ scale, scaleKWh }: { scale: EnergyBarScale; scaleKWh: number }) => (
  <span
    class="pels-meter-track__fill"
    data-tone={resolveEnergyFillTone(scale)}
    style={{ width: `${pctOf(scale.usedKWh, scaleKWh)}%` }}
  />
);

const EnergyMeter = ({ scale }: { scale: EnergyBarScale }) => {
  // Shared with the energy section's projected-text computation so the marker's
  // visual position matches the printed `projected / budget` ratio when under
  // budget. See `computeEnergyBarScaleKWh`.
  const scaleKWh = computeEnergyBarScaleKWh(
    scale.budgetKWh,
    scale.projectedKWh,
    scale.usedKWh,
    scale.hardCapKWh,
  );
  const projectionTone = resolveProjectionTone(scale);
  const markers: MeterMarker[] = [
    {
      kind: 'target',
      positionPct: pctOf(scale.budgetKWh, scaleKWh),
      tooltip: `Budget this ${capacityPeriodNoun(scale.periodMinutes)} ${scale.budgetKWh.toFixed(1)} kWh`,
      labels: formatEnergyMeterMarkerLabels('target', scale.budgetKWh, scale.periodMinutes),
    },
  ];
  if (scale.projectedKWh !== null) {
    markers.push({
      kind: 'projected',
      positionPct: pctOf(scale.projectedKWh, scaleKWh),
      tone: projectionTone,
      tooltip: `Projected this ${capacityPeriodNoun(scale.periodMinutes)}`
        + `${scale.withControlOnKWh === null ? '' : ' with control on'} ${scale.projectedKWh.toFixed(2)} kWh`,
      labels: formatEnergyMeterMarkerLabels(
        scale.withControlOnKWh === null ? 'projected' : 'projected_with_control_on',
        scale.projectedKWh,
        scale.periodMinutes,
      ),
    });
  }
  // The cap's hourly kWh — the line that turns the projection red — renders in
  // every hour. `computeEnergyBarScaleKWh` includes the cap in the scale, so the
  // `<= scaleKWh` guard below can no longer drop it: the cap normally sits ABOVE
  // the budget (`cap − safety margin`), which used to push it off-scale in
  // exactly the calm hours where seeing it is reassuring.
  if (scale.hardCapKWh !== null && scale.hardCapKWh <= scaleKWh) {
    markers.push({
      kind: 'cap',
      positionPct: pctOf(scale.hardCapKWh, scaleKWh),
      tooltip: formatHardCapEnergyTooltip(scale.hardCapKWh, scale.periodMinutes, scale.hardCap),
      labels: formatEnergyMeterMarkerLabels('cap', scale.hardCapKWh, scale.periodMinutes, scale.hardCap.hardCapSource),
    });
  }
  return (
    <>
      <PelsMeterTrack fill={<EnergyMeterFill scale={scale} scaleKWh={scaleKWh} />} markers={markers} />
      <MeterLegend markers={markers} />
    </>
  );
};

const EnergySection = ({
  meta,
  cheapestUpcomingText,
}: {
  meta: PlanMetaSnapshot;
  cheapestUpcomingText: string | null;
}) => {
  const scale = computeEnergyBarScale(meta);
  if (!scale) return null;
  // Numeric-first hero stack: the used value leads as the dominant number, the
  // budget context trails as a quiet qualifier. The split is presentation-only
  // (`formatEnergyUsedOfBudgetParts`); `lead + " " + qualifier` is the canonical
  // wording, pinned verbatim by a test, so a log breadcrumb composed from the
  // same parts could not drift from what is rendered here.
  const usedParts = formatEnergyUsedOfBudgetParts(scale.usedKWh, scale.budgetKWh);
  const projectionTone = resolveProjectionTone(scale);
  // Subtraction (v2.7.3): the warning emoji was redundant — the projection
  // marker on the energy bar already carries the over-budget tone, and the
  // status chip says "Above budget". The minutes-remaining subline was
  // dropped for the same reason (the projection marker implies the time
  // axis). Reducing the subline count keeps the energy section calm.
  const projectedText = formatProjectedEnergySubline(scale.projectedKWh, scale.withControlOnKWh);
  // Tone mapping mirrors the CSS contract in style.css (".plan-hero__subline
  // [data-tone='warn']"): only the warn rung paints amber. The critical /
  // alert rung deliberately falls through to the neutral subline color so
  // "red headline + red subline + red chip + red rim" stays a single tonal
  // voice rather than four redundant ones.
  const projectedTone = projectionTone === 'warning' ? 'warn' : undefined;
  return (
    <div class="plan-hero__section">
      <p class="plan-hero__section-label eyebrow">
        Energy used this {capacityPeriodNoun(scale.periodMinutes)}
      </p>
      <div class="plan-hero__headline plan-hero__metric">
        <span class="plan-hero__metric-value">{usedParts.lead}</span>
        {' '}
        <span class="plan-hero__metric-qualifier">{usedParts.qualifier}</span>
      </div>
      {projectedText !== null && (
        <div class="plan-hero__subline" data-tone={projectedTone}>{projectedText}</div>
      )}
      <div class="plan-hero__bar-group">
        <EnergyMeter scale={scale} />
      </div>
      {cheapestUpcomingText !== null && (
        <div class="plan-hero__subline plan-hero__subline--anticipation">
          {cheapestUpcomingText}
        </div>
      )}
    </div>
  );
};

// ─── PlanHero component ───────────────────────────────────────────────────────

export type { HeroContext } from '../planHeroSummary.ts';

// Format an upcoming-hour timestamp in the user's locale, 24h clock — matches
// the dayViewChart x-axis convention used elsewhere in the settings UI.
const formatClockTimeShort = (timestampMs: number): string => {
  const date = new Date(timestampMs);
  const h = date.getHours().toString().padStart(2, '0');
  const m = date.getMinutes().toString().padStart(2, '0');
  return `${h}:${m}`;
};

const STALE_PRICE_AGE_MS = 6 * 60 * 60 * 1000;

const resolveCheapestUpcomingText = (
  prices: SettingsUiPricesPayload | null | undefined,
  nowMs: number,
): string | null => {
  if (!prices) return null;
  const combined = prices.combinedPrices;
  if (!combined || typeof combined !== 'object') return null;
  // The combined-prices payload shape lives in
  // `packages/settings-ui/src/ui/combinedPrices.ts` so the horizon chart
  // (`deadlinePlanData.ts`) and this anticipation subline agree on which
  // entries are valid.
  const hours = normalizeCombinedPrices(combined)
    .flatMap((row) => {
      const startsAtMs = new Date(row.startsAt).getTime();
      return Number.isFinite(startsAtMs) ? [{ startsAtMs, price: row.total }] : [];
    });
  if (hours.length === 0) return null;
  // Stale-data gate: if even the latest entry is more than 6h in the past the
  // payload predates the current window and we should not anticipate from it.
  const latest = hours.reduce((best, hour) => (hour.startsAtMs > best ? hour.startsAtMs : best), 0);
  if (latest + STALE_PRICE_AGE_MS < nowMs) return null;
  // Scale to the same display unit the smart-task and Budget price surfaces use
  // (øre → kr ÷ divisor) so adjacent tabs never show the same magnitude in two
  // units — the Overview subline reads `0.32 kr/kWh`, not `32 øre/kWh`.
  const costDisplay = resolveCostDisplayFromCombinedPrices(combined);
  return formatCheapestUpcomingHour({
    hours,
    nowMs,
    unitLabel: resolveInlinePriceUnit(costDisplay),
    divisor: costDisplay.divisor,
    formatClockTime: formatClockTimeShort,
  });
};

const resolvePeakTargetOnTrackKw = (
  meta: PlanMetaSnapshot,
  energyScale: EnergyBarScale | null,
  dryRun: boolean,
  overReductionThreshold: boolean,
): number | undefined => (
  !overReductionThreshold
  && meta.softLimitSource === 'capacity'
  && meta.hardCapSource === 'configured'
  && (!dryRun || meta.withControlOn !== undefined)
  && energyScale !== null
  && energyScale.projectedKWh !== null
  && energyScale.hardCapKWh !== null
  && energyScale.projectedKWh < Math.min(energyScale.budgetKWh, energyScale.hardCapKWh)
    ? meta.hardCapLimitKw : undefined
);

export const PlanHero = ({
  plan,
  prices,
  solarNowInput,
  context,
  nowMs,
}: {
  plan: PlanSnapshot | null;
  prices?: SettingsUiPricesPayload | null;
  solarNowInput?: SolarNowInput | null;
  context: HeroContext;
  nowMs: number;
}) => {
  const meta = plan?.meta;
  const devices = plan?.devices ?? [];

  if (meta === undefined) {
    return (
      <div class="plan-hero pels-hero" aria-live="polite" aria-busy="true">
        <div class="plan-hero__placeholder pels-skeleton-stack" aria-hidden="true">
          <span class="pels-skeleton pels-skeleton--headline"></span>
          <span class="pels-skeleton pels-skeleton--subline"></span>
          <span class="pels-skeleton pels-skeleton--hero"></span>
        </div>
        <span class="visually-hidden">Loading overview…</span>
      </div>
    );
  }

  // The hero's one question, asked once: was this cycle measured. When it was
  // not, nothing computed is honest to draw — not a chip, not a subline, not a
  // bar — and the global no-readings banner above is the whole surface (owner
  // ruling 2026-09-02). shared-domain sits inward of this branch and carries no
  // "maybe there is no power" case; only the measured variant fits its input.
  if (!meta.powerIsMeasured) return null;
  const headline = formatHeroHeadline(meta);
  const energyScale = computeEnergyBarScale(meta);
  const projectionTone = energyScale ? resolveProjectionTone(energyScale) : null;
  // The over-cap trajectory verdict is computed from the same meta fields and
  // elapsed-period coverage verdict
  // the `pels_status` producer uses — NOT via `projectionTone`, which is gated
  // on the energy bar existing (`hourBudgetKWh > 0`). A zero-allocation
  // daily-budget hour hides the energy section but can still be on pace past
  // the cap; the chip and the widget must agree on that verdict.
  // Reads the narrowed meta: `totalKw` is a number by construction (a
  // snapshot always carries its reading), and `usedKWh` / `minutesRemaining`
  // are required. The three `typeof` guards this replaces were the last place
  // the hero re-asked whether the planner had produced its own required fields.
  const projectionBasis = resolveProjectionBasis(meta);
  const projectedOverHardCap = meta.capacitySoftLimitKw !== null && meta.capacityPeriodCoverageComplete && isProjectedOverHardCap({
    projectedKWh: computeProjectedPeriodEnergyKWh(
      projectionBasis.usedKWh,
      projectionBasis.drawKw,
      meta.minutesRemaining,
    ),
    hardCapKWh: capacityPeriodEnergyKWh(headline.hardLimitKw, meta.capacityPeriodMinutes),
  });
  const heroStatus = resolveHeroStatus(headline, devices, context.dryRun, projectionTone, projectedOverHardCap);
  const decision = buildDecisionSentence({
    devices,
    context,
    projectedOverHardCap,
    peakTargetOnTrackKw: resolvePeakTargetOnTrackKw(meta, energyScale, context.dryRun, headline.overSoftLimit),
    projectionTone,
    meta,
  });
  // The breathing animation runs only while the hero is actually limiting —
  // gated by an active limiting status (`above-safe-pace` or `over-hard-cap`)
  // *and* the presence of held devices, so a transient over-safe-pace blip
  // without active sheds stays still.
  const isLimiting = (heroStatus === 'above-safe-pace' || heroStatus === 'over-hard-cap')
    && devices.some(isLimitedDevice);
  const cheapestUpcomingText = resolveCheapestUpcomingText(prices, nowMs);
  // "Solar now" subline: resolver owns every gate (finiteness, staleness,
  // < 50 W production) — a stale or non-solar sample simply yields no line.
  const solarNow = resolveSolarNow(solarNowInput ?? null, nowMs);
  const solarNowText = solarNow !== null ? formatSolarNowSubline(solarNow) : null;

  return (
    <div class="plan-hero pels-hero" data-tone={HERO_STATUS_DATA_TONE[heroStatus]} aria-live="polite">
      <HeroChipRow heroStatus={heroStatus} meta={meta} />
      <PowerSection
        headline={headline}
        meta={meta}
        isLimiting={isLimiting}
        solarNowText={solarNowText}
        hasControllableDevice={devices.some((d) => d.controllable)}
      />
      {context.peakHoursTarget && <p class="plan-hero__subline">{context.peakHoursTarget}</p>}
      <EnergySection meta={meta} cheapestUpcomingText={cheapestUpcomingText} />
      <p class="plan-hero__decision" data-positive={decision.positive ? '' : undefined}>
        {decision.text}
      </p>
    </div>
  );
};
