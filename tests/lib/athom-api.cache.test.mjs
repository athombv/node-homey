import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeEach, test } from 'node:test';
import { APIError, AthomCloudAPI, HomeyAPIV3Local, Util } from 'homey-api';
import lockfile from 'proper-lockfile';

import AthomApi from '../../lib/AthomApi.js';
import AthomApiStorage from '../../lib/AthomApiStorage.js';
import { createHomeyApiClient } from '../../lib/api/ApiCommandRuntime.mjs';
import account from '../../services/AthomApi.js';
import Settings from '../../services/Settings.js';
import {
  assertSuccess,
  createIsolatedHomeyHome,
  removeHomeyHome,
  runHomey,
} from '../cli/helpers.mjs';

let file;
let lookup;
let now;
const user = {
  _id: 'account',
  devices: [{ _id: 'phone', token: 'device-secret' }],
  roleIds: [],
  homeys: [
    {
      _id: 'office',
      token: 'device-secret',
      platform: 'cloud',
      apiVersion: 3,
      remoteUrl: 'https://office.invalid',
    },
  ],
};

beforeEach((t) => {
  const originalEnv = process.env;
  process.env = { ...originalEnv };
  delete process.env.HOMEY_DEVELOPER_TOKEN;
  delete process.env.HOMEY_PAT;
  const tokenHash = createHash('sha256').update('oauth-secret').digest('hex');
  const home = createIsolatedHomeyHome({
    activeHomey: { id: 'office' },
    homeyApi: {
      token: { access_token: 'oauth-secret' },
      cacheSession: { key: tokenHash, tokenHash },
      'homey-office': { token: 'homey-secret', session: {} },
    },
  });
  file = path.join(home, 'api-cache.json');
  t.mock.method(os, 'networkInterfaces', () => {
    return {};
  });
  t.mock.method(Settings, 'getSettingsDirectory', () => {
    return home;
  });
  now = Date.now();
  t.mock.method(Date, 'now', () => {
    return now;
  });
  lookup = t.mock.method(AthomCloudAPI.prototype, 'call', async ({ path }) => {
    assert.equal(path, '/user/me');
    return structuredClone(user);
  });

  t.after(() => {
    process.env = originalEnv;
    removeHomeyHome(home);
  });
});

async function readCache() {
  const json = await readFile(file, 'utf8');
  assert.doesNotMatch(json, /oauth-secret|homey-secret|pat-secret|device-secret/);
  return JSON.parse(json);
}

test('simultaneous cold lookups share a request and expire five minutes after the fetch', async () => {
  const profiles = await Promise.all([new AthomApi().getProfile(), new AthomApi().getProfile()]);
  for (const profile of profiles) {
    assert.equal(profile.getFirstHomey().id, 'office');
    assert.equal(typeof profile.getFirstHomey().authenticate, 'function');
  }
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await readCache();

  now += 299_999;
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 1);
  now++;
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 2);
});

test('429 reuses a recent profile and suppresses refreshes for one minute', async () => {
  await new AthomApi().getProfile();
  now += 300_000;
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });

  assert.equal((await new AthomApi().getProfile()).id, 'account');
  now += 59_999;
  assert.equal((await new AthomApi().getProfile({ cache: false })).id, 'account');
  assert.equal(lookup.mock.callCount(), 2);
  now++;
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 3);
});

for (const body of ['', 'null', '{']) {
  test(`a profile 429 with JSON body ${JSON.stringify(body)} keeps the fallback and cooldown`, async (t) => {
    await new AthomApi().getProfile();
    lookup.mock.restore();
    const request = t.mock.method(Util, 'fetch', async () => {
      return new Response(body, { status: 429, headers: { 'Content-Type': 'application/json' } });
    });

    for (let i = 0; i < 2; i++) {
      const profile = await new AthomApi().getProfile({ cache: false });
      assert.equal(profile.id, 'account');
    }
    assert.equal(request.mock.callCount(), 1);
  });
}

for (const statusCode of [429, 403]) {
  test(`a busy cache waits to persist a profile ${statusCode}`, async () => {
    if (statusCode === 403) await new AthomApi().getProfile();
    lookup.mock.mockImplementation(async () => {
      throw new APIError('Profile failed', statusCode);
    });
    const release = await Settings.lock(file);
    const unlock = delay(1700).then(async () => {
      await release();
    });
    await Promise.all([
      assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode }),
      unlock,
    ]);

    await assert.rejects(new AthomApi().getProfile(), { statusCode });
    assert.equal(lookup.mock.callCount(), statusCode === 429 ? 1 : 3);
  });
}

for (const statusCode of [429, 401, 403]) {
  test(`failed cache writes report the original profile status ${statusCode}`, async (t) => {
    await new AthomApi().getProfile();
    const lock = Settings.lock.bind(Settings);
    t.mock.method(Settings, 'lock', async (name, options) => {
      if (name === file) throw Object.assign(new Error('locked'), { code: 'ELOCKED' });
      return await lock(name, options);
    });
    lookup.mock.mockImplementation(async () => {
      throw new APIError('Profile failed', statusCode);
    });
    await assert.rejects(new AthomApi().getProfile({ cache: false }), {
      statusCode,
      message: statusCode === 429 ? /Could not save the cooldown/ : /Could not invalidate/,
    });
  });
}

test('a cold 429 also backs off and never returns another credential’s profile', async () => {
  await new AthomApi().getProfile();
  process.env.HOMEY_PAT = 'pat-secret';
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });

  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  assert.equal(lookup.mock.callCount(), 2);
  await readCache();
});

for (const status of [401, 403, 429]) {
  test(`a PAT lookup returning ${status} preserves the OAuth fallback and route during cooldown`, async (t) => {
    const ping = t.mock.method(Util, 'fetch', async (url) => {
      assert.equal(new URL(url).pathname, '/api/manager/system/ping');
      return Response.json(true, { headers: { 'X-Homey-ID': 'office' } });
    });
    await new AthomApi().getActiveHomey();
    lookup.mock.mockImplementationOnce(async () => {
      throw new APIError('Too many requests', 429);
    });
    await new AthomApi().getProfile({ cache: false });

    process.env.HOMEY_PAT = 'pat-secret';
    lookup.mock.mockImplementationOnce(async () => {
      throw new APIError('PAT lookup failed', status);
    });
    await assert.rejects(new AthomApi().getProfile(), { statusCode: status });
    if (status === 429) {
      await assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode: 429 });
    }

    delete process.env.HOMEY_PAT;
    const profile = await new AthomApi().getProfile({ cache: false });
    assert.equal(profile.id, 'account');
    await new AthomApi().getActiveHomey();
    assert.equal(lookup.mock.callCount(), 3);
    assert.equal(ping.mock.callCount(), 1);
  });
}

test('a slow 429 cannot return a profile that expired during the request', async () => {
  await new AthomApi().getProfile();
  now += 3_599_000;
  lookup.mock.mockImplementationOnce(async () => {
    now += 5000;
    throw new APIError('Too many requests', 429);
  });

  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  assert.equal(lookup.mock.callCount(), 2);
});

test('never uses an hour-old profile or masks a non-rate-limit error', async () => {
  const api = new AthomApi();
  await api.getProfile();
  now += 3_600_000;
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await assert.rejects(api.getProfile(), { statusCode: 429 });
  now += 60_000;
  await api.getProfile();
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Unauthorized', 401);
  });
  await assert.rejects(api.getProfile({ cache: false }), { statusCode: 401 });
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 5);
});

test('isolates OAuth and PAT profiles and Homey sessions even for a shared Homey', async () => {
  await new AthomApi().getProfile();
  process.env.HOMEY_PAT = 'pat-secret';
  await new AthomApi().getProfile();
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 2);
  await readCache();

  const storage = new AthomApiStorage('pat-secret');
  assert.deepEqual(await storage.get(), {});
  const session = { 'homey-office': { token: 'pat-session' } };
  await storage.set(session);
  assert.deepEqual(await new AthomApiStorage('pat-secret').get(), session);
  assert.deepEqual(await new AthomApiStorage('other').get(), {});
  assert.equal((await new AthomApiStorage().get())['homey-office'].token, 'homey-secret');

  process.env.HOMEY_PAT = 'other';
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 3);
});

test('the selected developer token shares its cooldown across both environment names', async () => {
  process.env.HOMEY_PAT = 'legacy';
  process.env.HOMEY_DEVELOPER_TOKEN = 'preferred';
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });

  delete process.env.HOMEY_DEVELOPER_TOKEN;
  await new AthomApi().getProfile();
  process.env.HOMEY_PAT = 'preferred';
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  assert.equal(lookup.mock.callCount(), 2);
});

test('only SDK refreshes preserve the OAuth cache key across credential changes', async () => {
  const storage = new AthomApiStorage();
  const original = await storage.getAuthKey();
  const session = await storage.get();

  await storage.set({ ...session, token: { access_token: 'rotated' } });
  assert.equal(await new AthomApiStorage().getAuthKey(), original);

  await storage.set({ token: { access_token: 'new-login' } });
  const newLogin = await storage.getAuthKey();
  assert.notEqual(newLogin, original);

  const previous = await storage.get();
  previous['homey-office'] = { token: 'previous-account', session: {} };
  await Settings.set('homeyApi', { ...previous, token: { access_token: 'unrelated' } });
  const replacement = new AthomApiStorage();
  assert.notEqual(await replacement.getAuthKey(), newLogin);
  assert.equal((await replacement.get())['homey-office'], undefined);
});

test('a profile lookup during login shares the new grant’s cooldown', async (t) => {
  const login = new AthomApi();
  t.mock.method(Util, 'fetch', async (url) => {
    assert.equal(new URL(url).pathname, '/oauth2/token');
    return Response.json({ access_token: 'new-login', refresh_token: 'initial' });
  });
  lookup.mock.mockImplementation(async () => {
    throw new APIError('Too many requests', 429);
  });

  // Start another command after the grant is visible but before the cache reset.
  const clear = AthomApiStorage.clearPatSessions;
  const attempted = Promise.withResolvers();
  let concurrent;
  t.mock.method(AthomApiStorage, 'clearPatSessions', async () => {
    await clear();
    const lock = lockfile.lock;
    t.mock.method(lockfile, 'lock', async (name, options) => {
      try {
        return await lock(name, options);
      } finally {
        if (name === file + '.refresh') attempted.resolve();
      }
    });
    concurrent = assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
    await attempted.promise;
  });

  await login._loginWithCode('fixture');
  await concurrent;
  await assert.rejects(login.getProfile(), { statusCode: 429 });
  assert.equal(lookup.mock.callCount(), 1);
});

test('logout prevents a pending lookup from restoring the profile', async () => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  lookup.mock.mockImplementationOnce(() => {
    started.resolve();
    return response.promise;
  });

  const pending = new AthomApi().getProfile();
  await started.promise;
  await new AthomApi().logout();
  response.resolve(user);
  await pending;
  const stored = await readCache();
  assert.deepEqual(Object.keys(stored), ['generation']);
  await assert.rejects(new AthomApi().getProfile(), /Please log in/);
});

test('a corrupt or unwritable cache cannot cause a failed command or duplicate request', async (t) => {
  await writeFile(file, '{');
  await new AthomApi().getProfile();
  assert.equal((await readCache()).profile.user._id, 'account');

  t.mock.method(console, 'warn', () => {});
  const directory = path.join(path.dirname(file), 'readonly');
  await mkdir(path.join(directory, 'api-cache.json'), { recursive: true });
  t.mock.method(Settings, 'getSettingsDirectory', () => {
    return directory;
  });
  await Settings.set('homeyApi', { token: { access_token: 'oauth-secret' } });
  assert.equal((await new AthomApi().getProfile()).id, 'account');
  assert.equal(lookup.mock.callCount(), 2);
});

test('discovery expires from the original ping, evicts failed routes and never replays requests', async (t) => {
  let pings = 0;
  let writes = 0;
  t.mock.method(Util, 'fetch', async (url) => {
    if (url.includes('/system/ping')) {
      pings++;
      return Response.json(true, {
        headers: { 'X-Homey-ID': 'office', 'X-Homey-Version': '1.0.0' },
      });
    }
    writes++;
    throw new Error('Connection lost');
  });

  await new AthomApi().getActiveHomey();
  now += 59_999;
  await new AthomApi().getActiveHomey();
  assert.equal(pings, 1);
  now++;
  const api = await new AthomApi().getActiveHomey();
  assert.equal(pings, 2);
  await assert.rejects(api.call({ method: 'post', path: '/example' }), /Connection lost/);
  assert.equal(writes, 1);
  await new AthomApi().getActiveHomey();
  assert.equal(pings, 3);
  assert.equal(lookup.mock.callCount(), 1);
});

test('metadata and failures from an older ping cannot overwrite a newer generation', async (t) => {
  t.mock.method(Util, 'fetch', async (url) => {
    if (url.includes('/system/ping')) {
      return Response.json(true, {
        headers: { 'X-Homey-ID': 'office', 'X-Homey-Version': '1.0.0' },
      });
    }
    if (url.endsWith('/failure')) throw new Error('Connection lost');
    return new Response(null, { status: 204, headers: { 'X-Homey-Tier': 'premium' } });
  });

  const first = await new AthomApi().getActiveHomey();
  const [original] = Object.values((await readCache()).routes);
  now += 1_000;
  await first.call({ method: 'get', path: '/example' });
  const [updated] = Object.values((await readCache()).routes);
  assert.equal(updated.expiresAt, original.expiresAt);
  assert.equal(updated.result.homeyVersion, '1.0.0');
  assert.equal(updated.result.homeyTier, 'premium');

  const second = await new AthomApi().getActiveHomey();
  await second.discoverBaseUrl();
  await first.call({ method: 'get', path: '/example' });
  await assert.rejects(first.call({ method: 'get', path: '/failure' }), /Connection lost/);
  const [replacement] = Object.values((await readCache()).routes);
  assert.notEqual(replacement.generation, original.generation);
  assert.equal(replacement.result.homeyTier, null);
});

test('a changed Cloud URL requires a fresh ping and a failed ping is never saved', async (t) => {
  const calls = [];
  t.mock.method(Util, 'fetch', async (url) => {
    calls.push(new URL(url).hostname);
    if (calls.length === 2) throw new Error('offline');
    return Response.json(true, { headers: { 'X-Homey-ID': 'office' } });
  });

  await new AthomApi().getActiveHomey();
  lookup.mock.mockImplementationOnce(async () => {
    const changed = structuredClone(user);
    changed.homeys[0].remoteUrl = 'https://moved.invalid';
    return changed;
  });
  const api = new AthomApi();
  await api.getProfile({ cache: false });
  await assert.rejects(api.getActiveHomey(), /offline/);
  await new AthomApi().getActiveHomey();
  assert.deepEqual(calls, ['office.invalid', 'moved.invalid', 'moved.invalid']);
});

test('a Cloud ping without a Homey ID is rejected and never cached', async (t) => {
  const ping = t.mock.method(Util, 'fetch', async () => {
    return Response.json(true);
  });

  await assert.rejects(new AthomApi().getActiveHomey(), /offline/);
  assert.deepEqual((await readCache()).routes, {});

  ping.mock.mockImplementation(async () => {
    return Response.json(true, { headers: { 'X-Homey-ID': 'office' } });
  });
  await new AthomApi().getActiveHomey();
  await new AthomApi().getActiveHomey();
  assert.equal(ping.mock.callCount(), 2);
});

test('plain HTTP discovery does not persist successful pings between commands', async (t) => {
  lookup.mock.mockImplementationOnce(async () => {
    const local = structuredClone(user);
    Object.assign(local.homeys[0], {
      platform: 'local',
      softwareVersion: '13.0.0',
      localUrl: 'http://office.invalid',
    });
    return local;
  });
  const ping = t.mock.method(Util, 'fetch', async () => {
    return Response.json(true, { headers: { 'X-Homey-ID': 'office' } });
  });

  await new AthomApi().getActiveHomey();
  await new AthomApi().getActiveHomey();
  assert.equal(ping.mock.callCount(), 2);
  assert.deepEqual((await readCache()).routes, {});
});

test('slow concurrent cold lookups wait for the first profile', async () => {
  lookup.mock.mockImplementationOnce(async () => {
    await delay(1900);
    return structuredClone(user);
  });
  await Promise.all([new AthomApi().getProfile(), new AthomApi().getProfile()]);
  assert.equal(lookup.mock.callCount(), 1);
});

test('a different credential cannot erase a pending cooldown', async () => {
  process.env.HOMEY_PAT = 'pat-secret';
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  delete process.env.HOMEY_PAT;
  await new AthomApi().getProfile();
  process.env.HOMEY_PAT = 'pat-secret';
  await assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode: 429 });
  assert.equal(lookup.mock.callCount(), 2);
  now += 60_000;
  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 3);
});

test('a queued profile lookup cannot restore a logged-out session', async (t) => {
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const lock = lockfile.lock;
  t.mock.method(lockfile, 'lock', async (name, options) => {
    if (name.endsWith('.refresh')) {
      waiting.resolve();
      await resume.promise;
    }
    return await lock(name, options);
  });
  const pending = new AthomApi().getProfile();
  await waiting.promise;
  const logout = runHomey(['logout'], path.dirname(file));
  resume.resolve();
  assertSuccess(logout, 'logout');
  await assert.rejects(pending, /account changed|log in/i);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(Object.keys(await readCache()), ['generation']);
});

test('outdated refresh results cannot overwrite a newer rotation or logout', async () => {
  const first = new AthomApiStorage();
  const second = new AthomApiStorage();
  const session = await first.get();
  await second.get();
  await first.set({ ...session, token: { access_token: 'renewed' } });
  await assert.rejects(second.set({}), /account changed/i);
  await assert.rejects(
    second.set({ ...session, token: { access_token: 'late' } }),
    /account changed/i,
  );
  assert.equal((await first.get()).token.access_token, 'renewed');
  await new AthomApi().logout();
  await assert.rejects(
    first.set({ ...session, token: { access_token: 'late' } }),
    /account changed/i,
  );
  assert.deepEqual(await new AthomApiStorage().get(), {});
});

test('a queued command uses the rotated token saved by a separate CLI process', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const lock = lockfile.lock;
  t.mock.method(lockfile, 'lock', async (name, options) => {
    if (name.endsWith('.refresh')) {
      const result = runHomey(['whoami', '--json'], path.dirname(file), {
        env: { HOMEY_PAT: '', NODE_OPTIONS: '--require=./tests/fixtures/api-cache.js' },
      });
      assertSuccess(result, 'whoami');
      Date.now.mock.restore();
    }
    return await lock(name, options);
  });

  lookup.mock.restore();
  const request = t.mock.method(Util, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/delegation/token');
    assert.equal(options.headers.Authorization, 'Bearer renewed');
    return Response.json('delegated');
  });
  const api = new AthomApi();
  await api.getProfile();
  await api.createDelegationToken({ audience: 'homey', homeyId: 'office' });
  assert.equal(request.mock.callCount(), 1);
});

test('exhausting the refresh lock retries never triggers another lookup', async (t) => {
  t.mock.method(Settings, 'lock', async () => {
    throw Object.assign(new Error('busy'), { code: 'ELOCKED' });
  });
  await assert.rejects(new AthomApi().getProfile(), /still refreshing/);
  assert.equal(lookup.mock.callCount(), 0);
});

test('concurrent settings updates preserve other keys and private file permissions', async () => {
  await Promise.all([Settings.set('other', true), Settings.set('homeyApi', {})]);
  assert.equal(await Settings.get('other'), true);
  assert.deepEqual(await Settings.get('homeyApi'), {});
  assert.equal((await stat(Settings.getSettingsPath())).mode & 0o777, 0o600);
});

test('settings writes and logout follow the same symlink target and locks', async (t) => {
  const settings = Settings.getSettingsPath();
  const target = path.join(path.dirname(settings), 'shared', 'account.json');
  await mkdir(path.dirname(target));
  await rename(settings, target);
  const relative = path.relative(path.dirname(settings), target);
  await symlink(relative, settings);
  const resolved = await realpath(target);

  const lock = t.mock.method(Settings, 'lock');
  const store = new AthomApiStorage();
  await store.withRefreshLock(async () => {
    await Settings.set('unrelated', true);
  });
  await store.withHomeySessionLock('office', async () => {});
  const paths = lock.mock.calls.map((call) => {
    return call.arguments[0];
  });
  assert.equal(paths[0], resolved + '.oauth');
  assert.equal(paths[1], resolved);
  assert.ok(paths[2].startsWith(resolved + '.homey-'));
  assert.equal(await readlink(settings), relative);

  const result = runHomey(['logout'], path.dirname(settings));
  assertSuccess(result, 'logout');
  assert.equal(await readlink(settings), relative);
  const shared = JSON.parse(await readFile(target, 'utf8'));
  assert.equal(shared.unrelated, true);
  assert.equal(shared.homeyApi.token, undefined);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const cache = JSON.parse(await readFile(target + '.api-cache.json', 'utf8'));
  assert.deepEqual(Object.keys(cache), ['generation']);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

test('settings aliases share the profile, refresh lock, cooldown and logout', async (t) => {
  const settings = Settings.getSettingsPath();
  const alias = path.join(path.dirname(settings), 'alias');
  await mkdir(alias);
  await symlink(settings, path.join(alias, 'settings.json'));
  const lock = t.mock.method(Settings, 'lock');

  await new AthomApi().getProfile();
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await new AthomApi().getProfile({ cache: false });

  Settings.getSettingsDirectory.mock.mockImplementation(() => {
    return alias;
  });
  const profile = await new AthomApi().getProfile({ cache: false });
  assert.equal(profile.id, 'account');
  assert.equal(lookup.mock.callCount(), 2);
  const refreshLocks = lock.mock.calls.filter((call) => {
    return call.arguments[0] === file + '.refresh';
  });
  assert.equal(refreshLocks.length, 3);

  await new AthomApi().logout();
  assert.deepEqual(Object.keys(await readCache()), ['generation']);
});

test('a dangling settings link is never silently replaced', async () => {
  const settings = Settings.getSettingsPath();
  await rename(settings, settings + '.original');
  await symlink('missing.json', settings);
  await assert.rejects(Settings.set('unrelated', true), { code: 'ENOENT' });
  assert.equal(await readlink(settings), 'missing.json');
});

test('unmarked legacy Homey sessions never follow a replaced Cloud login', async () => {
  const legacy = await Settings.get('homeyApi');
  delete legacy.cacheSession;
  await Settings.set('homeyApi', legacy);
  const first = await new AthomApiStorage().get();
  assert.equal(first.token.access_token, 'oauth-secret');
  assert.equal(first['homey-office'], undefined);
  await Settings.set('homeyApi', { ...legacy, token: { access_token: 'second-login' } });
  const second = await new AthomApiStorage().get();
  assert.notEqual(first.cacheSession.key, second.cacheSession.key);
  assert.equal(second['homey-office'], undefined);
});

test('a delayed PAT 401 cannot discard another PAT session for the same Homey', async (t) => {
  lookup.mock.restore();
  const first = new AthomApiStorage('first');
  const second = new AthomApiStorage('second');
  const api = new AthomCloudAPI({
    store: first,
    token: new AthomCloudAPI.Token({ access_token: 'first' }),
    autoRefreshTokens: false,
  });
  const homey = new HomeyAPIV3Local({
    api,
    properties: { id: 'office' },
    baseUrl: 'https://office.invalid',
    strategy: [],
  });
  t.after(() => {
    homey.destroy();
  });
  const saved = { 'homey-office': { token: 'other-session', session: {} } };
  await first.set({ 'homey-office': { token: 'expired', session: {} } });
  await homey.login();
  await second.set(saved);
  assert.equal((await first.get())['homey-office'].token, 'expired');
  const paths = [];
  t.mock.method(Util, 'fetch', async (url) => {
    paths.push(new URL(url).pathname);
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  await assert.rejects(homey.call({ method: 'GET', path: '/api/example' }), { statusCode: 401 });
  assert.deepEqual(paths, ['/api/example', '/delegation/token']);
  assert.deepEqual(await second.get(), saved);
  await AthomApiStorage.clearPatSessions();
  assert.deepEqual(await new AthomApiStorage('second').get(), {});
  assert.deepEqual(await new AthomApiStorage('first').get(), {});
});

test('a second PAT preserves the previous single-PAT store on upgrade', async () => {
  const first = new AthomApiStorage('first');
  const second = new AthomApiStorage('second');
  const sessions = { 'homey-office': { token: 'saved', session: {} } };
  await Settings.set('homeyApiPat', { authKey: await first.getAuthKey(), sessions });
  assert.deepEqual(await first.get(), sessions);
  assert.deepEqual(await second.get(), {});
  await second.set({ 'homey-office': { token: 'another', session: {} } });
  assert.deepEqual(await first.get(), sessions);
  assert.equal((await second.get())['homey-office'].token, 'another');
});

test('a late PAT session write cannot undo logout or a new login', async () => {
  const old = new AthomApiStorage('pat-secret');
  await old.getAuthKey();
  const session = { 'homey-office': { token: 'pat-session' } };
  await new AthomApi().logout();
  await assert.rejects(old.set(session), /account changed/);
  const current = new AthomApiStorage('pat-secret');
  assert.deepEqual(await current.get(), {});
  await current.set(session);
  await AthomApiStorage.clearPatSessions();
  await assert.rejects(current.set(session), /account changed/);
  assert.deepEqual(await new AthomApiStorage('pat-secret').get(), {});
});

test('a later SDK read adopts a rotation between profile lookup and delegation', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const first = new AthomApi();
  const second = new AthomApi();
  await first.getProfile();
  await second.getProfile();
  lookup.mock.restore();

  const requests = [];
  t.mock.method(Util, 'fetch', async (url, options) => {
    const pathname = new URL(url).pathname;
    requests.push(pathname);
    if (pathname === '/oauth2/token') {
      return Response.json({ access_token: 'renewed', refresh_token: 'rotated' });
    }
    assert.equal(pathname, '/delegation/token');
    if (options.headers.Authorization === 'Bearer expired') {
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    assert.equal(options.headers.Authorization, 'Bearer renewed');
    return Response.json('delegated');
  });

  const args = { audience: 'homey', homeyId: 'office' };
  await first.createDelegationToken(args);
  assert.equal(await second.createDelegationToken(args), 'delegated');
  assert.deepEqual(requests, [
    '/delegation/token',
    '/oauth2/token',
    '/delegation/token',
    '/delegation/token',
  ]);

  await Settings.set('homeyApi', { token: { access_token: 'different-login' } });
  await assert.rejects(second.getProfile(), /account changed/);
});

for (const mode of ['OAuth', 'PAT']) {
  test(`simultaneous ${mode} SDK updates retain both Homey sessions`, async () => {
    const pat = mode === 'PAT' ? 'pat-secret' : undefined;
    const writes = ['one', 'two'].map((id) => {
      const api = new AthomCloudAPI({
        clientId: 'client',
        clientSecret: 'fixture',
        store: new AthomApiStorage(pat),
      });
      const homey = new HomeyAPIV3Local({ api, properties: { id }, strategy: [] });
      return homey.__setStore({ token: id, session: { id } });
    });
    await Promise.all(writes);

    const saved = await new AthomApiStorage(pat).get();
    assert.equal(saved['homey-one'].session.id, 'one');
    assert.equal(saved['homey-two'].session.id, 'two');
    if (!pat) assert.equal(saved['homey-office'].token, 'homey-secret');
  });
}

test('a pending session update keeps a concurrent OAuth rotation and rejects a different login', async () => {
  const storage = new AthomApiStorage();
  const rotating = new AthomApiStorage();
  await storage.get();
  const session = await rotating.get();
  await rotating.set({ ...session, token: { access_token: 'newer' } });

  const patch = (current) => {
    return { ...current, 'homey-second': { token: 'second' } };
  };
  await storage.updateStore(patch);
  const saved = await storage.get();
  assert.equal(saved.token.access_token, 'newer');
  assert.equal(saved['homey-second'].token, 'second');

  await rotating.set({ token: { access_token: 'replacement' } });
  await assert.rejects(storage.updateStore(patch), /account changed/);
  assert.equal((await rotating.get())['homey-second'], undefined);
});

test('logout waits for a busy cache before reporting success', async () => {
  await new AthomApi().getProfile();
  const release = await Settings.lock(file);
  const unlock = delay(1650).then(async () => {
    await release();
  });

  await Promise.all([new AthomApi().logout(), unlock]);
  assert.deepEqual(Object.keys(await readCache()), ['generation']);
});

test('a failed cache clear reports an error and invalidates the PAT profile', async (t) => {
  process.env.HOMEY_PAT = 'fixture';
  await new AthomApi().getProfile();
  const lock = Settings.lock.bind(Settings);
  const locks = t.mock.method(Settings, 'lock', async (name, options) => {
    if (name === file) throw Object.assign(new Error('locked'), { code: 'ELOCKED' });
    return await lock(name, options);
  });

  await assert.rejects(new AthomApi().logout(), /Could not clear the Homey API cache/);
  assert.equal(await Settings.get('activeHomey'), null);
  locks.mock.restore();

  await new AthomApi().getProfile();
  assert.equal(lookup.mock.callCount(), 2);
});

test('a failed OAuth cooldown write preserves the refresh 429 and both causes', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  await new AthomApi().getProfile();
  lookup.mock.restore();
  t.mock.method(Util, 'fetch', async (url) => {
    if (new URL(url).pathname === '/oauth2/token') {
      return Response.json({ error: 'rate_limited' }, { status: 429 });
    }
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  const busy = Object.assign(new Error('settings busy'), { code: 'ELOCKED' });
  t.mock.method(Settings, 'update', async () => {
    throw busy;
  });

  await assert.rejects(new AthomApi().getProfile({ cache: false }), (err) => {
    assert.equal(err.statusCode, 429);
    assert.match(err.message, /OAuth.*Could not save the cooldown.*Wait a minute/);
    assert.equal(err.cause.errors[0].statusCode, 429);
    assert.equal(err.cause.errors[1], busy);
    return true;
  });
  assert.deepEqual((await readCache()).cooldowns, {});
});

test('a refresh 429 stops stale profile fallback and allows a new exchange after one minute', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  await new AthomApi().getProfile();
  now += 300_000;
  lookup.mock.restore();

  const paths = [];
  let limited = true;
  t.mock.method(Util, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/oauth2/token') {
      if (limited) return Response.json({ error: 'rate_limited' }, { status: 429 });
      return Response.json({ access_token: 'fresh', refresh_token: 'rotated' });
    }
    if (options.headers.Authorization === 'Bearer expired') {
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    return Response.json(structuredClone(user));
  });

  await assert.rejects(new AthomApi().getActiveHomey(), {
    statusCode: 429,
    message: /OAuth token refresh rate limited/,
  });
  now += 59_999;
  await assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode: 429 });
  assert.deepEqual(paths, ['/user/me', '/oauth2/token']);
  const cache = await readCache();
  assert.deepEqual(cache.cooldowns, {});
  assert.equal(cache.profile.user._id, 'account');

  limited = false;
  now++;
  assert.equal((await new AthomApi().getProfile()).id, 'account');
  assert.deepEqual(paths.slice(2), ['/user/me', '/oauth2/token', '/user/me']);
  assert.equal((await Settings.get('homeyApi')).cacheSession.refreshRetryAfter, undefined);
});

test('a PAT publisher stops before delegation if the login changed during the build', async (t) => {
  process.env.HOMEY_PAT = 'fixture';
  const publisher = new AthomApi();
  await publisher.getProfile();
  lookup.mock.restore();
  const request = t.mock.method(Util, 'fetch', async () => {
    return Response.json('delegated');
  });
  await AthomApiStorage.clearPatSessions();
  await assert.rejects(publisher.createDelegationToken({ audience: 'apps' }), /account changed/);
  assert.equal(request.mock.callCount(), 0);
});

test('publishing adopts a concurrent token rotation before the first delegation request', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'initial', refresh_token: 'refresh' } });
  lookup.mock.restore();
  const paths = [];
  let expired = false;
  t.mock.method(Util, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/oauth2/token') {
      return Response.json({ access_token: 'renewed', refresh_token: 'rotated' });
    }
    if (pathname === '/delegation/token') {
      assert.equal(options.headers.Authorization, 'Bearer renewed');
      return Response.json('delegated');
    }
    if (expired && options.headers.Authorization === 'Bearer initial') {
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    return Response.json(structuredClone(user));
  });

  const publisher = new AthomApi();
  await publisher.getProfile();
  expired = true;
  await new AthomApi().getProfile({ cache: false });
  assert.equal(await publisher.createDelegationToken({ audience: 'apps' }), 'delegated');
  assert.deepEqual(paths, [
    '/user/me',
    '/user/me',
    '/oauth2/token',
    '/user/me',
    '/delegation/token',
  ]);
});

test('publishing checks for a shared refresh cooldown after building the app', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const publisher = new AthomApi();
  await publisher.getProfile();
  lookup.mock.restore();

  const paths = [];
  t.mock.method(Util, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/oauth2/token') {
      return Response.json({ error: 'rate_limited' }, { status: 429 });
    }
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  await assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode: 429 });
  await assert.rejects(publisher.createDelegationToken({ audience: 'apps' }), { statusCode: 429 });
  assert.deepEqual(paths, ['/user/me', '/oauth2/token']);
});

test('queued Homey logins skip delegation after a rate-limited refresh', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  await new AthomApi().getProfile();
  lookup.mock.restore();

  const queued = Promise.withResolvers();
  const lock = Settings.lock.bind(Settings);
  let logins = 0;
  t.mock.method(Settings, 'lock', async (name, options) => {
    if (name.includes('.homey-')) {
      logins++;
      if (logins === 2) queued.resolve();
    }
    return await lock(name, options);
  });
  const paths = [];
  t.mock.method(Util, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/oauth2/token') {
      await queued.promise;
      return Response.json({ error: 'rate_limited' }, { status: 429 });
    }
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });

  const clients = [new AthomApi(), new AthomApi()];
  const attempts = clients.map((client) => {
    return assert.rejects(client.getActiveHomey(), { statusCode: 429 });
  });
  await Promise.all(attempts);
  assert.deepEqual(paths, ['/delegation/token', '/oauth2/token']);
});

test('queued OAuth refreshes share a cooldown that leaves other credentials usable', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  await new AthomApi().getProfile();
  lookup.mock.restore();
  const ready = Promise.withResolvers();
  const paths = [];
  t.mock.method(Util, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/oauth2/token') {
      return Response.json({ error: 'rate_limited' }, { status: 429 });
    }
    if (options.headers.Authorization === 'Bearer expired') {
      if (paths.length === 2) ready.resolve();
      await ready.promise;
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    return Response.json('delegated');
  });

  const args = { audience: 'homey', homeyId: 'office' };
  const clients = [new AthomApi(), new AthomApi()];
  const attempts = clients.map((client) => {
    return assert.rejects(client.createDelegationToken(args), { statusCode: 429 });
  });
  await Promise.all(attempts);
  await assert.rejects(new AthomApi().createDelegationToken(args), { statusCode: 429 });
  await assert.rejects(new AthomApi().getActiveHomey(), { statusCode: 429 });
  assert.deepEqual(paths, ['/delegation/token', '/delegation/token', '/oauth2/token']);

  process.env.HOMEY_PAT = 'pat-secret';
  assert.equal(await new AthomApi().createDelegationToken(args), 'delegated');
  delete process.env.HOMEY_PAT;
  await new AthomApiStorage().set({ token: { access_token: 'replacement' } });
  assert.equal(await new AthomApi().createDelegationToken(args), 'delegated');
});

test('non-profile requests sharing an expired grant exchange it once', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const clients = [new AthomApi(), new AthomApi()];
  for (const client of clients) await client.getProfile();
  lookup.mock.restore();
  let refreshes = 0;
  let expired = 0;
  const ready = Promise.withResolvers();
  t.mock.method(Util, 'fetch', async (url, options) => {
    if (url.endsWith('/oauth2/token')) {
      refreshes++;
      return Response.json({ access_token: 'fresh', refresh_token: 'rotated' });
    }
    assert.equal(new URL(url).pathname, '/delegation/token');
    if (options.headers.Authorization === 'Bearer expired') {
      expired++;
      if (expired === 2) ready.resolve();
      await ready.promise;
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    assert.equal(options.headers.Authorization, 'Bearer fresh');
    return Response.json('delegated');
  });
  const requests = clients.map((client) => {
    return client.createDelegationToken({ audience: 'homey', homeyId: 'office' });
  });
  assert.deepEqual(await Promise.all(requests), ['delegated', 'delegated']);
  assert.equal(refreshes, 1);
  assert.equal((await Settings.get('homeyApi')).token.access_token, 'fresh');
});

test('active and generated commands authenticate over USB despite a stale cached LAN address', async (t) => {
  lookup.mock.mockImplementationOnce(async () => {
    const local = structuredClone(user);
    Object.assign(local.homeys[0], {
      platform: 'local',
      softwareVersion: '13.0.0',
      localUrl: 'http://old.invalid',
    });
    return local;
  });
  await new AthomApi().getProfile();
  const active = new AthomApi();
  active.usbDiscovery = true;
  t.mock.method(account, 'getHomey', async (id) => {
    const client = new AthomApi();
    client.usbDiscovery = true;
    return await client.getHomey(id);
  });
  os.networkInterfaces.mock.mockImplementation(() => {
    return { usb: [{ address: '10.0.0.2' }] };
  });
  const ping = () => {
    return Response.json(true, { headers: { 'X-Homey-ID': 'office' } });
  };
  t.mock.method(globalThis, 'fetch', ping);
  const requests = [];
  t.mock.method(Util, 'fetch', async (url) => {
    requests.push(new URL(url).hostname);
    return ping();
  });
  const selected = await active.getActiveHomey({ remote: true });
  t.after(() => {
    selected.destroy();
  });
  const generated = await createHomeyApiClient({ homeyId: 'office' });
  t.after(() => {
    generated.destroy();
  });
  assert.equal(await selected.baseUrl, 'http://10.0.0.1');
  assert.equal(await generated.baseUrl, 'http://10.0.0.1');
  assert.deepEqual(requests, ['10.0.0.1', '10.0.0.1']);
  assert.equal(lookup.mock.callCount(), 1);
});

test('account discovery rejects a cached LAN address returning an unrelated web page', async (t) => {
  lookup.mock.mockImplementationOnce(async () => {
    const local = structuredClone(user);
    Object.assign(local.homeys[0], {
      platform: 'local',
      softwareVersion: '13.0.0',
      localUrl: 'http://old.invalid',
    });
    return local;
  });
  await new AthomApi().getHomeys();
  const request = t.mock.method(Util, 'fetch', async () => {
    return new Response('Welcome');
  });
  await assert.rejects(new AthomApi().getActiveHomey(), /offline/);
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(new URL(url).pathname, '/api/manager/system/ping');
  assert.equal(new Headers(options.headers).has('authorization'), false);
});

test('permanent filesystem errors skip retries on a warm cache', async (t) => {
  await new AthomApi().getProfile();
  const lock = t.mock.method(lockfile, 'lock', async (name, options) => {
    if (options.retries) throw new Error('Unexpected lock retries');
    throw Object.assign(new Error('read only'), { code: 'EROFS' });
  });
  t.mock.method(console, 'warn', () => {});
  assert.equal((await new AthomApi().getProfile()).id, 'account');
  assert.equal(lock.mock.callCount(), 1);
  assert.equal(lock.mock.calls[0].arguments[1].retries, undefined);
  assert.equal(lookup.mock.callCount(), 1);
});

test('logout and replacement login recover from malformed stored access tokens', async () => {
  for (const accessToken of [42, {}]) {
    const malformed = { token: { access_token: accessToken } };
    await Settings.set('homeyApi', malformed);
    await assert.rejects(new AthomApi().getProfile(), /Please log in/);
    await new AthomApi().logout();
    assert.deepEqual(await Settings.get('homeyApi'), {});

    await Settings.set('homeyApi', malformed);
    const store = new AthomApiStorage();
    await store.set({ token: { access_token: 'replacement' } });
    assert.equal((await store.get()).token.access_token, 'replacement');
  }
});

test('malformed settings are reset by explicit logout only', async () => {
  const settings = Settings.getSettingsPath();
  await writeFile(settings, '{');
  await assert.rejects(new AthomApi().getProfile(), /homey logout/);
  await assert.rejects(Settings.set('unrelated', true), /homey logout/);
  assert.equal(await readFile(settings, 'utf8'), '{');
  const result = runHomey(['logout'], path.dirname(file));
  assertSuccess(result, 'logout');
  assert.match(result.stderr, /Resetting malformed/);
  assert.deepEqual(await Settings.get('homeyApi'), {});
  assert.equal(await Settings.get('activeHomey'), null);
});

test('logout reports an inaccessible settings file without printing success', async () => {
  const home = path.join(path.dirname(file), 'inaccessible');
  await mkdir(path.join(home, 'settings.json'), { recursive: true });
  const result = runHomey(['logout'], home);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /now logged out/);
});

function mockInvalidGrant(t) {
  lookup.mock.restore();

  const requests = [];
  t.mock.method(Util, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    if (pathname === '/oauth2/token') {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({ error: 'invalid_token' }, { status: 401 });
  });
  return requests;
}

test('a delayed invalid grant callback preserves a newer login and Homey selection', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const oauth = new AthomApi();
  const onInvalid = oauth._onInvalidRefreshToken.bind(oauth);
  t.mock.method(oauth, '_onInvalidRefreshToken', async () => {
    // The SDK has removed the expired grant. Another CLI can now log in and select a Homey.
    assert.equal(await Settings.get('activeHomey'), null);
    await new AthomApiStorage().set({ token: { access_token: 'replacement' } });
    await new AthomApi().setActiveHomey({ id: 'new-homey' });
    await onInvalid();
  });
  mockInvalidGrant(t);

  const delegation = oauth.createDelegationToken({ audience: 'homey', homeyId: 'office' });
  await assert.rejects(delegation, /Session expired/);
  assert.equal((await Settings.get('homeyApi')).token.access_token, 'replacement');
  assert.equal((await Settings.get('activeHomey')).id, 'new-homey');
});

test('an invalid OAuth grant preserves a PAT cooldown while clearing the expired profile', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  process.env.HOMEY_PAT = 'pat-secret';
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
  delete process.env.HOMEY_PAT;
  await new AthomApi().getProfile();
  const requests = mockInvalidGrant(t);
  await assert.rejects(new AthomApi().getProfile({ cache: false }), /Session expired/);
  assert.equal((await readCache()).profile, undefined);

  process.env.HOMEY_PAT = 'pat-secret';
  await assert.rejects(new AthomApi().getProfile({ cache: false }), { statusCode: 429 });
  assert.deepEqual(requests, ['/user/me', '/oauth2/token']);
});

test('a failed OAuth delegation cannot evict the active PAT profile or cooldown', async (t) => {
  await Settings.set('homeyApi', { token: { access_token: 'expired', refresh_token: 'initial' } });
  const oauth = new AthomApi();
  await oauth.getProfile();
  process.env.HOMEY_PAT = 'pat-secret';
  await new AthomApi().getProfile();
  lookup.mock.mockImplementationOnce(async () => {
    throw new APIError('Too many requests', 429);
  });
  await new AthomApi().getProfile({ cache: false });
  const requests = mockInvalidGrant(t);
  const delegation = oauth.createDelegationToken({ audience: 'homey', homeyId: 'office' });
  await assert.rejects(delegation, /Session expired/);
  const profile = await new AthomApi().getProfile({ cache: false });
  assert.equal(profile.id, 'account');
  assert.deepEqual(requests, ['/delegation/token', '/oauth2/token']);
});

for (const mode of ['PAT', 'OAuth']) {
  test(`an expired OAuth grant respects a pending ${mode} profile response`, async (t) => {
    await Settings.set('homeyApi', {
      token: { access_token: 'expired', refresh_token: 'initial' },
    });
    const oauth = new AthomApi();
    if (mode === 'PAT') {
      await oauth.getProfile();
      process.env.HOMEY_PAT = 'pat-secret';
    }

    lookup.mock.restore();
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    let lookups = 0;
    t.mock.method(Util, 'fetch', async (url) => {
      const { pathname } = new URL(url);
      if (pathname === '/user/me') {
        lookups++;
        started.resolve();
        const result = await response.promise;
        return result.clone();
      }
      if (pathname === '/oauth2/token') {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      assert.equal(pathname, '/delegation/token');
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    });

    const pending = new AthomApi().getProfile();
    await started.promise;
    const delegation = oauth.createDelegationToken({ audience: 'homey', homeyId: 'office' });
    await assert.rejects(delegation, /Session expired/);

    if (mode === 'PAT') {
      response.resolve(Response.json({ error: 'rate_limited' }, { status: 429 }));
      await assert.rejects(pending, { statusCode: 429 });
      await assert.rejects(new AthomApi().getProfile(), { statusCode: 429 });
      assert.equal(lookups, 1);
    } else {
      response.resolve(Response.json(user));
      await pending;
      await assert.rejects(readFile(file), { code: 'ENOENT' });
    }
  });
}

test('account discovery verifies a saved HTTPS address before reusing a Homey session', async (t) => {
  lookup.mock.mockImplementationOnce(async () => {
    const local = structuredClone(user);
    Object.assign(local.homeys[0], {
      platform: 'local',
      softwareVersion: '13.0.0',
      localUrlSecure: 'https://office.invalid',
    });
    return local;
  });

  let owner = 'office';
  const calls = [];
  t.mock.method(Util, 'fetch', async (url, options) => {
    calls.push([new URL(url).pathname, new Headers(options.headers).has('authorization')]);
    return Response.json(true, { headers: { 'X-Homey-ID': owner } });
  });
  const first = await new AthomApi().getActiveHomey();
  first.destroy();
  owner = 'another';
  await assert.rejects(new AthomApi().getActiveHomey(), /offline/);
  assert.deepEqual(calls, [
    ['/api/manager/system/ping', false],
    ['/api/manager/system/ping', false],
  ]);
  assert.deepEqual((await readCache()).routes, {});
});
