'use strict';

const { createHash } = require('node:crypto');
const { AthomCloudAPI } = require('homey-api');
const Settings = require('../services/Settings');

module.exports = class AthomApiStorage extends AthomCloudAPI.StorageAdapter {
  #patKey;
  #session;

  constructor(pat) {
    super();
    if (pat) this.#patKey = 'pat:' + AthomApiStorage.#hash(pat);
  }

  static #hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }

  static #oauthStore(value) {
    if (!value?.token?.access_token) return {};

    const tokenHash = AthomApiStorage.#hash(value.token.access_token);
    if (value.cacheSession?.tokenHash === tokenHash) return value;

    // Legacy logins have no marker. A mismatched marker means external
    // replacement, so even sessions for a shared Homey must be discarded.
    const login = value.cacheSession ? { token: value.token } : value;
    return { ...login, cacheSession: { key: tokenHash, tokenHash } };
  }

  #checkSession(current, { allowRotation = false } = {}) {
    if (!this.#session) return;
    if (
      current?.key !== this.#session.key ||
      (!allowRotation && current.tokenHash !== this.#session.tokenHash)
    ) {
      throw new Error('The active account changed during the request. Retry the command.');
    }
  }

  async getAuthKey({ allowRotation = false } = {}) {
    if (this.#patKey) return this.#patKey;

    // A previous command may have refreshed while this one waited for
    // the profile lock. Accept only a rotation within the original login.
    const { cacheSession } = AthomApiStorage.#oauthStore(await Settings.get('homeyApi'));
    this.#checkSession(cacheSession, { allowRotation });
    if (!cacheSession) throw new Error('Please log in with `homey login`.');
    this.#session = cacheSession;
    return 'oauth:' + cacheSession.key;
  }

  async get() {
    if (this.#patKey) {
      const saved = await Settings.get('homeyApiPat');
      return saved?.authKey === this.#patKey ? saved.sessions : {};
    }

    const value = AthomApiStorage.#oauthStore(await Settings.get('homeyApi'));
    this.#checkSession(value.cacheSession);
    this.#session = value.cacheSession;
    return value;
  }

  async set(value) {
    if (this.#patKey) {
      await Settings.set('homeyApiPat', { authKey: this.#patKey, sessions: value });
      return;
    }

    // The SDK merges refreshes into the old grant and replaces it on login.
    // Compare under the write lock even for invalid_grant resets.
    const saved = await Settings.update('homeyApi', (current) => {
      this.#checkSession(AthomApiStorage.#oauthStore(current).cacheSession);
      if (!value.cacheSession || !value.token?.access_token) {
        return AthomApiStorage.#oauthStore(value);
      }

      const tokenHash = AthomApiStorage.#hash(value.token.access_token);
      return { ...value, cacheSession: { key: value.cacheSession.key, tokenHash } };
    });
    this.#session = saved.cacheSession;
  }
};
