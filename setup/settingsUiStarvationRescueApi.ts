import type {
  SettingsUiStarvationRescueCreateResponse,
  SettingsUiStarvationRescuePreviewResponse,
} from '../packages/contracts/src/starvationRescue';
import { confirmRescue, previewRescue } from '../lib/objectives/deferredObjectives/starvationRescueRequests';
import { readPelsHost } from '../lib/app/pelsHost';

type RescueApiContext = { homey: { app?: unknown; clock: { getTimezone(): string } }; body?: unknown };

export const previewSettingsUiStarvationRescue = (
  { homey, body }: RescueApiContext,
): SettingsUiStarvationRescuePreviewResponse => previewRescue({ host: readPelsHost(homey), clock: homey.clock }, body);

export const createSettingsUiStarvationRescue = (
  { homey, body }: RescueApiContext,
): SettingsUiStarvationRescueCreateResponse => confirmRescue(readPelsHost(homey), body);
