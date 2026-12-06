import { AsyncLocalStorage } from 'node:async_hooks';

// A command may wait for the Homey address, a prior write, or a multi-step claim.
// The transport checks the same authority again immediately before dispatch.
const fences = new AsyncLocalStorage<() => boolean>();

export class DeviceWriteSuperseded extends Error {
  constructor() { super('Device control changed before dispatch'); }
}

export function withDeviceWriteFence<T>(isFenced: () => boolean, apply: () => T): T {
  const outer = fences.getStore();
  return fences.run(outer ? () => outer() || isFenced() : isFenced, apply);
}

export function assertDeviceWriteCurrent(): void {
  if (fences.getStore()?.()) throw new DeviceWriteSuperseded();
}
