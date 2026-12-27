export function isApprovedBehaviourFile(file: string): boolean;
export function approvedBehaviourChanges(changes: readonly {
  file: string;
  base: string | null;
  head: string | null;
}[]): string[];
