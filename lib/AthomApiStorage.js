'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { AthomCloudAPI } = require('homey-api');
const Settings = require('../services/Settings');

module.exports = class AthomApiStorage extends AthomCloudAPI.StorageAdapter {
  #patKey;
  #patGeneration;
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

    // Older versions shared Homey sessions between credentials. Keep the
    // Cloud login, but obtain new Homey sessions with a verified owner.
    return { token: value.token, cacheSession: { key: tokenHash, tokenHash } };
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

  static async clearPatSessions() {
    await Settings.set('homeyApiPat', { generation: randomUUID() });
  }

  #checkPatGeneration(saved) {
    const generation = saved?.generation ?? null;
    if (this.#patGeneration !== undefined && this.#patGeneration !== generation) {
      throw new Error('The active account changed during the request. Retry the command.');
    }
    this.#patGeneration = generation;
  }

  async withRefreshLock(operation) {
    const release = await Settings.lock(Settings.getSettingsPath() + '.oauth');
    try {
      await this.getAuthKey({ allowRotation: true });
      const { token } = await this.get();
      return await operation(token);
    } finally {
      await release();
    }
  }

  async getAuthKey({ allowRotation = false } = {}) {
    if (this.#patKey) {
      this.#checkPatGeneration(await Settings.get('homeyApiPat'));
      return this.#patKey;
    }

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
      this.#checkPatGeneration(saved);
      return saved?.authKey === this.#patKey ? saved.sessions : {};
    }

    const value = AthomApiStorage.#oauthStore(await Settings.get('homeyApi'));
    this.#checkSession(value.cacheSession);
    this.#session = value.cacheSession;
    return value;
  }

  async set(value) {
    if (this.#patKey) {
      await Settings.update('homeyApiPat', (current) => {
        this.#checkPatGeneration(current);
        return { generation: this.#patGeneration, authKey: this.#patKey, sessions: value };
      });
      return;
    }

    // The SDK merges refreshes into the old grant and replaces it on login.
    // Compare under the write lock even for invalid_grant resets.
    const saved = await Settings.update(
      'homeyApi',
      (current) => {
        this.#checkSession(AthomApiStorage.#oauthStore(current).cacheSession);
        if (!value.cacheSession || !value.token?.access_token) {
          return AthomApiStorage.#oauthStore(value);
        }

        const tokenHash = AthomApiStorage.#hash(value.token.access_token);
        return { ...value, cacheSession: { key: value.cacheSession.key, tokenHash } };
      },
      { resetMalformed: !this.#session && !value.token },
    );
    this.#session = saved.cacheSession;
  }
};
