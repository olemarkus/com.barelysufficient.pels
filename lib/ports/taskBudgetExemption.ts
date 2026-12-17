/** The portion of a held device reading a live task may exempt. */
export type TaskBudgetExemption = Readonly<{
  startsAtMs: number;
  endsAtMs: number;
}>;

/** Read the current grants that can intersect the stretch beginning at the sample. */
export type ReadTaskBudgetExemptions = (sampledAtMs: number) => ReadonlyMap<string, TaskBudgetExemption>;
