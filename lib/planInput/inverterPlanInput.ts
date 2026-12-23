import type { HomeMembershipPort } from '../home/membership';
import { MAIN_HOME_ID } from '../utils/settingsKeys';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { isInverterCurtailmentEnabled } from '../../packages/shared-domain/src/settings/inverterCurtailment';
import type { InverterCurtailmentDevices } from '../../packages/shared-domain/src/settings/inverterCurtailment';
import type {
  InverterControllableInput, InverterPlanInput, InverterExecutionRead, InverterOwnership, InverterZeroExportInput,
} from '../ports/inverterControl';
import { inverterBindingsMatch } from '../planContract/inverterDecision';

/** The owner reads joined by this projection; no SDK access or retained state. */
export type InverterPlanInputSource = {
  configurations(): readonly DeviceConfigurationRead[];
  observed(deviceId: string): ProjectedObservedDeviceState | undefined;
  selected(): InverterCurtailmentDevices;
  membership(): HomeMembershipPort;
  simulation(): boolean;
  execution: InverterExecutionRead;
  /** The inverter's app action can run now: its card is installed and the owner's key may run it. */
  zeroExportRunnable(deviceId: string): boolean;
};

const holdsZeroExport = (ownership: InverterOwnership): boolean => (
  ownership.kind === 'held' && ownership.claim.kind === 'zero_export'
);

type InverterRead = {
  configuration: DeviceConfigurationRead;
  state: ProjectedObservedDeviceState | undefined;
  ownership: InverterOwnership;
};

/** A free inverter needs its own setting read and its app action ready. */
function freeZeroExportState(source: InverterPlanInputSource, read: InverterRead): InverterZeroExportInput['state'] {
  const observation = read.state?.available === false ? undefined : read.state?.inverterObservation;
  return observation?.kind === 'zero_export' && observation.setting.kind === 'restorable'
    && source.zeroExportRunnable(read.configuration.id) ? 'free' : 'blocked';
}

/** The watt lane's facts, or null when the inverter cannot take another limit. */
function readWattControl(
  { configuration, state, ownership }: InverterRead,
): Pick<InverterControllableInput, 'surface' | 'observation' | 'ownership'> | null {
  const surface = configuration.inverterControl;
  const observation = state?.inverterObservation;
  if (surface?.kind !== 'watts' || surface.authority === 'release_only'
    || observation?.kind !== 'watts' || state?.available === false) return null;
  if (ownership.kind === 'free') return { surface, observation, ownership };
  const { claim, recovering } = ownership;
  return claim.kind === 'watts' && inverterBindingsMatch(claim.restoration.binding, surface)
    ? { surface, observation, ownership: { kind: 'held', claim, recovering } } : null;
}

export function readInverterPlanInputs(source: InverterPlanInputSource): InverterPlanInput[] {
  const selected = source.selected();
  const simulation = source.simulation();
  const membership = source.membership();
  const isEnabled = (deviceId: string) => isInverterCurtailmentEnabled(selected, deviceId) && !simulation
    && membership.filterDevicesForHome([{ id: deviceId }], MAIN_HOME_ID).length === 1;
  // An offline or not yet read inverter takes no hand-back, and most come back within minutes. Releasing it
  // would spend two setting writes per dropout or restart, so it stays held until the price or the owner ends it.
  const heldZeroExport = (deviceId: string): InverterPlanInput => (
    { kind: 'zero_export', deviceId, enabled: isEnabled(deviceId), state: 'held' }
  );
  const inputs = source.configurations().flatMap((configuration): InverterPlanInput[] => {
    const deviceId = configuration.id;
    if (!source.execution.ready(deviceId)) return [];
    const ownership = source.execution.ownership(deviceId);
    const read: InverterRead = { configuration, state: source.observed(deviceId), ownership };
    const surfaceKind = configuration.inverterControl?.kind;
    if (surfaceKind !== 'watts' && holdsZeroExport(ownership)) return [heldZeroExport(deviceId)];
    if (surfaceKind === 'zero_export' && ownership.kind === 'free') {
      return [{
        kind: 'zero_export', deviceId, enabled: isEnabled(deviceId), state: freeZeroExportState(source, read),
      }];
    }
    const control = readWattControl(read);
    if (control === null) return ownership.kind === 'held' ? [{ kind: 'hand_back', deviceId }] : [];
    return [{
      kind: 'controllable', deviceId, ...control, enabled: isEnabled(deviceId),
      notBeforeMs: source.execution.notBeforeMs(deviceId),
    }];
  });
  const heldIds = source.execution.heldDeviceIds();
  const representedIds = new Set(inputs.map((input) => input.deviceId));
  // An absent device does not erase its durable authority. Keep a release
  // candidate so a later meter-driven plan can hand back when it returns.
  return [...inputs, ...heldIds.filter((id) => !representedIds.has(id))
    .map((deviceId): InverterPlanInput => (holdsZeroExport(source.execution.ownership(deviceId))
      ? heldZeroExport(deviceId) : { kind: 'hand_back', deviceId }))];
}
