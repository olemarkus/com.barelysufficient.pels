import { describe, expect, it } from 'vitest';
import {
  captureDeviceDiagnosticConfiguration, captureDevicePriceSettings,
} from '../../lib/diagnostics/deviceDiagnosticConfiguration';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import { deviceDiagnosticConfigurationFixture } from '../helpers/deviceDiagnosticConfigurationFixture';

describe('device price and solar diagnostics', () => {
  const configuration = deviceDiagnosticConfigurationFixture();
  const readConfiguration = () => configuration;
  const config: PriceOptimizationConfig = {
    enabled: false,
    cheapDelta: 2,
    expensiveDelta: -3,
    priceConfigured: true,
    surplusWilling: true,
    surplusDelta: 1.5,
    gridWhenPanelsStop: true,
  };

  it('reports the saved entry in full', () => {
    expect(captureDeviceDiagnosticConfiguration(readConfiguration, 'heater', {
      state: 'resolved', settings: { heater: config },
    })).toEqual({
      state: 'available',
      configuration: { ...configuration, priceOptimization: { state: 'resolved', config } },
    });
  });

  it('reports absent when the resolved map has no entry for the device', () => {
    expect(captureDeviceDiagnosticConfiguration(readConfiguration, 'constructor', {
      state: 'resolved', settings: { heater: config },
    })).toEqual({
      state: 'available',
      configuration: { ...configuration, priceOptimization: { state: 'absent' } },
    });
  });

  it('reports unavailable when the store cannot resolve the map', () => {
    expect(captureDeviceDiagnosticConfiguration(readConfiguration, 'heater', { state: 'unavailable' })).toEqual({
      state: 'available',
      configuration: { ...configuration, priceOptimization: { state: 'unavailable' } },
    });
  });

  it('keeps the rest of the configuration when the store read throws', () => {
    const priceSettings = captureDevicePriceSettings(() => { throw new Error('read failed'); });
    expect(captureDeviceDiagnosticConfiguration(readConfiguration, 'heater', priceSettings)).toEqual({
      state: 'available',
      configuration: { ...configuration, priceOptimization: { state: 'unavailable' } },
    });
  });
});
