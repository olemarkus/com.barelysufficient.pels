import { AsyncLocalStorage } from 'node:async_hooks';

// A single plan apply or battery dispatch carries its fences across awaits to the final transport check.
// Any enclosing or nested fence can revoke the write, including while the adapter is waiting.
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
