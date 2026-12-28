import type {
  DevicePowerSetupEntry, DevicePowerSetupRead, DevicePowerSetupSocket, DeviceWaitingForValue,
} from '../../../contracts/src/settingsUi/devices.ts';

import { findMeteringSocket, meteringSocketState } from '../../../shared-domain/src/meteringSocketSetup.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';

type MeteringSocketChoice = Pick<DevicePowerSetupSocket, 'id' | 'name' | 'measuredPowerW'> & {
  state: ReturnType<typeof meteringSocketState>;
};

export type DevicePowerSetupView = DevicePowerSetupEntry & {
  sources: MeteringSocketChoice[];
};

function meteringSocketChoice(
  entry: DevicePowerSetupEntry, socket: DevicePowerSetupSocket,
): MeteringSocketChoice {
  const state = meteringSocketState(entry, socket);
  const { id, name, measuredPowerW } = socket;
  return { id, name, state, ...(state === 'selectable' && measuredPowerW !== undefined ? { measuredPowerW } : {}) };
}

export function withMeteringSocketChoices(
  entry: DevicePowerSetupEntry, sockets: readonly DevicePowerSetupSocket[],
): DevicePowerSetupView {
  return {
    ...entry,
    sources: sockets.flatMap((socket) => socket.id === entry.id ? [] : [meteringSocketChoice(entry, socket)]),
  };
}

let setupRead: DevicePowerSetupRead = {
  devices: [], waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {},
};

const isTemperatureSensor = (sensor: unknown): boolean => (
  isUnknownRecord(sensor) && typeof sensor.id === 'string' && typeof sensor.name === 'string'
  && typeof sensor.available === 'boolean' && Number.isFinite(sensor.temperatureC)
  && (sensor.temperatureChangedAtMs === undefined || Number.isFinite(sensor.temperatureChangedAtMs))
);

const isMeteringSocket = (socket: unknown): boolean => (
  isUnknownRecord(socket) && typeof socket.id === 'string' && typeof socket.name === 'string'
  && (typeof socket.homeId === 'string' || socket.homeId === null)
  && (typeof socket.usedBy === 'string' || socket.usedBy === null)
  && (socket.state === 'selectable' || socket.state === 'managed' || socket.state === 'unavailable')
  && (socket.measuredPowerW === undefined || Number.isFinite(socket.measuredPowerW))
);

const isWaitingForValue = (device: unknown): boolean => (
  isUnknownRecord(device) && typeof device.id === 'string' && typeof device.name === 'string'
  && typeof device.homeId === 'string' && typeof device.deviceClass === 'string'
  && typeof device.available === 'boolean'
  && Array.isArray(device.missing) && device.missing.length > 0
);

export const hasDevicePowerSetup = (read: unknown): read is DevicePowerSetupRead => (
  isUnknownRecord(read) && Array.isArray(read.devices)
  && read.devices.every((entry: unknown) => (
    isUnknownRecord(entry) && typeof entry.acceptsMeteringSocket === 'boolean'
    && (typeof entry.homeId === 'string' || entry.homeId === null)
  ))
  && Array.isArray(read.waitingForValue) && read.waitingForValue.every(isWaitingForValue)
  && Array.isArray(read.meteringSockets) && read.meteringSockets.every(isMeteringSocket)
  && isUnknownRecord(read.temperatureSensorsByHome)
  && Object.values(read.temperatureSensorsByHome).every((sensors: unknown) => (
    Array.isArray(sensors) && sensors.every(isTemperatureSensor)
  ))
);

export const acceptDevicePowerSetup = (read: unknown): void => {
  if (hasDevicePowerSetup(read)) setupRead = read;
};

export const findSetupEntry = (id: string): DevicePowerSetupEntry | undefined => (
  setupRead.devices.find((entry) => entry.id === id)
);

export const readDeviceSetupEntries = (): readonly DevicePowerSetupEntry[] => setupRead.devices;

export const readWaitingForValueEntries = (): readonly DeviceWaitingForValue[] => setupRead.waitingForValue;

export function readMeteringSocketChoice(
  entry: DevicePowerSetupEntry, socketId: string,
): MeteringSocketChoice | undefined {
  const socket = findMeteringSocket(entry, setupRead.meteringSockets, socketId);
  return socket && meteringSocketChoice(entry, socket);
}

export function hasMeteringSocketChoice(entry: DevicePowerSetupEntry, includeManaged = false): boolean {
  return setupRead.meteringSockets.some((socket) => {
    if (socket.id === entry.id) return false;
    const state = meteringSocketState(entry, socket);
    return state === 'selectable' || (includeManaged && state === 'managed');
  });
}

export const readDevicePowerSetup = (): DevicePowerSetupRead => setupRead;

export function readSetupEntryWithSockets(id: string, includeSockets: boolean): DevicePowerSetupView | undefined {
  const entry = findSetupEntry(id);
  return entry && withMeteringSocketChoices(entry, includeSockets ? setupRead.meteringSockets : []);
}
