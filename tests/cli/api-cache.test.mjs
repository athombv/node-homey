import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { assertSuccess, createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

test('separate CLI processes reuse the profile and ping while requests and diagnostics stay live', (t) => {
  const home = createIsolatedHomeyHome({
    activeHomey: { id: 'office' },
    homeyApi: {
      token: { access_token: 'oauth-secret' },
      'homey-office': { token: 'homey-secret', session: {} },
    },
  });
  t.after(() => {
    removeHomeyHome(home);
  });

  function run(...args) {
    const result = runHomey([...args, '--json'], home, {
      env: { HOMEY_PAT: '', NODE_OPTIONS: '--require=./tests/fixtures/api-cache.js' },
    });

    assertSuccess(result, args.join(' '));
    return JSON.parse(result.stdout);
  }

  function requests() {
    return readFileSync(path.join(home, 'requests'), 'utf8').trim().split('\n');
  }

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
