import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { validationErrors } from '../../lib/app/validationErrors.mjs';
import { copyFixtureApp } from './helpers.mjs';

const capability = {
  code: 'INVALID_CAPABILITY',
  message: 'Unexpected capability',
  path: 'drivers[0].capabilities[2]',
  driverId: 'fixture',
};

test('maps each known field to its Compose source without parsing the message', async (t) => {
  const appPath = await copyFixtureApp(t, 'node-compose-esm');
  const version = { code: 'INVALID_VERSION', path: 'version', message: 'Invalid version' };
  const flow = { code: 'MANIFEST_SCHEMA', path: 'flow.actions[1]', message: 'Invalid action' };

  const errors = validationErrors({ diagnostics: [capability, version, flow] }, appPath);

  assert.deepEqual(errors, [
    {
      code: capability.code,
      message: capability.message,
      path: 'capabilities[2]',
      sourceFile: 'drivers/fixture/driver.compose.json',
    },
    { ...version, sourceFile: '.homeycompose/app.json' },
    flow,
  ]);
});

test('keeps the manifest path when the driver inherits its capabilities', async (t) => {
  const appPath = await copyFixtureApp(t, 'node-compose-esm');
  const driver = path.join(appPath, 'drivers', 'fixture', 'driver.compose.json');
  await fs.writeFile(driver, JSON.stringify({ $extends: 'light' }));

  const [error] = validationErrors({ diagnostics: [capability] }, appPath);

  assert.equal(error.path, capability.path);
  assert.equal(error.sourceFile, undefined);
});

test('keeps the full path in a plain app manifest', async (t) => {
  const appPath = await copyFixtureApp(t, 'node-basic');

  const [error] = validationErrors({ diagnostics: [capability] }, appPath);

  assert.equal(error.sourceFile, 'app.json');
  assert.equal(error.path, capability.path);
});
