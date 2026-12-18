import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { assertSuccess, createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

function createFixture(t, { token = { access_token: 'oauth-secret' }, usb = '' } = {}) {
  const tokenHash = createHash('sha256').update(token.access_token).digest('hex');
  const home = createIsolatedHomeyHome({
    activeHomey: { id: 'office' },
    homeyApi: {
      token,
      cacheSession: { key: tokenHash, tokenHash },
      'homey-office': { token: 'homey-secret', session: {} },
    },
  });
  t.after(() => {
    removeHomeyHome(home);
  });

  function run(...args) {
    const result = runHomey([...args, '--json'], home, {
      env: {
        HOMEY_PAT: '',
        HOMEY_USB: usb,
        NODE_OPTIONS: '--require=./tests/fixtures/api-cache.js',
      },
    });

    assertSuccess(result, args.join(' '));
    return JSON.parse(result.stdout);
  }

  function requests() {
    return readFileSync(path.join(home, 'requests'), 'utf8').trim().split('\n');
  }

  return { run, requests };
}

test('separate CLI processes reuse the profile and ping while requests and diagnostics stay live', (t) => {
  const { run, requests } = createFixture(t);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(run('api', 'raw', '--path', '/api/example'), { live: true });
  }
  assert.equal(run('whoami').isVerifiedDeveloper, true);
  const [office] = run('list');
  assert.equal(office.name, 'Office');
  assert.equal(office.usersCount, 1);

  const [profilePath, ...calls] = requests();
  assert.match(profilePath, /\/user\/me$/);
  assert.deepEqual(calls, ['/api/manager/system/ping', '/api/example', '/api/example']);

  assert.equal(run('api', 'diagnose').selectedStrategyId, 'cloud');
  run('whoami', '--refresh');
  run('list', '--refresh');
  assert.deepEqual(requests().slice(4), ['/api/manager/system/ping', profilePath, profilePath]);
});

test('generated Schedules and Portal commands reach the SDK on the selected Homey', (t) => {
  const { run, requests } = createFixture(t);
  assert.deepEqual(run('api', 'schedules', 'get-schedules'), {});
  assert.deepEqual(run('api', 'portal', 'get-state'), { paired: false });
  assert.deepEqual(requests().slice(-2), [
    '/api/manager/schedules/schedule',
    '/api/manager/portal/state',
  ]);
});

test('OAuth rotation during a profile fetch keeps the next command on the cached route', (t) => {
  const { run, requests } = createFixture(t, {
    token: { access_token: 'expired', refresh_token: 'initial' },
  });

  run('api', 'raw', '--path', '/api/example');
  const [profile, refresh, retry, ...calls] = requests();
  assert.match(profile, /\/user\/me$/);
  assert.match(refresh, /\/oauth2\/token$/);
  assert.equal(retry, profile);
  assert.deepEqual(calls, ['/api/manager/system/ping', '/api/example']);

  run('api', 'raw', '--path', '/api/example');
  assert.deepEqual(requests().slice(5), ['/api/example']);
});

test('USB discovery is opt-in and explicit flags override HOMEY_USB', (t) => {
  for (const usb of ['', '1']) {
    const { run, requests } = createFixture(t, { usb });
    const [initial] = run('list');
    const [enabled] = run('list', '--usb');
    const [disabled] = run('list', '--no-usb');

    assert.equal(initial.usbAddress, usb === '1' ? '10.0.0.1' : null);
    assert.equal(enabled.usbAddress, '10.0.0.1');
    assert.equal(disabled.usbAddress, null);
    const probes = requests().filter((pathname) => {
      return pathname === '/api/manager/webserver/ping';
    });
    assert.equal(probes.length, usb === '1' ? 2 : 1);
  }
});

test('the generated location command sends JSON objects and null through the SDK', (t) => {
  const { run } = createFixture(t);
  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  for (const value of [null, { latitude: 0, longitude: 0 }]) {
    const body = run(
      'api',
      'geolocation',
      'set-option-location',
      ...target,
      '--value',
      JSON.stringify(value),
    );
    assert.deepEqual(body, { value });
  }
});

test('solar peaks accept a list or null and string capabilities keep literal null text', (t) => {
  const { run } = createFixture(t);
  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  for (const value of [null, [], [{ date: '2026-07-12', watts: 1300 }]]) {
    const body = run(
      'api',
      'energy',
      'set-option-solar-top-daily-peaks-w',
      ...target,
      '--value',
      JSON.stringify(value),
    );
    assert.deepEqual(body, { value });
  }

  const body = run(
    'api',
    'devices',
    'set-capability-value',
    ...target,
    '--device-id',
    'one',
    '--capability-id',
    'note',
    '--value',
    'null',
  );
  assert.equal(body.value, 'null');
});

for (const mode of ['OAuth', 'PAT']) {
  test(`three concurrent ${mode} commands share one cold Homey login`, async (t) => {
    const home = createIsolatedHomeyHome({
      activeHomey: { id: 'office' },
      homeyApi: {
        token: { access_token: 'oauth-secret' },
        'homey-office': { token: 'legacy', session: {} },
      },
    });
    t.after(() => {
      removeHomeyHome(home);
    });

    const run = promisify(execFile);
    const args = ['bin/homey.mjs', 'api', 'raw', '--path', '/api/example', '--json'];
    const env = {
      ...process.env,
      HOMEY_HOME: home,
      HOMEY_PAT: mode === 'PAT' ? 'pat-secret' : '',
      HOMEY_SKIP_STARTUP_NOTIFIERS: '1',
      NO_UPDATE_NOTIFIER: '1',
      NODE_OPTIONS: '--require=./tests/fixtures/api-cache.js',
    };
    const commands = Array.from({ length: 3 }, () => {
      return run(process.execPath, args, { env });
    });
    const results = await Promise.all(commands);
    for (const { stdout } of results) assert.deepEqual(JSON.parse(stdout), { live: true });

    const requests = readFileSync(path.join(home, 'requests'), 'utf8').trim().split('\n');
    for (const path of [
      '/user/me',
      '/delegation/token',
      '/api/manager/users/login',
      '/api/manager/sessions/session/me',
    ]) {
      const calls = requests.filter((request) => {
        return request === path;
      });
      assert.equal(calls.length, 1, path);
    }
    const reads = requests.filter((request) => {
      return request === '/api/example';
    });
    assert.equal(reads.length, 3);
  });
}
