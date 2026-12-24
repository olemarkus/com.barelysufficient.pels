import { randomUUID } from 'node:crypto';
import type Homey from 'homey';
import { asUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  insightsHostOf, type InsightsConfiguration, type InsightsGroup, type InsightsSetup,
} from '../../lib/app/insightsConfiguration';
import { getLogger } from '../../lib/logging/logger';
import type PelsInsightsDevice from './device';
import { MeterPicker, needsMeterStep, PENDING_METER, saveMeter } from './meter';
import {
  groupIds, groupTitles, readingGroups, readSelection, recommendedGroups, removedReadings,
  SELECTION, selectedReadings, SUGGESTIONS,
} from './readings';
import { readSimulationMode } from './simulation';

const driverLogger = getLogger('driver/pels-insights');

const setupHelp: Record<Exclude<InsightsSetup, 'no_meter_reading'>, string> = {
  no_price_source: 'Choose a price source in PELS settings.',
  ready: '',
  unknown: 'PELS is still checking your setup.',
};

export class InsightsSession {
  private readonly picker = new MeterPicker();
  private configuration?: InsightsConfiguration;
  private offered: InsightsGroup[] = [];
  private preview?: string;
  private initial = '';

  constructor(private readonly driver: Homey.Driver, private readonly device?: PelsInsightsDevice) {}

  connect(session: Homey.Driver.PairSession) {
    session.setHandler('read', () => this.read());
    session.setHandler('meters', () => this.picker.read(this.driver.homey));
    if (this.device) {
      session.setHandler('readings', (data: unknown) => this.repair(data));
      session.setHandler('meter', async (data: unknown) => {
        await saveMeter(this.driver.homey, this.picker.choice(asUnknownRecord(data)?.meterId));
        await this.device?.meterSaved();
      });
    } else session.setHandler('pair', (data: unknown) => this.pair(data));
  }

  private title = (id: string) => {
    const title = asUnknownRecord(this.driver.homey.manifest.capabilities?.[id]?.title)?.en;
    return typeof title === 'string' ? title : id;
  };

  private async read() {
    const host = insightsHostOf(this.driver.homey.app);
    if (!host) throw new Error('PELS is starting. Try again.');
    const config = await host.readInsightsConfiguration();
    this.configuration = config;
    this.preview = undefined;
    const installed = this.device?.getCapabilities() ?? [];
    this.initial = JSON.stringify(installed);
    const groups = groupIds.flatMap((id) => {
      const group = config.groups[id];
      const readings = readingGroups[id];
      const existing = readings.some((capability) => installed.includes(capability));
      if (!existing && group.state === 'hidden') return [];
      return [{
        id, title: groupTitles[id], required: id === 'modeDevices',
        readings: readings.map(this.title),
        selected: this.device ? existing : group.state === 'selected',
        reason: group.state === 'selected' ? '' : group.reason,
      }];
    });
    this.offered = groups.map(({ id }) => id);
    const noMeterChosen = needsMeterStep(this.driver.homey);
    const meterStep = !this.device && noMeterChosen;
    return {
      repair: Boolean(this.device), meterStep, groups,
      setup: this.setupHelp(config.setup, noMeterChosen),
      simulation: !this.device && readSimulationMode(this.driver.homey) === true,
    };
  }

  private setupHelp(setup: InsightsSetup, noMeterChosen: boolean): string {
    if (setup !== 'no_meter_reading') return setupHelp[setup];
    // A meter is optional: a home that has not chosen one is not waiting for it.
    if (noMeterChosen) return '';
    return this.device
      ? 'Waiting for the first power reading. Check the meter under Change whole-home meter.'
      : 'Waiting for the first power reading. Check the power source in PELS settings.';
  }

  private pair(input: unknown) {
    const data = asUnknownRecord(input);
    if (!this.configuration || !data) throw new Error('Check the available readings first.');
    const groups = readSelection(data.groups, this.offered);
    const meter = data.meterId === null ? null : this.picker.choice(data.meterId);
    driverLogger.info({ event: 'pels_insights_pairing', setup: this.configuration.setup, groups });
    return {
      name: this.driver.homey.__('pels_insights.name'),
      data: { id: `pels-insights-${randomUUID()}` },
      capabilities: selectedReadings(groups),
      store: {
        [SELECTION]: groups,
        [SUGGESTIONS]: recommendedGroups(this.configuration),
        ...(meter ? { [PENDING_METER]: meter } : {}),
      },
    };
  }

  private async repair(input: unknown) {
    const data = asUnknownRecord(input);
    if (!this.device || !this.configuration || !data) throw new Error('Check the available readings first.');
    const groups = readSelection(data.groups, this.offered);
    const installed = this.device.getCapabilities();
    if (JSON.stringify(installed) !== this.initial) throw new Error('The readings changed. Check again.');
    const removed = removedReadings(installed, groups);
    const selection = JSON.stringify(groups);
    if (removed.length && (data.confirmRemoval !== true || this.preview !== selection)) {
      this.preview = selection;
      return { removed: removed.map(this.title) };
    }
    this.preview = undefined;
    await this.device.changeReadings(groups, installed, recommendedGroups(this.configuration));
    this.initial = JSON.stringify(this.device.getCapabilities());
    return { removed: [] };
  }
}
