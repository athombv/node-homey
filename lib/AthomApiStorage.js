'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { AthomCloudAPI } = require('homey-api');
const Settings = require('../services/Settings');
const OAuthRefreshRateLimitError = require('./OAuthRefreshRateLimitError');

const REFRESH_COOLDOWN = 60_000;

module.exports = class AthomApiStorage extends AthomCloudAPI.StorageAdapter {
  #patKey;
  #patGeneration;
  #session;
  #clearedAuthKey;

  constructor(pat) {
    super();
    if (pat) this.#patKey = 'pat:' + AthomApiStorage.#hash(pat);
  }

  static #hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }

  static #oauthStore(value) {
    const accessToken = value?.token?.access_token;
    if (typeof accessToken !== 'string' || !accessToken) return {};

    const tokenHash = AthomApiStorage.#hash(accessToken);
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

  async withHomeySessionLock(homeyId, operation) {
    // Login may rotate the Cloud grant and write settings while holding this lock.
    const authKey = await this.getAuthKey();
    const key = AthomApiStorage.#hash(JSON.stringify([authKey, homeyId]));
    const file = await Settings.resolveSettingsPath();
    const release = await Settings.lock(file + '.homey-' + key);
    try {
      // The previous login attempt may have hit a refresh limit while we waited.
      await this.get();
      this.assertCloudRequestAllowed();
      await operation();
    } finally {
      await release();
    }
  }

  assertCloudRequestAllowed() {
    if (this.#session?.refreshRetryAfter > Date.now()) {
      throw new OAuthRefreshRateLimitError();
    }
  }

  async getTokenForRequest() {
    // Publishing may spend minutes building after the first profile lookup.
    const { token } = await this.get();
    this.assertCloudRequestAllowed();
    return token;
  }

  async checkPatLogin() {
    // Explicit PATs bypass the SDK's OAuth token lookup.
    if (this.#patKey) await this.get();
  }

  async withRefreshLock(operation) {
    const file = await Settings.resolveSettingsPath();
    const release = await Settings.lock(file + '.oauth');
    try {
      const { token } = await this.get();
      // Check and persist the limit inside the lock so queued commands see it too.
      this.assertCloudRequestAllowed();
      try {
        return await operation(token);
      } catch (err) {
        if (err.statusCode !== 429) throw err;

        await this.#saveRefreshCooldown(token, err);
        throw new OAuthRefreshRateLimitError({ cause: err });
      }
    } finally {
      await release();
    }
  }

  async #saveRefreshCooldown(token, refreshError) {
    const refreshRetryAfter = Date.now() + REFRESH_COOLDOWN;
    try {
      await this.updateStore((current) => {
        if (current.token?.access_token !== token.access_token) return current;
        return {
          ...current,
          cacheSession: { ...current.cacheSession, refreshRetryAfter },
        };
      });
    } catch (storageError) {
      throw new OAuthRefreshRateLimitError({ cause: refreshError, storageError });
    }
  }

  async getAuthKey() {
    const { cacheSession } = await this.get();

    if (this.#patKey) {
      // Login and logout rotate this generation even if the cache cannot be cleared.
      return this.#patGeneration ? this.#patKey + ':' + this.#patGeneration : this.#patKey;
    }

    if (!cacheSession) throw new Error('Please log in with `homey login`.');
    return 'oauth:' + cacheSession.key;
  }

  async isCurrentLogin() {
    // Check the original login without adopting a new session or rotating the grant.
    if (this.#patKey) {
      const saved = await Settings.get('homeyApiPat');
      return this.#patGeneration === (saved?.generation ?? null);
    }

    const { cacheSession } = AthomApiStorage.#oauthStore(await Settings.get('homeyApi'));
    return cacheSession != null && cacheSession.key === this.#session?.key;
  }

  #patSessionsByKey(saved) {
    this.#checkPatGeneration(saved);
    // Keep sessions written by the previous single-PAT format on upgrade.
    if (saved?.authKey) return { [saved.authKey]: saved.sessions };
    return saved?.sessionsByKey ?? {};
  }

  async get() {
    if (this.#patKey) {
      const sessionsByKey = this.#patSessionsByKey(await Settings.get('homeyApiPat'));
      return sessionsByKey[this.#patKey] ?? {};
    }

    // Another command can rotate the grant between any two SDK reads.
    const value = AthomApiStorage.#oauthStore(await Settings.get('homeyApi'));
    this.#checkSession(value.cacheSession, { allowRotation: true });
    this.#session = value.cacheSession;
    return value;
  }

  get clearedAuthKey() {
    return this.#clearedAuthKey;
  }

  async set(value) {
    // The SDK notifies us of an invalid grant after it removes the login.
    const previous = this.#session;
    await this.#write(
      () => {
        return value;
      },
      { replace: true, clearLogin: !value.token },
    );
    this.#clearedAuthKey = previous && !value.token ? 'oauth:' + previous.key : undefined;
  }

  async updateStore(change) {
    await this.#write(change);
  }

  async #write(change, { replace = false, clearLogin = false } = {}) {
    if (this.#patKey) {
      await Settings.update('homeyApiPat', (current) => {
        const sessionsByKey = this.#patSessionsByKey(current);
        const previous = sessionsByKey[this.#patKey] ?? {};
        const sessions = change(previous);
        if (sessions === previous) return current;

        return {
          generation: this.#patGeneration,
          sessionsByKey: { ...sessionsByKey, [this.#patKey]: sessions },
        };
      });
      return;
    }

    const saved = await Settings.update(
      'homeyApi',
      (current) => {
        const latest = AthomApiStorage.#oauthStore(current);
        const value = change(latest);

        // A session patch keeps the latest grant. A replacement or refresh
        // must still match the exact grant that started the operation.
        const allowRotation = !replace && value.token === latest.token;
        this.#checkSession(latest.cacheSession, { allowRotation });

        if (!value.cacheSession || !value.token?.access_token) {
          return AthomApiStorage.#oauthStore(value);
        }

        const tokenHash = AthomApiStorage.#hash(value.token.access_token);
        if (tokenHash === value.cacheSession.tokenHash) return value;
        return { ...value, cacheSession: { key: value.cacheSession.key, tokenHash } };
      },
      {
        resetMalformed: clearLogin && !this.#session,
        // Clear the selection while the grant check and removal still hold the lock.
        unsetKeys: clearLogin ? ['activeHomey'] : [],
      },
    );
    this.#session = saved.cacheSession;
  }
};
