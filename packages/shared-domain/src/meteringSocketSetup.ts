import type {
  DevicePowerSetupEntry, DevicePowerSetupSocket,
} from '../../contracts/src/settingsUi/devices';

type MeteringSocketState = DevicePowerSetupSocket['state'] | 'assigned';

export function meteringSocketState(
  entry: DevicePowerSetupEntry, socket: DevicePowerSetupSocket,
): MeteringSocketState {
  // An existing assignment explains an unavailable choice even across home boundaries.
  if (socket.usedBy && socket.usedBy !== entry.id) return 'assigned';
  if (!entry.acceptsMeteringSocket || socket.homeId !== entry.homeId) return 'unavailable';
  return socket.state;
}

export function findMeteringSocket(
  entry: DevicePowerSetupEntry, sockets: readonly DevicePowerSetupSocket[], socketId: string,
): DevicePowerSetupSocket | undefined {
  return socketId === entry.id ? undefined : sockets.find(({ id }) => id === socketId);
}
