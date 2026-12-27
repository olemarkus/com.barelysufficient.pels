import type {
  BatteryEnergyExportPolicy,
  BatteryEnergyHorizon,
  BatteryEnergyModel,
  BatteryEnergyPlan,
  BatteryEnergyPlanPeriod,
  BatteryEnergyPeriod,
  BatteryPriceExportPolicy,
} from '../../../packages/contracts/src/batteryPlan';
import {
  batteryAcTransitionKWh, batteryEnergyFlow, chargeLimitKW, deferredImportKWh,
  ENERGY_EPSILON_KWH, ENERGY_INTERVALS, periodNetDemandKWh, transitionPowerKW,
} from './batteryEnergyFlow';

type PlannedBatteryEnergy = Extract<BatteryEnergyPlan, { status: 'planned' }>;
type BatteryPlanFrontier =
  | { status: 'reachable'; routes: ReadonlyMap<number, Route> }
  | Extract<BatteryEnergyPlan, { status: 'infeasible' }>;

/**
 * The complete-plan comparison. `candidate` is the export-capable plan ending
 * at the baseline's stored energy; it is executable only when `selection` is
 * `export_candidate` and the owner authorized selling.
 */
export type BatteryExportEconomicsComparison =
  | { kind: 'candidate_infeasible' }
  | {
    kind: 'compared';
    selection: 'household' | 'export_candidate';
    candidate: PlannedBatteryEnergy;
    baselineEnergyCost: number;
    candidateEnergyCost: number;
    estimatedSavings: number;
    terminalEnergyKWh: number;
    exportPeriods: readonly {
      startsAtMs: number;
      durationMs: number;
      batteryPowerKW: number;
      batteryExportKWh: number;
    }[];
  };

/** Absolute numerical comparison tolerance in the horizon's money unit. */
const COST_COMPARISON_TOLERANCE = 1e-9;


type Route =
  | { kind: 'start'; energyKWh: number; cost: number; throughputKWh: number }
  | {
    kind: 'step';
    energyKWh: number;
    cost: number;
    throughputKWh: number;
    period: BatteryEnergyPeriod;
    previous: Route;
  };

/**
 * The represented stored-energy states: the even grid (capacity / 200 kWh,
 * ascending) and then the exact initial energy and reserve when they fall off
 * it. This order is the visiting order, which settles equal-cost ties.
 */
const GRID_SIZE = ENERGY_INTERVALS + 1;
type EnergyStates = { gridStepKWh: number; energies: readonly number[] };

const energyStates = (battery: BatteryEnergyModel): EnergyStates => {
  const grid = Array.from(
    { length: GRID_SIZE }, (_, index) => battery.capacityKWh * index / ENERGY_INTERVALS,
  );
  const onGrid = new Set(grid);
  const extra = [...new Set([battery.storedEnergyKWh, battery.minimumEnergyKWh])].filter(value => !onGrid.has(value));
  return { gridStepKWh: battery.capacityKWh / ENERGY_INTERVALS, energies: [...grid, ...extra] };
};

/**
 * Conservative work estimate for one solve, in attempted energy transitions.
 * Every represented origin may visit the entire reachable band plus exact
 * extra states. Ignoring demand, reserve and unreachable origins overestimates
 * work; this is a work-budget guard, not a wall-time guarantee.
 */
export function estimateBatteryEnergyTransitions(horizon: BatteryEnergyHorizon): number {
  return estimateTransitions(horizon, { kind: 'unbounded_direction' });
}

export function estimateActiveValueTransitions(horizon: BatteryEnergyHorizon): number {
  return estimateTransitions({ ...horizon, periods: horizon.periods.slice(1) }, HOUSEHOLD_ONLY);
}

function estimateTransitions(
  horizon: BatteryEnergyHorizon,
  policy: BatteryEnergyExportPolicy | { kind: 'unbounded_direction' },
): number {
  const { battery } = horizon;
  const states = energyStates(battery);
  const originCount = states.energies.length;
  const efficiency = Math.sqrt(battery.roundTripEfficiency);
  return horizon.periods.reduce((total, period) => {
    const hours = period.durationMs / 3_600_000;
    const room = policy.kind === 'unbounded_direction'
      ? { chargeKWh: Infinity, dischargeKWh: Infinity } : periodEnergyRoom(period, policy);
    const chargeKWh = Math.min(room.chargeKWh, Math.max(0, Math.min(battery.maxChargeKW, period.maxChargeKW)) * hours)
      * efficiency;
    const dischargeKWh = Math.min(room.dischargeKWh, Math.max(0, battery.maxDischargeKW) * hours) / efficiency;
    // reachableStates pads both ends by one state. An off-grid origin may
    // require one further rounded state, in addition to the inclusive end.
    const gridTargets = Math.min(
      GRID_SIZE, Math.ceil((chargeKWh + dischargeKWh) / states.gridStepKWh) + 4,
    );
    return total + originCount * (gridTargets + originCount - GRID_SIZE);
  }, 0);
}

/** Broad AC bounds common to all starting states in a period. */
function periodEnergyRoom(period: BatteryEnergyPeriod, policy: BatteryEnergyExportPolicy) {
  const hours = period.durationMs / 3_600_000;
  const netDemand = periodNetDemandKWh(period);
  const exportKWh = policy.kind === 'price_export' && period.exportPrice > 0 ? policy.netExportCeilingKW * hours : 0;
  return {
    chargeKWh: period.otherStorageKWh < -ENERGY_EPSILON_KWH
      ? 0 : Math.max(0, period.gridImportLimitKW * hours - netDemand),
    dischargeKWh: period.otherStorageKWh > ENERGY_EPSILON_KWH ? 0 : Math.max(0, netDemand + exportKWh),
  };
}

/** Visit the reachable portion of the grid in its original order. The final
 * transition check still owns feasibility. The band only rules out states
 * outside power, import, household demand and export bounds. */
function reachableStates(
  battery: BatteryEnergyModel,
  period: BatteryEnergyPeriod,
  states: EnergyStates,
  room: ReturnType<typeof periodEnergyRoom>,
  beforeKWh: number,
): { first: number; last: number } {
  const hours = period.durationMs / 3_600_000;
  const efficiency = Math.sqrt(battery.roundTripEfficiency);
  const chargeKWh = Math.min(room.chargeKWh, chargeLimitKW(battery, period, beforeKWh) * hours) * efficiency;
  const dischargeKWh = Math.min(room.dischargeKWh, Math.max(0, battery.maxDischargeKW) * hours) / efficiency;
  const first = Math.max(0, Math.floor((beforeKWh - dischargeKWh) / states.gridStepKWh) - 1);
  const last = Math.min(GRID_SIZE - 1, Math.ceil((beforeKWh + chargeKWh) / states.gridStepKWh) + 1);
  return { first, last };
}

// Both passes visit the grid band first, then any exact off-grid states.
const nextState = (index: number, last: number): number => (index === last ? GRID_SIZE : index + 1);

const energyValue = (battery: BatteryEnergyModel, energyKWh: number): number => (
  Math.max(0, energyKWh - battery.minimumEnergyKWh) * battery.terminalValuePerKWh
);

function periodCost(
  battery: BatteryEnergyModel, period: BatteryEnergyPeriod, ac: number, grid: number,
): number {
  const bill = Math.max(0, grid) * period.importPrice - Math.max(0, -grid) * period.exportPrice;
  return bill + Math.max(0, -ac) * battery.wearCostPerKWh;
}

type SuffixCost = { money: number; deferredKWh: number };

const HOUSEHOLD_ONLY = { kind: 'household_only' } as const;

function precedingCosts(
  battery: BatteryEnergyModel,
  period: BatteryEnergyPeriod,
  states: EnergyStates,
  costs: ReadonlyMap<number, SuffixCost>,
  deferredCost: number,
): Map<number, SuffixCost> {
  const prior = new Map<number, SuffixCost>();
  const room = periodEnergyRoom(period, HOUSEHOLD_ONLY);
  const netDemand = periodNetDemandKWh(period);
  const tails = states.energies.map(energy => costs.get(energy));
  for (const before of states.energies) {
    let bestRank = Infinity;
    let bestMoney = Infinity;
    let bestDeferredKWh = 0;
    const { first, last } = reachableStates(battery, period, states, room, before);
    for (let index = first; index < states.energies.length; index = nextState(index, last)) {
      const after = states.energies[index]!;
      const tail = tails[index];
      if (tail === undefined) continue;
      const ac = batteryAcTransitionKWh(battery, period, before, after, HOUSEHOLD_ONLY);
      if (ac === false) continue;
      const grid = netDemand + ac;
      const imported = Math.max(0, grid);
      const money = periodCost(battery, period, ac, grid) + tail.money;
      const deferredKWh = deferredImportKWh(period, imported) + tail.deferredKWh;
      const rank = money + deferredKWh * deferredCost;
      if (rank >= bestRank) continue;
      bestRank = rank;
      bestMoney = money;
      bestDeferredKWh = deferredKWh;
    }
    if (bestRank !== Infinity) prior.set(before, { money: bestMoney, deferredKWh: bestDeferredKWh });
  }
  return prior;
}

/** Cost of the remaining route from each represented state at the end of the active period. */
function remainingEnergyCosts(horizon: BatteryEnergyHorizon): ReadonlyMap<number, SuffixCost> {
  const { battery, periods } = horizon;
  const states = energyStates(battery);
  const deferredCost = deferredImportCostPerKWh(horizon);
  let costs = new Map(states.energies.map(
    energy => [energy, { money: -energyValue(battery, energy), deferredKWh: 0 }],
  ));
  for (const period of periods.slice(1).reverse()) {
    costs = precedingCosts(battery, period, states, costs, deferredCost);
  }
  return costs;
}

/** Follow adjacent feasible states only while the live trade pays. A useful
 * first step does not make it worthwhile to cross the next price breakpoint.
 * Deferred import is held fixed so capacity penalties cannot look like prices. */
function energyTrade(
  costs: ReadonlyMap<number, SuffixCost>, energies: readonly number[],
  fromKWh: number, stepKWh: number, pays: (value: number) => boolean,
): { marginalValue: number | undefined; availableKWh: number } {
  let previousKWh = fromKWh;
  let marginalValue: number | undefined;
  for (const nextKWh of energies) {
    const delta = nextKWh - previousKWh;
    if (Math.abs(delta) < stepKWh / 2) continue;
    const previous = costs.get(previousKWh);
    const next = costs.get(nextKWh);
    if (previous === undefined || next === undefined
      || Math.abs(next.deferredKWh - previous.deferredKWh) > ENERGY_EPSILON_KWH) break;
    const value = (previous.money - next.money) / delta;
    marginalValue ??= value;
    if (!pays(value)) break;
    previousKWh = nextKWh;
  }
  return { marginalValue, availableKWh: Math.abs(previousKWh - fromKWh) };
}

/** Only the active period is actionable. Budgeting remains with the fleet
 * owner, so several batteries share a bound on this second sweep. */
export function priceActiveBatteryPeriod(
  horizon: BatteryEnergyHorizon,
  plan: PlannedBatteryEnergy,
): PlannedBatteryEnergy {
  const [period] = horizon.periods;
  const [active, ...future] = plan.periods;
  if (period === undefined || active === undefined) return plan;

  const { battery } = horizon;
  const { energies, gridStepKWh } = energyStates(battery);
  // Measured export has already displaced a scheduled discharge. Value the
  // additional charge from the stock that is still in the battery.
  const energy = Math.max(active.energyBeforeKWh, active.energyAfterKWh);
  const states = [...energies].sort((left, right) => left - right);
  const costs = remainingEnergyCosts(horizon);
  const efficiency = Math.sqrt(battery.roundTripEfficiency);
  const avoidedCost = (period.importPrice - battery.wearCostPerKWh) * efficiency;
  const addition = energyTrade(costs, states.filter(state => state > energy), energy, gridStepKWh,
    value => value * efficiency - period.exportPrice > COST_COMPARISON_TOLERANCE);
  const retention = energyTrade(
    costs, states.filter(state => state < energy && state >= battery.minimumEnergyKWh).reverse(), energy, gridStepKWh,
    value => avoidedCost > 0 && avoidedCost - value > COST_COMPARISON_TOLERANCE,
  );
  const additional = addition.marginalValue;
  const retained = retention.marginalValue;
  // A staged fleet or charge taper may make the value curve discontinuous.
  // In that case retain the original policy rather than pricing a live trade.
  if (additional !== undefined && retained !== undefined && additional > retained + COST_COMPARISON_TOLERANCE) {
    return plan;
  }
  if (additional === undefined && retained === undefined) return plan;
  const pricedSolar = period.exportPrice > 0 && additional !== undefined;
  const suppliesDeficit = active.reason === 'hold_energy' && retention.availableKWh > ENERGY_EPSILON_KWH;
  const pricedPeriod = {
    ...active,
    storesSurplus: pricedSolar ? addition.availableKWh > ENERGY_EPSILON_KWH : active.storesSurplus,
    // Convert the available DC energy to a one-hour AC power ceiling, just as
    // reserve cover does. A stale level and a shrinking period cannot spend it sooner.
    ...(pricedSolar ? { surplusChargeCeilingW: 1000 * addition.availableKWh / efficiency } : {}),
    ...(suppliesDeficit ? { deficitDischargeCeilingW: 1000 * retention.availableKWh * efficiency } : {}),
    storedEnergyValue: {
      ...(additional === undefined ? {} : { additionalPerKWh: additional }),
      ...(retained === undefined ? {} : { retainedPerKWh: retained }),
    },
  };
  return { ...plan, periods: [pricedPeriod, ...future] };
}

/**
 * The route cost of a kWh of import left above a period's limit for later
 * batteries (`BatteryEnergyPeriod.laterSupplyKW`). It dwarfs any price or wear
 * in the horizon, so this battery covers what it can before leaving the rest.
 * It ranks routes only; a plan's reported costs never include it.
 */
const deferredImportCostPerKWh = (horizon: BatteryEnergyHorizon): number => {
  const largestPrice = horizon.periods.reduce((largest, period) => (
    Math.max(largest, Math.abs(period.importPrice), Math.abs(period.exportPrice))
  ), 0);
  return 1000 * (largestPrice + horizon.battery.wearCostPerKWh + 1);
};

const isBetter = (cost: number, throughputKWh: number, previous: Route | undefined): boolean => (
  previous === undefined
  || cost < previous.cost - ENERGY_EPSILON_KWH
  || (Math.abs(cost - previous.cost) <= ENERGY_EPSILON_KWH && throughputKWh < previous.throughputKWh)
);

// Only later batteries can cover deferred demand. A lone battery ranks routes
// solely by the money spent.
function deferredImportCost(period: BatteryEnergyPeriod, imported: number, costPerKWh: number): number {
  return period.laterSupplyKW > 0 ? deferredImportKWh(period, imported) * costPerKWh : 0;
}

function advancePeriod(
  battery: BatteryEnergyModel,
  period: BatteryEnergyPeriod,
  states: EnergyStates,
  current: ReadonlyMap<number, Route>,
  exportPolicy: BatteryEnergyExportPolicy,
  deferredCostPerKWh: number,
): ReadonlyMap<number, Route> {
  // First reach determines iteration order for ties. Index the same winners
  // by state so the inner loop never hashes a floating-point energy.
  const next = new Map<number, Route>();
  const winners = new Array<Extract<Route, { kind: 'step' }>>(states.energies.length);
  const room = periodEnergyRoom(period, exportPolicy);
  const netDemand = periodNetDemandKWh(period);
  for (const before of current.values()) {
    const { first, last } = reachableStates(battery, period, states, room, before.energyKWh);
    for (let index = first; index < states.energies.length; index = nextState(index, last)) {
      const energyKWh = states.energies[index]!;
      const ac = batteryAcTransitionKWh(battery, period, before.energyKWh, energyKWh, exportPolicy);
      if (ac === false) continue;
      const grid = netDemand + ac;
      const imported = Math.max(0, grid);
      const deferredCost = deferredImportCost(period, imported, deferredCostPerKWh);
      const cost = before.cost + periodCost(battery, period, ac, grid) + deferredCost;
      const powerKW = transitionPowerKW(battery, period, ac, imported);
      const throughputKWh = before.throughputKWh + Math.abs(powerKW) * period.durationMs / 3_600_000;
      const winner = winners[index];
      if (!isBetter(cost, throughputKWh, winner)) continue;
      /* eslint-disable functional/immutable-data -- Only this period's private frontier is mutable. */
      if (winner) {
        winner.cost = cost;
        winner.throughputKWh = throughputKWh;
        winner.previous = before;
      } else {
        const step = { kind: 'step' as const, energyKWh, cost, throughputKWh, period, previous: before };
        winners[index] = step;
        next.set(energyKWh, step);
      }
      /* eslint-enable functional/immutable-data */
    }
  }
  return next;
}

function chooseTerminal(battery: BatteryEnergyModel, current: ReadonlyMap<number, Route>): Route {
  // The caller invokes this only with the reachable terminal frontier. The
  // initial state is itself reachable when the requested horizon is empty.
  let selected: Route | undefined;
  let selectedObjective = Infinity;
  for (const route of current.values()) {
    const objective = route.cost - energyValue(battery, route.energyKWh);
    if (selected === undefined || objective < selectedObjective - ENERGY_EPSILON_KWH
      || (Math.abs(objective - selectedObjective) <= ENERGY_EPSILON_KWH
        && route.throughputKWh < selected.throughputKWh)) {
      selected = route;
      selectedObjective = objective;
    }
  }
  if (selected === undefined) throw new Error('A battery plan terminal must be reachable.');
  return selected;
}

function materializePlan(
  battery: BatteryEnergyModel, terminal: Route, policy: BatteryEnergyExportPolicy,
): PlannedBatteryEnergy {
  // Each live frontier retains only its winning predecessor per energy state.
  // The route is unwound without mutating a shared plan or input horizon.
  const reversed = new Map<number, BatteryEnergyPlanPeriod>();
  let route = terminal;
  while (route.kind === 'step') {
    const flow = batteryEnergyFlow(battery, route.period, route.previous.energyKWh, route.energyKWh, policy);
    if (flow === false) throw new Error('A selected battery transition must be feasible.');
    reversed.set(reversed.size, flow);
    route = route.previous;
  }
  const periods = Array.from(reversed.values()).reverse();
  const importCost = periods.reduce((sum, period) => sum + period.importCost, 0);
  const exportRevenue = periods.reduce((sum, period) => sum + period.exportRevenue, 0);
  const wearCost = periods.reduce((sum, period) => sum + period.wearCost, 0);
  const terminalEnergyValue = energyValue(battery, terminal.energyKWh);
  const energyCost = importCost - exportRevenue + wearCost;
  return {
    status: 'planned', periods, importCost, exportRevenue, wearCost, energyCost, terminalEnergyValue,
    objectiveCost: energyCost - terminalEnergyValue,
    terminalEnergyKWh: terminal.energyKWh,
    resolutionKWh: battery.capacityKWh / ENERGY_INTERVALS,
  };
}

/**
 * Lowest-cost path through a fixed stored-energy grid. This is a horizon-wide
 * dynamic program, not a cheap-period charging rule. Each period includes the
 * household's committed demand and AC import ceiling; battery export is never
 * admitted here (`compareBatteryExportEconomics` solves the export candidate).
 * Reserve, power, conversion loss, export opportunity cost, wear and
 * the configured value of usable energy beyond the horizon all affect choices.
 *
 * The optimum is over this represented grid (capacity / 200 kWh plus exact
 * observed energy/reserve), not a claim of continuous or forecast-perfect
 * optimality. Work is O(periods * 203 * reachable states per period), retained
 * routes O(periods * 203).
 * Short or constrained periods may have no feasible represented transition;
 * that returns an explicit outcome rather than fabricating a battery action.
 */
export function planBatteryEnergy(horizon: BatteryEnergyHorizon): BatteryEnergyPlan {
  const frontier = buildFrontier(horizon, HOUSEHOLD_ONLY);
  return frontier.status === 'infeasible'
    ? frontier
    : materializePlan(horizon.battery, chooseTerminal(horizon.battery, frontier.routes), HOUSEHOLD_ONLY);
}

function buildFrontier(horizon: BatteryEnergyHorizon, exportPolicy: BatteryEnergyExportPolicy): BatteryPlanFrontier {
  const { battery } = horizon;
  const states = energyStates(battery);
  const deferredCostPerKWh = deferredImportCostPerKWh(horizon);
  let current: ReadonlyMap<number, Route> = new Map([
    [battery.storedEnergyKWh, {
      kind: 'start', energyKWh: battery.storedEnergyKWh, cost: 0, throughputKWh: 0,
    }],
  ]);
  for (const period of horizon.periods) {
    current = advancePeriod(battery, period, states, current, exportPolicy, deferredCostPerKWh);
    if (current.size === 0) {
      const netDemandKWh = periodNetDemandKWh(period);
      const absoluteSupplyKWh = (period.gridImportLimitKW + period.laterSupplyKW + battery.maxDischargeKW)
        * period.durationMs / 3_600_000;
      return {
        status: 'infeasible', periodStartsAtMs: period.startsAtMs,
        reason: netDemandKWh > absoluteSupplyKWh ? 'power_limit' : 'reserve_or_power_limit',
      };
    }
  }
  return { status: 'reachable', routes: current };
}

/**
 * Compare a relaxed export solve with the household baseline from this exact
 * accepted horizon. Both solves use identical represented energy states. Fixing
 * the candidate's terminal to the baseline prevents liquidating initial stock
 * or a changed terminal credit from appearing as trading savings. The caller
 * has resolved complete export quotes; the owner's policy, not this result,
 * grants control permission.
 */
export function compareBatteryExportEconomics(
  horizon: BatteryEnergyHorizon,
  policy: BatteryPriceExportPolicy,
  baseline: PlannedBatteryEnergy,
): BatteryExportEconomicsComparison {
  const frontier = buildFrontier(horizon, policy);
  if (frontier.status === 'infeasible') return { kind: 'candidate_infeasible' };
  const terminal = frontier.routes.get(baseline.terminalEnergyKWh);
  if (terminal === undefined) return { kind: 'candidate_infeasible' };
  const candidate = materializePlan(horizon.battery, terminal, policy);
  const savings = baseline.energyCost - candidate.energyCost;
  const selected = savings > COST_COMPARISON_TOLERANCE;
  const exportPeriods = candidate.periods.flatMap(period => {
    const batterySupplyKWh = Math.max(0, -period.batteryPowerKW * period.durationMs / 3_600_000);
    const batteryExportKWh = Math.min(batterySupplyKWh, period.gridExportKWh);
    return batteryExportKWh > ENERGY_EPSILON_KWH ? [{
      startsAtMs: period.startsAtMs,
      durationMs: period.durationMs,
      batteryPowerKW: period.batteryPowerKW,
      batteryExportKWh,
    }] : [];
  });
  return {
    kind: 'compared', selection: selected ? 'export_candidate' : 'household', candidate,
    baselineEnergyCost: baseline.energyCost, candidateEnergyCost: candidate.energyCost,
    estimatedSavings: selected ? savings : 0, terminalEnergyKWh: candidate.terminalEnergyKWh,
    exportPeriods,
  };
}
