import assert from 'node:assert/strict';
import { test } from 'node:test';

import { copyFixtureApp } from '../app/helpers.mjs';
import { createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

const session = new URL('../fixtures/app-session.mjs', import.meta.url);

async function runSession(t, fixture, args, scenario) {
  const appPath = await copyFixtureApp(t, fixture);
  const home = createIsolatedHomeyHome();
  t.after(() => {
    removeHomeyHome(home);
  });

  return runHomey(['app', ...args, '--path', appPath], home, {
    timeout: 30000,
    env: {
      NODE_OPTIONS: `--import=${session.href}`,
      HOMEY_TEST_SESSION: scenario,
      HOMEY_APP_RUNNER_ID: 'test',
      HOMEY_APP_RUNNER_ID_PYTHON: 'test',
      TMPDIR: home,
    },
  });
}

for (const fixture of ['node-basic', 'python-basic']) {
  for (const command of [['install'], ['run', '--remote']]) {
    test(`${fixture} ${command.join(' ')} reports failed installs`, async (t) => {
      const result = await runSession(t, fixture, command, 'install');

      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /Installation refused/);
      assert.doesNotMatch(result.stdout, /successfully installed/);
    });
  }

  test(`${fixture} reports a nonzero Docker runner status after cleanup`, async (t) => {
    const result = await runSession(t, fixture, ['run'], 'exit');

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Uninstalled/);
    assert.match(result.stdout, /App runner exited with code 42/);
  });
}

test('a runner startup crash fails even before Homey forwards any events', async (t) => {
  const result = await runSession(t, 'node-basic', ['run'], 'crash');

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Runner crashed/);
  assert.match(result.stdout, /Uninstalled/);
  assert.doesNotMatch(result.stderr, /UnhandledPromiseRejection/);
});

test('a startup crash replies to queued events and image requests before cleanup', async (t) => {
  const result = await runSession(t, 'node-basic', ['run'], 'queued-crash');

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /event reply: Runner crashed/);
  assert.match(result.stdout, /getImage reply: Runner crashed/);
  assert.match(result.stdout, /Uninstalled/);
});

test('Ctrl+C stays successful when stopping the container returns a nonzero status', async (t) => {
  const result = await runSession(t, 'node-basic', ['run'], 'interrupt');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Uninstalled/);
});
