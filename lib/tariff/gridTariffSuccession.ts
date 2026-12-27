import { tariffTerms, type GridTariffVersion } from './gridTariffCalendar';

/** The tariff that takes over when the saved one ends. */
export type TariffSuccessor = { tariffName: string; fromMs: number };

export type SelectedTariffVersions = {
  /** Every dated version of the saved tariff, successors included, under the saved name. */
  versions: GridTariffVersion[];
  /** Published names behind those versions, the saved one first. */
  publishedNames: string[];
  successor?: TariffSuccessor;
};

const readable = ({ power, energy }: GridTariffVersion): boolean => (
  power.state === 'supported' && energy.state === 'supported'
);

/** `GN10KW` continues as `GN10KWV`, while `GN1` and `GN10` are different numbers. */
const extendsCode = (code: string, base: string): boolean => (
  code.length > base.length && code.startsWith(base) && !/\d\d/.test(code.slice(base.length - 1, base.length + 1))
);

const hasCode = (
  version: GridTariffVersion, ended: GridTariffVersion, matches: (code: string, base: string) => boolean,
): boolean => version.productCodes.some((code) => ended.productCodes.some((base) => matches(code, base)));

/** Only a tariff that starts as the saved one ends, and is new then, can replace
 * it. Several candidates qualify only when PELS reads the same from each. */
function findSuccessor(
  versions: readonly GridTariffVersion[], ended: GridTariffVersion,
): GridTariffVersion | undefined {
  const starting = versions.filter((version) => version.fromMs === ended.toMs
    && !versions.some((other) => other.tariffName === version.tariffName && other.fromMs < version.fromMs));
  const sameCode = starting.filter((version) => hasCode(version, ended, (code, base) => code === base));
  const candidates = sameCode.length ? sameCode : starting.filter((version) => hasCode(version, ended, extendsCode));
  const [first] = candidates;
  return first && candidates.every((version) => readable(version) && tariffTerms(version) === tariffTerms(first))
    ? first : undefined;
}

/** A refresh is due when the successor starts. One already running is retried like a failed read. */
export function delayUntilSuccessor(successor: TariffSuccessor | undefined, delayMs: number, retryMs: number): number {
  if (!successor) return delayMs;
  const startsInMs = successor.fromMs - Date.now();
  return Math.min(delayMs, startsInMs > 0 ? startsInMs : retryMs);
}

const versionsNamed = (catalogue: readonly GridTariffVersion[], name: string): GridTariffVersion[] => (
  catalogue.filter((version) => version.tariffName === name)
);

/** The saved name, then each name that replaced the one before it. */
function publishedNamesFrom(
  catalogue: readonly GridTariffVersion[], tariffName: string, earlier: readonly string[] = [],
): string[] {
  const names = [...earlier, tariffName];
  const [first, ...rest] = versionsNamed(catalogue, tariffName);
  if (!first) return names;
  const last = rest.reduce((latest, version) => version.toMs > latest.toMs ? version : latest, first);
  const next = findSuccessor(catalogue, last);
  return next && !names.includes(next.tariffName) ? publishedNamesFrom(catalogue, next.tariffName, names) : names;
}

/** The saved name identifies successive versions while it is published. When it
 * ends, a renamed successor continues it. An uncertain match resolves to none:
 * the lower target then applies and the owner is asked to choose. */
export function resolveSelectedTariff(
  catalogue: readonly GridTariffVersion[], tariffName: string,
): SelectedTariffVersions {
  const publishedNames = publishedNamesFrom(catalogue, tariffName);
  const versions = publishedNames.flatMap((name) => versionsNamed(catalogue, name))
    .map((version) => ({ ...version, tariffName }));
  const [, next] = publishedNames;
  if (next === undefined) return { versions, publishedNames };
  const fromMs = Math.min(...versionsNamed(catalogue, next).map((version) => version.fromMs));
  return { versions, publishedNames, successor: { tariffName: next, fromMs } };
}
