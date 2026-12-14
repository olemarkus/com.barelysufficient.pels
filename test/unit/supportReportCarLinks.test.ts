import { describe, expect, it } from 'vitest';
import { reportHomeCarLinks } from '../../lib/diagnostics/supportReportCarLinks';
import type { HomeyDeviceInventoryRead } from '../../lib/diagnostics/homeyDeviceSupportSection';
import type { CarLinkDiagnostics } from '../../lib/ports/carLinkDiagnostics';
import type { EvCarAssociations } from '../../packages/contracts/src/types';

const inventoryDevice = (name: string, role: 'charger' | 'car') => ({
  name, isCharger: role === 'charger', isCar: role === 'car', ownerUri: 'homey:app:com.test',
});

const inventory: HomeyDeviceInventoryRead = {
  state: 'available', supportSubject: null, installations: new Map(), roster: [], leftOut: 0,
  identities: new Map([
    ['driveway', inventoryDevice('Driveway charger', 'charger')],
    ['garage', inventoryDevice('Garage charger', 'charger')],
    ['remote', inventoryDevice('Remote charger', 'charger')],
    ['hatchback', inventoryDevice('Blue hatchback', 'car')],
    ['wagon', inventoryDevice('Green wagon', 'car')],
  ]),
};
const held: EvCarAssociations = {
  driveway: { carIds: ['hatchback', 'wagon'] },
  garage: { carIds: ['hatchback'], assumedCarId: 'hatchback' },
  remote: { carIds: ['hatchback'] },
};
const host = {
  getHomeMembership: () => ({
    isOwnershipReady: () => true,
    hasPendingOwnershipGeneration: () => false,
    getHomeIdForDevice: (id: string) => id === 'remote' ? 'remote-home' : 'main',
  }),
  getCarLinkChargerIdentities: () => [],
  getCarLinkDiagnostics: () => undefined,
};

describe('home car-link report', () => {
  it('lists every charger in the home with named selections, a standing car and the reverse selection', () => {
    const report = reportHomeCarLinks({
      ...host,
      readEvCarAssociationDiagnostics: () => ({ held, saved: { state: 'read', associations: held, rejected: [] } }),
    }, 'main', inventory, 1_000, () => undefined);

    expect(report.values.chargers).toEqual([
      {
        id: 'driveway', name: 'Driveway charger', listed: true, link: { state: 'not_tracked' },
        settings: {
          savedState: 'read',
          activeSelection: {
            selectedCars: [{ id: 'hatchback', name: 'Blue hatchback' }, { id: 'wagon', name: 'Green wagon' }],
            confirmAtEveryPlugIn: false,
          },
        },
      },
      {
        id: 'garage', name: 'Garage charger', listed: true, link: { state: 'not_tracked' },
        settings: {
          savedState: 'read',
          activeSelection: {
            selectedCars: [{ id: 'hatchback', name: 'Blue hatchback' }],
            assumedCarId: 'hatchback', confirmAtEveryPlugIn: true,
          },
        },
      },
    ]);
    expect(report.values.cars).toEqual([
      {
        id: 'hatchback', name: 'Blue hatchback',
        selectedOn: [{ id: 'driveway', name: 'Driveway charger' }, { id: 'garage', name: 'Garage charger' }],
      },
      { id: 'wagon', name: 'Green wagon', selectedOn: [{ id: 'driveway', name: 'Driveway charger' }] },
    ]);
  });

  it('reports an unreadable saved setting alongside the active selection', () => {
    const report = reportHomeCarLinks({
      ...host,
      readEvCarAssociationDiagnostics: () => ({ held, saved: { state: 'unreadable' } }),
    }, 'main', inventory, 1_000, () => undefined);

    expect(report.values.savedSettings).toBe('unreadable');
    expect(report.values.chargers).toContainEqual(expect.objectContaining({
      id: 'garage',
      settings: {
        savedState: 'unreadable',
        activeSelection: {
          selectedCars: [{ id: 'hatchback', name: 'Blue hatchback' }],
          assumedCarId: 'hatchback', confirmAtEveryPlugIn: true,
        },
      },
    }));
  });

  it('carries the link age and an open confirmation offer at capture', () => {
    const report = reportHomeCarLinks({
      ...host,
      readEvCarAssociationDiagnostics: () => ({ held, saved: { state: 'absent' } }),
      getCarLinkDiagnostics: (id): CarLinkDiagnostics => ({
        role: 'charger', selection: 'selected', cars: [],
        ...(id === 'driveway' ? {
          linkState: { state: 'ambiguous', sinceMs: 200 },
          identificationState: 'timed_out', identificationSinceMs: 100,
        } : {
          linkState: { state: 'confirmed', sinceMs: 500, carId: 'hatchback', carName: 'Blue hatchback' },
          identificationState: 'not_waiting',
        }),
      }),
    }, 'main', inventory, 1_000, (id) => id === 'driveway' ? {
      text: 'Could not identify the connected car. Confirm it in the charger’s Car section.',
      tone: 'warning', offersCarConfirmation: true,
    } : undefined);

    expect(report.values.chargers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'driveway',
        link: expect.objectContaining({
          state: 'ambiguous', ageMs: 800, identificationState: 'timed_out',
          identificationSinceMs: 100,
        }),
        cardReason: {
          text: 'Could not identify the connected car. Confirm it in the charger’s Car section.',
          offersCarConfirmation: true,
        },
      }),
      expect.objectContaining({
        id: 'garage',
        link: expect.objectContaining({ state: 'confirmed', ageMs: 500, carId: 'hatchback' }),
      }),
    ]));
  });
});
