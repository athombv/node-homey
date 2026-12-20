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

  function execute(...args) {
    return runHomey([...args, '--json'], home, {
      env: {
        HOMEY_DEVELOPER_TOKEN: '',
        HOMEY_PAT: '',
        HOMEY_USB: usb,
        NODE_OPTIONS: '--require=./tests/fixtures/api-cache.js',
      },
    });
  }

  function run(...args) {
    const result = execute(...args);
    assertSuccess(result, args.join(' '));
    return JSON.parse(result.stdout);
  }

  function requests() {
    return readFileSync(path.join(home, 'requests'), 'utf8').trim().split('\n');
  }

  return { run, execute, requests };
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

test('Portal and Schedules require object bodies before looking up the Homey', (t) => {
  const { execute, requests, run } = createFixture(t);
  const portal = ['api', 'portal', 'set-settings', '--id', 'fixture'];
  const schedules = [
    'api',
    'schedules',
    'set-schedule-target-default-state',
    '--target-uri',
    'homey:device:fixture',
  ];
  for (const command of [portal, schedules]) {
    for (const value of ['null', '[]']) {
      const result = execute(...command, '--body', value);
      assert.equal(result.status, 1);
      assert.match(JSON.parse(result.stdout).error, /Invalid object value for --body/);
    }
  }

  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  assert.deepEqual(run(...portal, ...target, '--body', '{"doubleTap":null}'), { doubleTap: null });
  assert.deepEqual(run(...schedules, ...target, '--body', '{"onoff":true}'), { onoff: true });
  assert.equal(requests().length, 2);
});

test('Matter rejects legacy version pins and sends the current node-only install request', (t) => {
  const { execute, requests, run } = createFixture(t);
  const command = ['api', 'matter', 'install-node-available-firmware-update', '--id', '1'];
  const result = execute(...command, '--software-version', '42');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Matter no longer supports --software-version/);
  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  assert.deepEqual(run(...command, ...target), {});
  assert.deepEqual(requests(), ['/api/manager/matter/node/1/firmware-update']);
});

test('boolean settings reject invalid values before issuing any request', (t) => {
  const { execute, run, requests } = createFixture(t);
  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  const backup = ['api', 'backup', 'set-option-automatic-backups-enabled', ...target];
  const updates = ['api', 'updates', 'set-option-autoupdate', ...target];
  const assistant = ['api', 'google-assistant', 'set-option-enabled', ...target];

  for (const args of [
    [...backup, '--value=1'],
    [...updates, '--value=foo'],
    [...assistant, '--value', '0'],
  ]) {
    const result = execute(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Choices: "true", "false"/);
  }

  assert.deepEqual(run(...backup, '--value=true'), { value: true });
  assert.deepEqual(run(...updates, '--value', 'false'), { value: false });
  assert.deepEqual(run(...assistant, '--value', 'true'), { value: true });
  assert.equal(requests().length, 3);
});

test('required booleans validate PIN and debug flags before sending a request', (t) => {
  const { execute, run, requests } = createFixture(t);
  const target = ['--token', 'fixture', '--address', 'http://office.invalid'];
  const pin = [
    'api',
    'devices',
    'set-device-external-service-pin-required',
    '--id',
    'one',
    '--service',
    'googleAssistant',
    ...target,
  ];
  const debug = ['api', 'ble', 'set-debug', ...target];

  for (const args of [
    [...pin, '--required=1'],
    [...pin, '--required'],
    [...debug, '--enabled=foo'],
  ]) {
    const result = execute(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Choices: "true", "false"/);
  }

  assert.deepEqual(run(...pin, '--required=true'), { service: 'googleAssistant', required: true });
  assert.deepEqual(run(...debug, '--enabled', 'false'), { enabled: false });
  assert.equal(requests().length, 2);
});

test('optional booleans accept switches and explicit literals and reject invalid values', (t) => {
  const { execute, run, requests } = createFixture(t);
  const args = [
    'api',
    'matter',
    'force-node-update',
    '--id',
    'one',
    '--token',
    'fixture',
    '--address',
    'http://office.invalid',
  ];
  for (const flag of [
    '--remove-broken=1',
    '--remove-broken=foo',
    '--remove-broken=',
    '--removeBroken=0',
  ]) {
    const result = execute(...args, flag);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Invalid boolean value for --remove-broken/);
  }

  assert.deepEqual(run(...args), {});
  assert.deepEqual(run(...args, '--remove-broken'), { removeBroken: true });
  assert.deepEqual(run(...args, '--no-remove-broken'), { removeBroken: false });
  assert.deepEqual(run(...args, '--remove-broken=false'), { removeBroken: false });
  assert.deepEqual(run(...args, '--remove-broken', 'true'), { removeBroken: true });
  assert.equal(requests().length, 5);
});

test('repeated optional switches use the final value and reject invalid overrides', (t) => {
  const { execute, run, requests } = createFixture(t);
  const args = [
    'api',
    'updates',
    'install-update',
    '--token',
    'fixture',
    '--address',
    'http://office.invalid',
  ];
  assert.deepEqual(run(...args, '--reboot', '--no-reboot'), { reboot: false });
  assert.deepEqual(run(...args, '--no-reboot', '--reboot'), { reboot: true });
  assert.deepEqual(run(...args, '--reboot', '--reboot'), { reboot: true });
  assert.deepEqual(run(...args, '--reboot=true', '--reboot=false'), { reboot: false });
  for (const flags of [
    ['--reboot=1', '--reboot'],
    ['--no-reboot', '--reboot=bad'],
  ]) {
    const result = execute(...args, ...flags);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Invalid boolean value for --reboot/);
  }
  assert.equal(requests().length, 4);
});

test('blank numeric inputs fail before dispatch while an explicit zero remains valid', (t) => {
  const { execute, run, requests } = createFixture(t);
  const port = [
    'api',
    'system',
    'set-option-forwarded-port',
    '--token',
    'fixture',
    '--address',
    'http://office.invalid',
  ];
  for (const args of [['--value='], ['--value', ''], ['--value', '  ']]) {
    const result = execute(...port, ...args);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Invalid number value for --value/);
  }

  assert.deepEqual(run(...port, '--value=0'), { value: 0 });
  assert.deepEqual(run(...port, '--value', '8443'), { value: 8443 });
  assert.equal(requests().length, 2);
});

test('firmware commands send the requested version through the SDK', (t) => {
  const { execute, run, requests } = createFixture(t);
  const target = ['--id', 'one', '--token', 'fixture', '--address', 'http://office.invalid'];
  const details = ['api', 'devices', 'get-device-firmware-details', ...target];
  const update = ['api', 'devices', 'start-device-firmware-update', ...target];

  assert.equal(execute(...details).status, 1);
  assert.equal(execute(...update, '--version', '1.2.3').status, 1);
  assert.equal(execute(...update, '--firmware-version').status, 1);
  assert.deepEqual(run(...details, '--firmware-version', '1.2.3'), { version: '1.2.3' });
  assert.deepEqual(run(...update, '--firmware-version=1.2.3'), { version: '1.2.3' });
  assert.deepEqual(run(...update), {});
  assert.equal(requests().length, 3);
});

test('Portal sends a report timeout only when specified independently of the HTTP timeout', (t) => {
  const { run } = createFixture(t);
  const args = ['api', 'portal', 'create-and-upload-diagnostic-report', '--device-id', 'fixture'];
  assert.deepEqual(run(...args), { body: {}, timeout: 30000 });
  assert.deepEqual(run(...args, '--timeout', '9000', '--report-timeout', '4000'), {
    body: { timeout: 4000 },
    timeout: 9000,
  });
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

test('separate CLI processes respect a plain-text OAuth 429 even with --refresh', (t) => {
  const { execute, requests } = createFixture(t, {
    token: { access_token: 'expired', refresh_token: 'limited' },
  });
  for (const args of [['api', 'portal', 'get-state'], ['whoami', '--refresh'], ['list']]) {
    const result = execute(...args);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /OAuth token refresh rate limited/);
  }
  assert.deepEqual(requests(), ['/user/me', '/oauth2/token']);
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
      return pathname === '/api/manager/system/ping';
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
      HOMEY_DEVELOPER_TOKEN: '',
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
