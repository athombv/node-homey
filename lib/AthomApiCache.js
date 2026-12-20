'use strict';

const { randomUUID } = require('node:crypto');
const { readFile, rename, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { APIError, AthomCloudAPI, HomeyAPI } = require('homey-api');

const Settings = require('../services/Settings');
const OAuthRefreshRateLimitError = require('./OAuthRefreshRateLimitError');

const PROFILE_TTL = 5 * 60_000;
const MAX_STALE_AGE = 60 * 60_000;
const RATE_LIMIT_COOLDOWN = 60_000;

class AthomApiCache {
  #file;
  #authKey;
  #generation;

  discovery = new HomeyAPI.DiscoveryCache({
    ttlMs: 60_000,
    storage: this,
  });

  async #getFile() {
    if (this.#file) return this.#file;

    // Every alias of the same settings file must share the cache and both locks.
    const settings = await Settings.resolveSettingsPath();
    this.#file =
      path.basename(settings) === 'settings.json'
        ? path.join(path.dirname(settings), 'api-cache.json')
        : settings + '.api-cache.json';
    return this.#file;
  }

  async withProfileLock(operation, { required = false } = {}) {
    // Let parallel commands share a cold lookup. Keep the write lock separate
    // so an invalid grant can clear the cache while the request is in flight.
    let release;
    try {
      const file = await this.#getFile();
      release = await Settings.lock(file + '.refresh', {
        onCompromised: AthomApiCache.#warn,
      });
    } catch (err) {
      if (err.code === 'ELOCKED') {
        throw new Error(
          'Another Homey command is still refreshing the profile. Try again shortly.',
          { cause: err },
        );
      }
      if (required) throw err;
      AthomApiCache.#warn(err);
    }

    try {
      return await operation();
    } finally {
      if (release) await release().catch(AthomApiCache.#warn);
    }
  }

  async getProfile(api, store, { cache }) {
    return await this.withProfileLock(async () => {
      const stored = await this.#load();
      // A command ahead of us may have rotated credentials or logged out.
      const authKey = await store.getAuthKey();
      this.#authKey = authKey;
      this.#generation = stored.generation;
      const entry = stored.authKey === authKey ? stored.profile : undefined;
      const age = Date.now() - entry?.updatedAt;
      let profile;

      if (age >= 0 && age < MAX_STALE_AGE && Array.isArray(entry.user?.roleIds)) {
        try {
          profile = new AthomCloudAPI.User({ api, properties: entry.user });
        } catch {
          // A malformed profile is a miss. Let the SDK rebuild it from Cloud.
        }
      }

      const retryAfter = stored.cooldowns?.[authKey] ?? entry?.retryAfter;
      if (retryAfter > Date.now()) {
        if (profile) return AthomApiCache.#rateLimitedProfile(profile);
        throw new APIError('Cloud profile rate limited. Try again in a minute.', 429);
      }

      if (cache && profile && age < PROFILE_TTL) return profile;

      store.assertCloudRequestAllowed();
      let user;
      try {
        user = await api.getAuthenticatedUser({ $cache: false });
      } catch (err) {
        if (err instanceof OAuthRefreshRateLimitError) throw err;
        if (err.statusCode === 429) {
          await this.#saveProfile(store, entry, err);
          // Both the Cloud request and the cooldown write can outlast the fallback.
          if (profile && Date.now() - entry.updatedAt < MAX_STALE_AGE) {
            return AthomApiCache.#rateLimitedProfile(profile);
          }
        } else if (err.statusCode === 401 || err.statusCode === 403) {
          await this.#saveProfile(store, null, err);
        }
        throw err;
      }

      await this.#saveProfile(store, {
        user: AthomApiCache.#serializeUser(user),
        updatedAt: Date.now(),
      });
      return user;
    });
  }

  static #rateLimitedProfile(profile) {
    console.warn('Cloud profile rate limited. Using cached account details.');
    return profile;
  }

  static #serializeUser(user) {
    // The full account can include phone tokens, geolocation and other users.
    // Keep only what the CLI displays and the SDK needs to connect.
    const homeys = user.getHomeys().map((homey) => {
      return {
        _id: homey.id,
        name: homey.name,
        platform: homey.platform,
        platformVersion: homey.platformVersion,
        softwareVersion: homey.softwareVersion,
        apiVersion: homey.apiVersion,
        model: homey.model,
        language: homey.language,
        region: homey.region,
        role: homey.role,
        state: homey.state,
        usersCount: homey.users?.length ?? 0,
        localUrl: homey.localUrl,
        localUrlSecure: homey.localUrlSecure,
        remoteUrl: homey.remoteUrl,
        remoteUrlForwarded: homey.remoteUrlForwarded,
        mdnsFqdn: homey.mdnsFqdn,
        portHttp: homey.portHttp,
      };
    });

    return {
      _id: user.id,
      firstname: user.firstname,
      lastname: user.lastname,
      email: user.email,
      roleIds: user.roleIds,
      homeys,
      devices: [],
    };
  }

  async #saveProfile(store, profile, profileError) {
    const retryAfter =
      profileError?.statusCode === 429 ? Date.now() + RATE_LIMIT_COOLDOWN : undefined;
    await this.#update(
      async (stored) => {
        if (stored.generation !== this.#generation) return;
        // Another command can invalidate a grant before its first profile is cached.
        if (!(await store.isCurrentLogin())) return;

        // Keep only one profile, but honor active limits across credential switches.
        const cooldowns = stored.cooldowns ?? {};
        if (stored.profile?.retryAfter) cooldowns[stored.authKey] = stored.profile.retryAfter;
        for (const [key, until] of Object.entries(cooldowns)) {
          if (until <= Date.now()) delete cooldowns[key];
        }
        if (retryAfter) cooldowns[this.#authKey] = retryAfter;

        // A failed lookup can add a cooldown but cannot evict another login's fallback.
        if (profile == null && stored.authKey !== this.#authKey) {
          return { ...stored, cooldowns };
        }

        return {
          generation: this.#generation,
          cooldowns,
          authKey: this.#authKey,
          profile,
          routes: stored.authKey === this.#authKey ? stored.routes : {},
        };
      },
      { profileError },
    );
  }

  async clearCredential(authKey) {
    if (!authKey) return;

    await this.#update(
      (stored) => {
        const cooldowns = stored.cooldowns ?? {};
        if (stored.authKey !== authKey && !cooldowns[authKey]) return;

        delete cooldowns[authKey];
        if (stored.authKey !== authKey) return { ...stored, cooldowns };

        // Only explicit login and logout invalidate writes for all credentials.
        return { generation: stored.generation, cooldowns };
      },
      { required: true },
    );
  }

  async clear() {
    // A delayed response must not recreate account data after logout.
    await this.#update(
      () => {
        return { generation: randomUUID() };
      },
      { required: true },
    );
  }

  // HomeyAPI.DiscoveryCache validates the exact URL, strategy, Homey ID and
  // ping expiry. Never carry unencrypted LAN or mDNS routes across processes.
  static #routeKey({ homeyId, strategyId, baseUrl }) {
    return JSON.stringify([homeyId, strategyId, baseUrl]);
  }

  async read(candidate) {
    if (!candidate.baseUrl.startsWith('https://')) return undefined;

    const stored = await this.#load();
    if (stored.authKey !== this.#authKey) return null;

    return stored.routes?.[AthomApiCache.#routeKey(candidate)] ?? null;
  }

  async write(entry, { update = false } = {}) {
    await this.#updateRoute(entry, (current) => {
      if (!update) {
        if (current?.checkedAt > entry.checkedAt) return;
        return entry;
      }

      if (current?.generation !== entry.generation) return;

      // A response can update just one observation. Keep the other field
      // and the expiry of the original ping intact.
      for (const [field, timestamp] of [
        ['homeyVersion', 'versionObservedAt'],
        ['homeyTier', 'tierObservedAt'],
      ]) {
        if (entry.result[timestamp] >= (current.result[timestamp] ?? 0)) {
          current.result[field] = entry.result[field];
          current.result[timestamp] = entry.result[timestamp];
        }
      }
      return current;
    });
  }

  async remove(entry) {
    await this.#updateRoute(entry, (current) => {
      if (current?.generation !== entry.generation) return;
      return null;
    });
  }

  async #updateRoute(entry, change) {
    if (!entry.result.baseUrl.startsWith('https://')) return;

    await this.#update((stored) => {
      if (stored.authKey !== this.#authKey || stored.generation !== this.#generation) return;

      const key = AthomApiCache.#routeKey(entry.result);
      const routes = stored.routes ?? {};
      const next = change(routes[key]);
      if (next === undefined) return;

      for (const [id, route] of Object.entries(routes)) {
        if (!(route?.expiresAt > Date.now())) delete routes[id];
      }

      if (next) routes[key] = next;
      else delete routes[key];

      return { ...stored, routes };
    });
  }

  async #load() {
    try {
      const file = await this.#getFile();
      const stored = JSON.parse(await readFile(file, 'utf8'));
      return stored ?? {};
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) AthomApiCache.#warn(err);
      return {};
    }
  }

  async #update(change, { required = false, profileError } = {}) {
    let release;
    try {
      const file = await this.#getFile();
      release = await Settings.lock(file, {
        // A cooldown or invalidation must outlast a stale lock, just like logout.
        timeoutMs: required || profileError ? undefined : 1500,
        onCompromised: AthomApiCache.#warn,
      });
      const stored = await this.#load();
      const next = await change(stored);
      if (!next) return;

      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    } catch (err) {
      if (profileError) {
        const message =
          profileError.statusCode === 429
            ? 'Cloud profile rate limited (HTTP 429). Could not save the cooldown. Wait a minute before retrying.'
            : `Cloud profile access denied (HTTP ${profileError.statusCode}). Could not invalidate the cached profile.`;
        const error = new APIError(message, profileError.statusCode);
        error.cause = new AggregateError(
          [profileError, err],
          'Cloud request and cache update failed',
        );
        throw error;
      }
      if (required) {
        throw new Error('Could not clear the Homey API cache. Retry the command.', { cause: err });
      }
      AthomApiCache.#warn(err);
    } finally {
      if (release) await release().catch(AthomApiCache.#warn);
    }
  }

  static #warn(err) {
    console.warn('Could not access Homey API cache.', err.code ?? err.name);
  }
}

module.exports = { AthomApiCache };
