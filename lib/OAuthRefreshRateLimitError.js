'use strict';

module.exports = class OAuthRefreshRateLimitError extends Error {
  statusCode = 429;

  constructor({ cause, storageError } = {}) {
    if (storageError) {
      super(
        'OAuth token refresh rate limited (HTTP 429). Could not save the cooldown. Wait a minute before retrying.',
        {
          cause: new AggregateError(
            [cause, storageError],
            'OAuth refresh and cooldown write failed',
          ),
        },
      );
      return;
    }

    super('OAuth token refresh rate limited. Try again in a minute.', { cause });
  }
};
