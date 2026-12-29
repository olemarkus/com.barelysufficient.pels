import type { OverviewSetupAction } from '../overviewSetup.ts';
import { render } from 'preact';
import type { SetupRecommendation } from '../recommendationsModel.ts';
import { AppBar } from './AppBar.tsx';
import { MdFilledTonalButton, MdTextButton } from './materialWebJSX.tsx';
import { SetupPathCard } from './SetupPathCard.tsx';
import type { SetupPathRead } from '../setupPathFacts.ts';
import { openContextualProblemReport } from '../problemReportAction.ts';

export type SetupRecommendationsViewProps = {
  active: readonly SetupRecommendation[];
  dismissed: readonly SetupRecommendation[];
  // The first-run setup state: loading, complete, or the open path to render.
  setupPath: SetupPathRead;
  readiness: 'loading' | 'checking' | 'partial' | 'resolved';
  dismissalStatus: 'loading' | 'unavailable' | 'available';
  retryAvailable: boolean;
  devicesUnavailable?: boolean;
  busyRecommendationId: string | null;
  onAction: (recommendation: SetupRecommendation) => void;
  onDismiss: (recommendation: SetupRecommendation) => void;
  onRestore: (recommendation: SetupRecommendation) => void;
  onRetry: () => void;
};

type RecommendationCardProps = {
  recommendation: SetupRecommendation;
  dismissed: boolean;
  dismissalStatus: SetupRecommendationsViewProps['dismissalStatus'];
  busyRecommendationId: string | null;
  onAction: (recommendation: SetupRecommendation) => void;
  onDismiss: (recommendation: SetupRecommendation) => void;
  onRestore: (recommendation: SetupRecommendation) => void;
};

// An optional feature is not "recommended": nothing is wrong with a home that
// never uses it, and the chip must not say otherwise.
const CATEGORY_CHIP: Record<SetupRecommendation['category'], { label: string; tone: string }> = {
  warning: { label: 'Warning', tone: 'plan-chip--warn' },
  recommendation: { label: 'Recommended', tone: 'plan-chip--info' },
  optional: { label: 'Optional', tone: 'plan-chip--info' },
};

// The actions that wait on Homey rather than open a page, and what their
// button says meanwhile; any other kind has none.
const busyActionLabel = (recommendation: SetupRecommendation): string | null => {
  const { kind } = recommendation.target;
  if (kind === 'flow-conflict-check' || kind === 'ev-soc-flow-conflict-check' || kind === 'power-usage-flow-check') {
    return 'Checking…';
  }
  return kind === 'quarter-hour' || kind === 'daily-report' ? 'Saving…' : null;
};

const RecommendationReportAction = ({ recommendation, dismissed }: Pick<
  RecommendationCardProps, 'recommendation' | 'dismissed'
>) => {
  const { target, category, title, body } = recommendation;
  if (dismissed || category === 'optional') return null;
  return (
    <MdTextButton type="button" onClick={() => openContextualProblemReport({
      deviceId: 'deviceId' in target ? target.deviceId : undefined,
      message: `${title}\n\n${body}`,
    })}>
      {category === 'warning' ? 'Report a problem' : 'Ask about this'}
    </MdTextButton>
  );
};

const RecommendationCard = (props: RecommendationCardProps) => {
  const { recommendation, dismissed, onAction, onDismiss, onRestore } = props;
  // One action runs at a time: every card that has one waits, and only the
  // card that started it says what it is doing.
  const busyLabel = busyActionLabel(recommendation);
  const busy = props.busyRecommendationId !== null && busyLabel !== null;
  const running = busy && props.busyRecommendationId === recommendation.id;
  return (
    <article class="pels-surface-card setup-recommendation-card" data-tone={dismissed ? 'muted' : undefined}>
      <div class="setup-recommendation-card__header">
        <h3 class="pels-text-card-title">{recommendation.title}</h3>
        <span class={`plan-chip ${dismissed ? 'plan-chip--muted' : CATEGORY_CHIP[recommendation.category].tone}`}>
          {dismissed ? 'Dismissed' : CATEGORY_CHIP[recommendation.category].label}
        </span>
      </div>
      <p class="pels-card-supporting">{recommendation.body}</p>
      <div class="setup-recommendation-card__actions">
        {!dismissed && (
          <MdFilledTonalButton
            type="button"
            disabled={busy || undefined}
            onClick={() => onAction(recommendation)}
          >
            {running ? busyLabel : recommendation.actionLabel}
          </MdFilledTonalButton>
        )}
        {props.dismissalStatus === 'available' && <MdTextButton
          type="button"
          disabled={busy || undefined}
          onClick={() => dismissed ? onRestore(recommendation) : onDismiss(recommendation)}
        >
          {dismissed ? 'Show again' : 'Dismiss'}
        </MdTextButton>}
        <RecommendationReportAction recommendation={recommendation} dismissed={dismissed} />
      </div>
      {!dismissed && recommendation.guideLink && (
        <div class="setup-recommendation-card__actions">
          <MdTextButton href={recommendation.guideLink.href} target="_blank">
            {recommendation.guideLink.label}
          </MdTextButton>
        </div>
      )}
    </article>
  );
};

const RecommendationsList = (props: SetupRecommendationsViewProps) => (
  <>
    {props.readiness === 'checking' && <p class="muted setup-recommendations-loading">Checking for more suggestions…</p>}
    {props.readiness === 'partial' && (
      <>
        <p class="muted setup-recommendations-loading">{props.devicesUnavailable ? 'The device list couldn’t be loaded.' : 'Some recommendation checks couldn’t be refreshed right now.'}</p>
        {props.retryAvailable && props.dismissalStatus === 'available' && (
          <MdTextButton type="button" onClick={props.onRetry}>Try again</MdTextButton>
        )}
      </>
    )}
    {/* While the setup path is open it IS the page's content; "no suggestions"
        beside an unfinished setup would read as "nothing to do". */}
    {props.active.length === 0 && props.readiness !== 'checking' && props.setupPath.state === 'complete' && (
      <section class="pels-surface-card setup-recommendations-empty">
        <strong>{props.readiness === 'partial' ? 'No suggestions from the checks that finished' : 'No setup suggestions right now'}</strong>
        <p class="pels-card-supporting">
          {props.readiness === 'partial'
            ? 'Try again later to check the remaining suggestions.'
            : 'PELS has no device setup changes to suggest.'}
        </p>
      </section>
    )}
    {props.active.length > 0 && (
      <section class="setup-recommendations-list" aria-label="Recommendations to review">
        {props.active.map((recommendation) => (
          <RecommendationCard
            key={recommendation.id}
            recommendation={recommendation}
            dismissed={false}
            dismissalStatus={props.dismissalStatus}
            busyRecommendationId={props.busyRecommendationId}
            onAction={props.onAction}
            onDismiss={props.onDismiss}
            onRestore={props.onRestore}
          />
        ))}
      </section>
    )}
    {props.dismissed.length > 0 && (
      <details class="settings-collapse setup-recommendations-dismissed">
        <summary>
          <h3 class="section-title">Dismissed</h3>
          <span class="section-hint">{props.dismissed.length}</span>
          <svg class="disclosure-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6-1.41-1.41z" fill="currentColor" />
          </svg>
        </summary>
        <div class="collapse-content setup-recommendations-list">
          {props.dismissed.map((recommendation) => (
            <RecommendationCard
              key={recommendation.id}
              recommendation={recommendation}
              dismissed
              dismissalStatus={props.dismissalStatus}
              busyRecommendationId={props.busyRecommendationId}
              onAction={props.onAction}
              onDismiss={props.onDismiss}
              onRestore={props.onRestore}
            />
          ))}
        </div>
      </details>
    )}
  </>
);

export const SetupRecommendationsView = (props: SetupRecommendationsViewProps) => (
  <>
    <AppBar
      back={{ label: 'Back to Settings', target: 'settings' }}
      title="Setup & recommendations"
    />
    {props.setupPath.state === 'open' && (
      <SetupPathCard path={props.setupPath.path} surface="setup" />
    )}
    <MdTextButton type="button" data-settings-target="setup-review" data-setup-journey="intent">
      Choose your setup goal
    </MdTextButton>
    {props.readiness === 'loading' && (
      <p class="muted setup-recommendations-loading">Checking your configuration…</p>
    )}
    {props.dismissalStatus !== 'available' && (
      <section class="pels-surface-card setup-recommendations-empty">
        <p class="pels-card-supporting">
          {props.dismissalStatus === 'loading'
            ? 'Checking which suggestions you dismissed…'
            : 'Dismissed recommendations couldn’t be read. Some suggestions below may already be dismissed.'}
        </p>
        {props.dismissalStatus === 'unavailable' && (
          <MdTextButton type="button" onClick={props.onRetry}>Try again</MdTextButton>
        )}
      </section>
    )}
    {props.readiness !== 'loading' && (
      <RecommendationsList {...props} />
    )}
  </>
);

// "N recommendations" means PELS would change something about this home's
// setup, a warning included. Optional features are not that: with only those
// active, the banner says there is more on offer and lets the owner decide
// whether to look.
const resolveBannerCopy = (active: readonly SetupRecommendation[]): { title: string; action: string } => {
  const recommendationCount = active.filter((recommendation) => recommendation.category !== 'optional').length;
  if (recommendationCount === 0) {
    return { title: 'PELS can do more for this home', action: 'See what' };
  }
  return {
    title: recommendationCount === 1 ? '1 recommendation' : `${recommendationCount} recommendations`,
    action: 'Review',
  };
};

type SetupRecommendationsBannerProps = {
  active: readonly SetupRecommendation[];
  action: OverviewSetupAction | null;
  onOpen: () => void;
};

export const SetupRecommendationsBanner = (props: SetupRecommendationsBannerProps) => {
  const { active, action } = props;
  if (!action && !active.length) return null;
  const copy = resolveBannerCopy(active);
  return <>
    {action && (
      <div class="banner setup-recommendations-banner">
        <strong class="banner__text">{action.title}</strong>
        <MdTextButton type="button" class="banner__action" onClick={action.open}>{action.label}</MdTextButton>
      </div>
    )}
    {active.some(card => !action || card.category !== 'optional') && (
      <div class="banner setup-recommendations-banner">
        <strong class="banner__text">{copy.title}</strong>
        <MdTextButton type="button" class="banner__action" onClick={props.onOpen}>{copy.action}</MdTextButton>
      </div>
    )}
  </>;
};

export const renderSetupRecommendationsView = (
  surface: HTMLElement,
  props: SetupRecommendationsViewProps,
): void => {
  render(<SetupRecommendationsView {...props} />, surface);
};

export const renderSetupRecommendationsBanner = (
  surface: HTMLElement,
  props: SetupRecommendationsBannerProps,
): void => {
  render(<SetupRecommendationsBanner {...props} />, surface);
};
