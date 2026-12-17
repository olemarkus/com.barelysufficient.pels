export type AccessFailure = 'permission_denied' | 'unavailable';

/**
 * The owner's Homey API key cannot be used: none is saved, it has not been
 * confirmed, it changed while the command was being prepared, or it lacks
 * Flow permission. Deliberately excludes HTTP response bodies and credentials.
 */
export class HomeyActionAccessError extends Error {
  constructor(readonly reason: AccessFailure) {
    super(reason === 'permission_denied'
      ? 'The Homey API key needs Flow permission. Create or replace it in Homey Settings → API Keys.'
      : 'Homey access is unavailable. Check the key and try again.');
    this.name = 'HomeyActionAccessError';
  }
}
