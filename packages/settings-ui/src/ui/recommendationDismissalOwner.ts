import type { SetupRecommendation } from './recommendationsModel.ts';

export type RecommendationDismissal = 'loading' | 'unavailable' | 'active' | 'dismissed';

/** What a dismissal is stored under: the card's id and the version dismissed. */
export type DismissibleRecommendation = Pick<SetupRecommendation, 'id' | 'version'>;

/**
 * The acknowledgement owner (`recommendations.ts`) registers here, so surfaces
 * that show a recommendation, or what it offers, elsewhere read and dismiss it
 * without importing the Recommendations page.
 */
export type RecommendationDismissalOwner = {
  read: (recommendation: DismissibleRecommendation) => RecommendationDismissal;
  /** Never rejects: a dismissal that cannot be saved is logged and said to the owner. */
  dismiss: (recommendation: DismissibleRecommendation) => Promise<void>;
};

let owner: RecommendationDismissalOwner | undefined;

export const registerRecommendationDismissals = (registered: RecommendationDismissalOwner): void => {
  owner = registered;
};

/** `undefined` until the owner has registered: nothing is known about dismissals yet. */
export const readRecommendationDismissals = (): RecommendationDismissalOwner | undefined => owner;
