import type { EvDepartureMode } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  CreateSmartTaskDevice,
  CreateSmartTaskPreviewResponse,
  CreateSmartTaskQuickTarget,
} from './types';

// The quick-target step: loading while the app times each target, then the
// boxes with one selected. Start creates the selected target directly.
export type TimedQuickTargets = { kind: 'ready'; targets: CreateSmartTaskQuickTarget[]; selected: number };
export type QuickTargetsState = { kind: 'loading' } | TimedQuickTargets;

// Where "Back" from the goal form leads: the quick targets it was opened from,
// as they were timed, or out of the flow (to the widget that opened it) when
// the device offers none, or none could be timed.
export type ComposeOrigin = { kind: 'entry' } | { kind: 'quick'; quick: TimedQuickTargets };

// The creation flow walks four steps. `quick`, `compose` and `preview` carry
// the in-progress candidate so a re-render keeps the user's selections;
// `created` is a brief success flash before the flow closes.
export type FlowView =
  | {
    kind: 'quick';
    device: CreateSmartTaskDevice;
    quick: QuickTargetsState;
    submitting: boolean;
    error: string | null;
  }
  | {
    kind: 'compose';
    device: CreateSmartTaskDevice;
    origin: ComposeOrigin;
    // A cleared input stays a draft; preview requires a valid numeric goal.
    goal: number | null;
    readyByLocalTime: string;
    departureMode: EvDepartureMode;
    // Opt-in "Extra permissions", default off and carried through
    // compose → preview → create so the user's choice survives a re-render and
    // the preview/create reflect it. `limitLowerPriorityDevices` is only
    // offered when the device can use it (`device.supportsLimitLowerPriority`).
    exemptFromBudget: boolean;
    limitLowerPriorityDevices: boolean;
    pauseLowerPriorityDevices: boolean;
  }
  | {
    kind: 'preview';
    device: CreateSmartTaskDevice;
    origin: ComposeOrigin;
    goal: number;
    readyByLocalTime: string;
    departureMode: EvDepartureMode;
    exemptFromBudget: boolean;
    limitLowerPriorityDevices: boolean;
    pauseLowerPriorityDevices: boolean;
    response: CreateSmartTaskPreviewResponse;
    submitting: boolean;
    error: string | null;
  }
  | { kind: 'created' };

// The flow's own markup: the four step sections and the quick-target template.
// Each widget that hosts the flow carries the identical markup
// (`test/unit/smartTaskSharedMarkup.test.ts` holds them equal).
export type FlowTargets = {
  // Quick targets
  quickView: HTMLElement;
  quickBackBtn: HTMLButtonElement;
  quickTitle: HTMLElement;
  quickStatusEl: HTMLElement;
  quickList: HTMLElement;
  quickSummaryEl: HTMLElement;
  quickFinishEl: HTMLElement;
  quickErrorEl: HTMLElement;
  quickCustomizeBtn: HTMLButtonElement;
  quickStartBtn: HTMLButtonElement;
  quickTargetTemplate: HTMLTemplateElement;
  // Compose
  composeView: HTMLElement;
  composeBackBtn: HTMLButtonElement;
  composeTitle: HTMLElement;
  goalLabel: HTMLElement;
  goalValueEl: HTMLInputElement;
  goalUnitEl: HTMLElement;
  goalContextEl: HTMLElement;
  // The car's own reported charge limit, while the goal sits above it.
  goalCarLimitEl: HTMLElement;
  goalDecBtn: HTMLButtonElement;
  goalIncBtn: HTMLButtonElement;
  readyByLabel: HTMLElement;
  readyByInput: HTMLInputElement;
  readyByEchoEl: HTMLElement;
  departureField: HTMLElement;
  departureLabel: HTMLElement;
  departureSelect: HTMLSelectElement;
  departureHint: HTMLElement;
  composeErrorEl: HTMLElement;
  // Extra permissions disclosure
  extraPermsDisclosure: HTMLElement;
  extraPermsTitle: HTMLElement;
  extraPermsHint: HTMLElement;
  permBudgetToggle: HTMLElement;
  permBudgetInput: HTMLInputElement;
  permBudgetLabel: HTMLElement;
  permBudgetHint: HTMLElement;
  permLimitToggle: HTMLElement;
  permLimitInput: HTMLInputElement;
  permLimitLabel: HTMLElement;
  permLimitHint: HTMLElement;
  permReserveToggle: HTMLElement;
  permReserveInput: HTMLInputElement;
  permReserveLabel: HTMLElement;
  permReserveHint: HTMLElement;
  previewBtn: HTMLButtonElement;
  // Preview — task intent leads, followed by feasibility and estimates.
  previewView: HTMLElement;
  previewBackBtn: HTMLButtonElement;
  previewTitle: HTMLElement;
  previewDeviceEl: HTMLElement;
  previewGoalEl: HTMLElement;
  previewChartLegendEl: HTMLElement;
  previewChartPriceEl: HTMLElement;
  previewChartScheduledEl: HTMLElement;
  previewChartDepartureEl: HTMLElement;
  previewWarningHintEl: HTMLElement;
  previewFeasibilityEl: HTMLElement;
  previewCostEl: HTMLElement;
  previewCostSubtextEl: HTMLElement;
  previewChartEl: HTMLElement;
  previewWhenEl: HTMLElement;
  previewDepartureEl: HTMLElement;
  previewEnergyEl: HTMLElement;
  previewCaveatEl: HTMLElement;
  previewUnavailableEl: HTMLElement;
  previewErrorEl: HTMLElement;
  createBtn: HTMLButtonElement;
  previewEditBtn: HTMLButtonElement;
  // Created flash
  createdView: HTMLElement;
  createdMsgEl: HTMLElement;
};

const FLOW_ELEMENTS = {
  quickView: '[data-quick-view]',
  quickTitle: '[data-quick-title]',
  quickStatusEl: '[data-quick-status]',
  quickList: '[data-quick-list]',
  quickSummaryEl: '[data-quick-summary]',
  quickFinishEl: '[data-quick-finish]',
  quickErrorEl: '[data-quick-error]',
  composeView: '[data-compose-view]',
  composeTitle: '[data-compose-title]',
  goalLabel: '[data-goal-label]',
  goalUnitEl: '[data-goal-unit]',
  goalContextEl: '[data-goal-context]',
  goalCarLimitEl: '[data-goal-car-limit]',
  readyByLabel: '[data-ready-by-label]',
  readyByEchoEl: '[data-ready-by-echo]',
  departureField: '[data-departure-field]',
  departureLabel: '[data-departure-label]',
  departureHint: '[data-departure-hint]',
  composeErrorEl: '[data-compose-error]',
  extraPermsDisclosure: '[data-extra-perms]',
  extraPermsTitle: '[data-extra-perms-title]',
  extraPermsHint: '[data-extra-perms-hint]',
  permBudgetToggle: '[data-perm-budget]',
  permBudgetLabel: '[data-perm-budget-label]',
  permBudgetHint: '[data-perm-budget-hint]',
  permLimitToggle: '[data-perm-limit]',
  permLimitLabel: '[data-perm-limit-label]',
  permLimitHint: '[data-perm-limit-hint]',
  permReserveToggle: '[data-perm-reserve]',
  permReserveLabel: '[data-perm-reserve-label]',
  permReserveHint: '[data-perm-reserve-hint]',
  previewView: '[data-preview-view]',
  previewTitle: '[data-preview-title]',
  previewDeviceEl: '[data-preview-device]',
  previewGoalEl: '[data-preview-goal]',
  previewChartLegendEl: '[data-preview-chart-legend]',
  previewChartPriceEl: '[data-preview-chart-price]',
  previewChartScheduledEl: '[data-preview-chart-scheduled]',
  previewChartDepartureEl: '[data-preview-chart-departure]',
  previewWarningHintEl: '[data-preview-warning-hint]',
  previewFeasibilityEl: '[data-preview-feasibility]',
  previewCostEl: '[data-preview-cost]',
  previewCostSubtextEl: '[data-preview-cost-subtext]',
  previewChartEl: '[data-preview-chart]',
  previewWhenEl: '[data-preview-when]',
  previewDepartureEl: '[data-preview-departure]',
  previewEnergyEl: '[data-preview-energy]',
  previewCaveatEl: '[data-preview-caveat]',
  previewUnavailableEl: '[data-preview-unavailable]',
  previewErrorEl: '[data-preview-error]',
  createdView: '[data-created-view]',
  createdMsgEl: '[data-created-msg]',
} as const;

const FLOW_BUTTONS = {
  quickBackBtn: '[data-quick-back]',
  quickCustomizeBtn: '[data-quick-customize]',
  quickStartBtn: '[data-quick-start]',
  composeBackBtn: '[data-compose-back]',
  goalDecBtn: '[data-goal-dec]',
  goalIncBtn: '[data-goal-inc]',
  previewBtn: '[data-preview-btn]',
  previewBackBtn: '[data-preview-back]',
  createBtn: '[data-create-btn]',
  previewEditBtn: '[data-preview-edit]',
} as const;

const FLOW_INPUTS = {
  permBudgetInput: '[data-perm-budget-input]',
  permLimitInput: '[data-perm-limit-input]',
  permReserveInput: '[data-perm-reserve-input]',
  goalValueEl: '[data-goal-value]',
  readyByInput: '[data-ready-by-input]',
} as const;

const queryAll = (d: Document, selectors: Record<string, string>): Record<string, Element | null> => (
  Object.fromEntries(Object.entries(selectors).map(([key, selector]) => [key, d.querySelector(selector)]))
);

/** The flow's elements in `d`, or null when any is missing from the markup. */
export const resolveFlowTargets = (d: Document): FlowTargets | null => {
  const quickTargetTemplate = d.getElementById('quick-target-template');
  const departureSelect = d.querySelector('[data-departure-select]');
  const elements = queryAll(d, FLOW_ELEMENTS);
  const buttons = queryAll(d, FLOW_BUTTONS);
  const inputs = queryAll(d, FLOW_INPUTS);
  if (
    !(quickTargetTemplate instanceof HTMLTemplateElement)
    || !(departureSelect instanceof HTMLSelectElement)
    || Object.values(elements).some((el) => !(el instanceof HTMLElement))
    || Object.values(buttons).some((el) => !(el instanceof HTMLButtonElement))
    || Object.values(inputs).some((el) => !(el instanceof HTMLInputElement))
  ) {
    return null;
  }
  return { quickTargetTemplate, departureSelect, ...elements, ...buttons, ...inputs } as FlowTargets;
};
