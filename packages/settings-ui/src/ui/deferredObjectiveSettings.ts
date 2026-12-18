import { fetchSmartTaskBootstrap } from './deferredObjectiveActivePlans.ts';
import { currentSmartTaskRoster } from './state.ts';

let pendingRead: ReturnType<typeof fetchSmartTaskBootstrap> | undefined;
export const hasLoadedDeferredObjectiveSettings = (): boolean => currentSmartTaskRoster() !== null;

export const readSmartTaskReport = () => {
  const read = fetchSmartTaskBootstrap().finally(() => {
    if (pendingRead === read) pendingRead = undefined;
  });
  pendingRead = read;
  return read;
};

export const loadDeferredObjectiveSettings = async (): Promise<void> => {
  await readSmartTaskReport();
  if (!hasLoadedDeferredObjectiveSettings()) throw new TypeError('Invalid Smart Task roster.');
};

export const waitForDeferredObjectiveSettings = async (): Promise<void> => {
  while (pendingRead) await pendingRead.catch(() => undefined);
};
