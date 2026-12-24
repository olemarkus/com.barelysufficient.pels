import type Homey from 'homey';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { requirePelsHost } from '../../lib/app/pelsHost';
import { getHomeyEnergyMetersFromApp } from '../../setup/appDebugHelpers';
import { readAssignedAreaMeters, savePowerSourceSelection } from '../../setup/homeMeterOwnership';
import { readMainMeterSelection } from '../../setup/mainMeterSettings';
import { readPowerSourceChoice } from '../../setup/powerSourceChoice';
import type { PowerSourceSettingsPort } from '../../setup/powerSourceEvidence';
import { createHubMarketRead } from '../../setup/appInit/hubMarketRead';
import { asUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { HomeyEnergyMeterEntry } from '../../packages/contracts/src/settingsUi/power';

export const PENDING_METER = 'insights_pending_meter';
export const METER_FAILED = 'insights_meter_failed';

type MeterChoice = { meterId: string; current: string | null; generation: number };
type Hub = Homey.Driver['homey'];

function meterState(homey: Hub) {
  const mode = readHomeOperatingMode(homey.settings);
  const source = readPowerSourceChoice(homey.settings);
  const meter = readMainMeterSelection(homey.settings);
  if (!mode || source.state === 'suspect' || meter.state === 'unavailable') {
    throw new Error('PELS could not check the current meter. Try again.');
  }
  if (mode.mode === 'price_only') return { available: false,
    help: 'PELS runs price-only. Use PELS settings to switch to metered control.' } as const;
  if (source.state === 'chosen' && source.value === 'flow') return { available: false,
    help: 'A Flow supplies power readings. Change the power source in PELS settings.' } as const;
  return { available: true, generation: mode.generation,
    current: meter.state === 'resolved' ? meter.meterDeviceId : null } as const;
}

/**
 * Whether pairing should offer the meter step: only while the home has no power
 * source of its own yet. An unreadable setting offers it, and the step says why.
 * Such a home may never have a meter, so it is not waiting for a reading either.
 */
export function needsMeterStep(homey: { readonly settings: PowerSourceSettingsPort }): boolean {
  if (readHomeOperatingMode(homey.settings)?.mode === 'price_only') return false;
  const source = readPowerSourceChoice(homey.settings);
  if (source.state !== 'chosen') return true;
  return source.value === 'homey_energy' && readMainMeterSelection(homey.settings).state !== 'resolved';
}

async function candidates(homey: Hub): Promise<HomeyEnergyMeterEntry[]> {
  const meters = await getHomeyEnergyMetersFromApp(requirePelsHost(homey));
  const assigned = readAssignedAreaMeters(homey.settings);
  if (!assigned) throw new Error('PELS could not check meter areas. Try again.');
  return meters.filter(({ id }) => !assigned.has(id));
}

/** The list is a session snapshot. Never accept a meter the user could not see. */
export class MeterPicker {
  private offered = new Map<string, MeterChoice>();

  async read(homey: Hub) {
    this.offered.clear();
    const state = meterState(homey);
    if (!state.available) return { meters: [], current: null, help: state.help, fluvius: false };
    const [meters, market] = await Promise.all([candidates(homey), createHubMarketRead()()]);
    const { current, generation } = state;
    for (const { id } of meters) this.offered.set(id, { meterId: id, current, generation });
    return {
      meters, current, fluvius: market.state === 'resolved' && market.country === 'BE',
      help: meters.length > 0
        ? `Select the meter that measures the whole home.${current ? ' This changes the power source for Main.' : ''}`
        : 'No whole-home meter found. You can use price-only control in PELS settings.',
    };
  }

  choice(id: unknown): MeterChoice {
    const choice = typeof id === 'string' && this.offered.get(id);
    if (!choice) throw new Error('Select a listed meter.');
    return choice;
  }
}

/** Pairing leaves this to the added device, never while the user can still cancel.
 * Recheck ownership after the last await so automatic adoption cannot race a stale choice. */
export async function saveMeter(homey: Hub, input: unknown): Promise<void> {
  const choice = asUnknownRecord(input);
  const meterId = choice?.meterId;
  if (typeof meterId !== 'string' || !(await candidates(homey)).some(({ id }) => id === meterId)) {
    throw new Error('This meter is no longer available. Choose another meter.');
  }
  const state = meterState(homey);
  if (!state.available || state.generation !== choice?.generation
    || (state.current !== choice.current && state.current !== meterId)) {
    throw new Error('The power source changed. Check the current settings before choosing a meter.');
  }
  const saved = savePowerSourceSelection(homey, {
    op: 'set_power_source', source: 'homey_energy', meterDeviceId: meterId,
  });
  if (!saved.ok) throw new Error('Could not save this meter. Check meter areas in PELS settings.');
}
