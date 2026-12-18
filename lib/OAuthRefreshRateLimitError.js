'use strict';

module.exports = class OAuthRefreshRateLimitError extends Error {
  statusCode = 429;

  constructor(options) {
    super('OAuth token refresh rate limited. Try again in a minute.', options);
  }
};
