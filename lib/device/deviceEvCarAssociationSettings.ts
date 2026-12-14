import type { EvCarAssociations } from '../../packages/contracts/src/types';
import { normalizeEvCarAssociations } from '../../packages/shared-domain/src/settings/evCarAssociations';
import { isPlainObjectRecord } from '../utils/appTypeGuards';
import { isAbsentSetting } from '../utils/settingsKeyList';
import { EV_CAR_ASSOCIATIONS } from '../utils/settingsKeys';
import type { SetupSettingsPort } from './deviceSetupSettings';

type EvCarAssociationSettingRejection =
  | { chargerId: string; reason: 'malformed_selection' | 'malformed_standing_car' }
  | { chargerId: string; reason: 'standing_car_not_sole_selection'; assumedCarId: string };

/** What matching holds, and what the saved setting answered at capture. */
export type EvCarAssociationDiagnostics = {
  held: EvCarAssociations;
  saved:
    | { state: 'read'; associations: EvCarAssociations; rejected: readonly EvCarAssociationSettingRejection[] }
    | { state: 'absent' | 'unreadable' };
};

export function reloadEvCarAssociations(settings: SetupSettingsPort, held: EvCarAssociations): EvCarAssociations {
  const raw = settings.get(EV_CAR_ASSOCIATIONS);
  return isPlainObjectRecord(raw) ? normalizeEvCarAssociations(raw) : held;
}

function describeRejectedEvCarAssociations(
  raw: Record<string, unknown>, associations: EvCarAssociations,
): EvCarAssociationSettingRejection[] {
  return Object.entries(raw).flatMap(([chargerId, entry]): EvCarAssociationSettingRejection[] => {
    if (!isPlainObjectRecord(entry) || !Array.isArray(entry.carIds)) {
      return [{ chargerId, reason: 'malformed_selection' }];
    }
    const selection: EvCarAssociationSettingRejection[] = entry.carIds
      .some((carId: unknown) => typeof carId !== 'string' || carId.length === 0)
      ? [{ chargerId, reason: 'malformed_selection' }] : [];
    if (!Object.hasOwn(entry, 'assumedCarId')
      || (selection.length > 0 && !Object.hasOwn(associations, chargerId))) return selection;
    if (typeof entry.assumedCarId !== 'string' || entry.assumedCarId.length === 0) {
      return [...selection, { chargerId, reason: 'malformed_standing_car' }];
    }
    return associations[chargerId]?.assumedCarId === entry.assumedCarId ? selection : [
      ...selection, { chargerId, reason: 'standing_car_not_sole_selection', assumedCarId: entry.assumedCarId },
    ];
  });
}

export function readEvCarAssociationDiagnostics(
  settings: SetupSettingsPort, held: EvCarAssociations,
): EvCarAssociationDiagnostics {
  try {
    const raw = settings.get(EV_CAR_ASSOCIATIONS);
    if (isPlainObjectRecord(raw)) {
      const associations = normalizeEvCarAssociations(raw);
      const rejected = describeRejectedEvCarAssociations(raw, associations);
      return { held, saved: { state: 'read', associations, rejected } };
    }
    if (isAbsentSetting(settings, EV_CAR_ASSOCIATIONS, raw)) return { held, saved: { state: 'absent' } };
  } catch { /* The held configuration still explains what the matcher is using. */ }
  return { held, saved: { state: 'unreadable' } };
}
