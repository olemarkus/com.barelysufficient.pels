import type { SetupRecommendation } from './recommendationsModel.ts';

export type RecommendationDismissal = 'loading' | 'unavailable' | 'active' | 'dismissed';

/**
 * The acknowledgement owner (`recommendations.ts`) registers here, so surfaces
 * that show a recommendation, or what it offers, elsewhere read and dismiss it
 * without importing the Recommendations page.
 */
export type RecommendationDismissalOwner = {
  read: (recommendation: SetupRecommendation) => RecommendationDismissal;
  dismiss: (recommendation: SetupRecommendation) => Promise<void>;
};

let owner: RecommendationDismissalOwner | undefined;

export const registerRecommendationDismissals = (registered: RecommendationDismissalOwner): void => {
  owner = registered;
};

/** `undefined` until the owner has registered: nothing is known about dismissals yet. */
export const readRecommendationDismissals = (): RecommendationDismissalOwner | undefined => owner;
