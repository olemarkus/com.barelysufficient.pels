import {
  SCHEDULE_CATCH_UP_MS, type ModePreparationChainRead, type ModePreparationOccurrence, type NotifyModePreparation,
} from '../ports/modePreparation';

const occurrenceId = ({ scheduleId, atMs, mode }: ModePreparationOccurrence): string => (
  JSON.stringify([scheduleId, atMs, mode])
);

/** Active setpoints answer the condition. Start history survives gaps in heating until handoff or expiry. */
export class ModePreparationFlow {
  private active = new Set<string>();
  private readonly started = new Map<string, number>();

  constructor(
    private readonly readChain: () => ModePreparationChainRead,
    private readonly nowMs: () => number,
    private readonly notify: NotifyModePreparation,
  ) {}

  observe = (occurrences: readonly ModePreparationOccurrence[]): void => {
    const now = this.nowMs();
    for (const [id, atMs] of this.started) {
      if (atMs + SCHEDULE_CATCH_UP_MS <= now) this.started.delete(id);
    }
    const chain = occurrences.length === 0 ? [] : this.readChain();
    if (chain === 'unavailable') return;
    const desired = new Set(occurrences.map(occurrenceId));
    const active = chain.filter((link) => link.prepare && desired.has(occurrenceId(link)));
    this.active = new Set(active.map(occurrenceId));
    for (const occurrence of active) {
      const id = occurrenceId(occurrence);
      if (occurrence.atMs <= now || this.started.has(id)) continue;
      this.started.set(id, occurrence.atMs);
      this.notify('started', occurrence);
    }
  };

  isPreparing(mode: string): boolean {
    if (this.active.size === 0) return false;
    const chain = this.readChain();
    return chain !== 'unavailable' && chain.some((link) => (
      link.prepare && this.active.has(occurrenceId(link)) && link.mode.toLowerCase() === mode.toLowerCase()
    ));
  }

  finish(occurrence: ModePreparationOccurrence | undefined): void {
    if (!occurrence) return;
    const id = occurrenceId(occurrence);
    this.active.delete(id);
    if (this.started.delete(id)) this.notify('finished', occurrence);
  }

  clear(): void {
    this.active.clear();
    this.started.clear();
  }
}
