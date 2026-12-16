'use strict';

const { createHash } = require('node:crypto');
const { AthomCloudAPI } = require('homey-api');
const Settings = require('../services/Settings');

module.exports = class extends AthomCloudAPI.StorageAdapter {
  #patKey;

  constructor(pat) {
    super();
    if (pat) this.#patKey = 'pat:' + createHash('sha256').update(pat).digest('hex');
  }

  async getAuthKey() {
    if (this.#patKey) return this.#patKey;

    const { cacheSession } = await this.get();
    return 'oauth:' + cacheSession.key;
  }

  async get() {
    // The SDK keys Homey sessions by Homey ID. A PAT must not inherit the
    // session of another account with access to the same Homey.
    if (this.#patKey) {
      const saved = await Settings.get('homeyApiPat');
      return saved?.authKey === this.#patKey ? saved.sessions : {};
    }

    const value = await Settings.get('homeyApi');
    if (!value?.token?.access_token) return value ?? {};

    // The SDK merges token refreshes into this store, but replaces it on a new
    // grant. Seed existing logins with their original cache key on first read.
    const tokenHash = createHash('sha256').update(value.token.access_token).digest('hex');
    if (value.cacheSession?.tokenHash === tokenHash) return value;

    return { ...value, cacheSession: { key: tokenHash, tokenHash } };
  }

  async set(value) {
    if (this.#patKey) {
      await Settings.set('homeyApiPat', { authKey: this.#patKey, sessions: value });
      return;
    }

    if (value.cacheSession && value.token?.access_token) {
      // Only a continuation of this session carries its key. Bind it to the
      // new token so replacing credentials outside the SDK is still a miss.
      const tokenHash = createHash('sha256').update(value.token.access_token).digest('hex');
      value = { ...value, cacheSession: { key: value.cacheSession.key, tokenHash } };
    }

    await Settings.set('homeyApi', value);
  }
};
