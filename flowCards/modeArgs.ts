import { compareTextForDisplay } from '../packages/shared-domain/src/textOrder';
export function getModeOptions(modes: Iterable<string>, query: string): Array<{ id: string; name: string }> {
  const q = (query || '').toLowerCase();
  return Array.from(modes)
    .filter((m) => !q || m.toLowerCase().includes(q))
    .sort(compareTextForDisplay)
    .map((m) => ({ id: m, name: m }));
}
