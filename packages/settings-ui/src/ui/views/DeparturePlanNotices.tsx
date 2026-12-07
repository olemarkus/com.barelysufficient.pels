import type { SmartTaskPreviewView } from '../smartTaskDraft.ts';

export type DepartureNoticeFields = { departureWindow?: string; departureFallback?: string };

export const DeparturePlanNotices = ({ notices }: { notices: DepartureNoticeFields }) => (
  <>
    {notices.departureWindow && <p class="pels-notice-info">{notices.departureWindow}</p>}
    {notices.departureFallback && <p class="pels-notice-warning">{notices.departureFallback}</p>}
  </>
);

export const DepartureScheduleCaption = ({ window }: { window?: string }) => window ? (
  <p class="deadline-horizon-caption pels-card-supporting">
    {window} Dashed borders mark these scheduled periods.
  </p>
) : null;

export const DeparturePreviewNotice = ({ notice }: { notice: SmartTaskPreviewView['departureNotice'] }) => notice ? (
  <p class="pels-text-status-line" data-tone={notice.tone}>{notice.line}</p>
) : null;
