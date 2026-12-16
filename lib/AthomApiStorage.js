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

    const { token } = await this.get();
    return 'oauth:' + createHash('sha256').update(token.access_token).digest('hex');
  }

  async get() {
    // The SDK keys Homey sessions by Homey ID. A PAT must not inherit the
    // session of another account with access to the same Homey.
    if (this.#patKey) {
      const saved = await Settings.get('homeyApiPat');
      return saved?.authKey === this.#patKey ? saved.sessions : {};
    }

    const value = await Settings.get('homeyApi');
    return value ?? {};
  }

  async set(value) {
    if (this.#patKey) {
      await Settings.set('homeyApiPat', { authKey: this.#patKey, sessions: value });
      return;
    }

    await Settings.set('homeyApi', value);
  }
};
