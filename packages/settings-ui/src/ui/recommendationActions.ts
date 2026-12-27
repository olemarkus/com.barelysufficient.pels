import type { DeviceDetailFocus } from './cardActivation.ts';
import type { RecommendationTarget } from './recommendationsModel.ts';
import type { SetupJourneyStep } from './setupJourneyState.ts';
import { turnOnDailyDiagnosticsReport } from './diagnosticsReportSwitches.ts';
import {
  checkFlowConflictNow, hasEvSocFlowReporter, readIgnoredPowerUsageFlows, refreshFlowConflictFactsExplicit,
} from './flowConflictRefresh.ts';
import { state } from './state.ts';
import { showToast } from './toast.ts';

export type RecommendationNavigation = {
  openPanel: (panelId: string, setup?: SetupJourneyStep) => void;
  useQuarterHour: () => Promise<void>;
  openDevice: (deviceId: string, focus: DeviceDetailFocus) => void;
};

type RecommendationTask = { run: () => Promise<void>; failureMessage: string };

export const resolveRecommendationTask = (
  target: RecommendationTarget,
  navigation: RecommendationNavigation | null,
): RecommendationTask | null => {
  if (target.kind === 'quarter-hour' && navigation) {
    return { run: navigation.useQuarterHour, failureMessage: 'Could not save the averaging period.' };
  }
  if (target.kind === 'daily-report') {
    return { run: turnOnDailyDiagnosticsReport, failureMessage: 'Could not turn on the daily report.' };
  }
  if (target.kind === 'flow-conflict-check') {
    return {
      run: async () => {
        const conflict = await checkFlowConflictNow(target.deviceId);
        await showToast(
          conflict ? 'PELS still finds Flow control for this device.' : 'No conflicting Flow control found.',
          conflict ? 'warn' : 'ok',
        );
      },
      failureMessage: 'Could not check Homey Flows. Try again.',
    };
  }
  if (target.kind === 'ev-soc-flow-conflict-check') {
    return {
      run: async () => {
        await refreshFlowConflictFactsExplicit();
        const selectedCar = (state.evCarAssociations[target.deviceId]?.carIds.length ?? 0) > 0;
        const conflict = selectedCar && hasEvSocFlowReporter(target.deviceId);
        await showToast(
          conflict ? 'PELS still finds battery reporting for this charger.' : 'No unused battery reporting found.',
          conflict ? 'warn' : 'ok',
        );
      },
      failureMessage: 'Could not check Homey Flows. Try again.',
    };
  }
  if (target.kind === 'power-usage-flow-check') {
    return {
      run: async () => {
        await refreshFlowConflictFactsExplicit();
        const ignored = readIgnoredPowerUsageFlows().state === 'present';
        await showToast(
          ignored ? 'PELS still finds power reporting it ignores.' : 'No unused power reporting found.',
          ignored ? 'warn' : 'ok',
        );
      },
      failureMessage: 'Could not check Homey Flows. Try again.',
    };
  }
  return null;
};

export const openRecommendationTarget = (target: RecommendationTarget, navigation: RecommendationNavigation): void => {
  if (target.kind === 'setup-goals') {
    navigation.openPanel('devices', 'goals');
    return;
  }
  if (target.kind === 'panel') {
    navigation.openPanel(target.panelId);
    return;
  }
  navigation.openPanel('devices');
  if (target.kind === 'device') navigation.openDevice(target.deviceId, target.focus ?? 'top');
  if (target.kind === 'device-start-policy') navigation.openDevice(target.deviceId, 'start-policy');
  if (target.kind === 'device-shed-limit') navigation.openDevice(target.deviceId, 'shed-limit');
  if (target.kind === 'device-control-model') navigation.openDevice(target.deviceId, 'control-model');
};
