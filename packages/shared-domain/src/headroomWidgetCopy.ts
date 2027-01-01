// The Available power widget's own copy. What it says while a limit presses is
// the Overview hero's answer (`powerSituation/situation.ts`), and its price chip
// is the shared pair (`priceLevelChips.ts`).

export const HEADROOM_WIDGET_COPY = {
  /** Shown when there is no status to render yet. */
  noDataSubtitle: 'No data yet',
  powerLimitsOffSubtitle: 'Power limits off',
  /**
   * Shown when the plan had no measurement: nothing derived from it is honest to
   * draw. Shares the Overview banner's "No new power readings" lead
   * (`powerReadingsBanner.ts`) without its time qualifier: the slot has room for
   * a noun phrase, not a sentence.
   */
  noReadingsSubtitle: 'No new power readings',
  /**
   * The bottom line while the reading is old. The figures above it are from
   * before, so what the widget would say about the house now is withheld.
   */
  notCurrentNote: 'No recent power reading',
  /**
   * Shown when the widget API call fails. The dominant cause is the Homey host
   * orphaning the widget instance ("Widget Not Found"), which only a fresh
   * dashboard open clears, so the copy names that remedy.
   */
  loadErrorSubtitle: 'Reopen the dashboard',
} as const;

/** The bottom line while no limit presses: what devices can still draw. */
export const headroomAvailableLabel = (availableKw: number): string => `${availableKw.toFixed(1)} kW available`;
