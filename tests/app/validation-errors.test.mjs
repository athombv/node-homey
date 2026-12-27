import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import fse from 'fs-extra';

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
      path: capability.path,
      sourcePath: 'capabilities[2]',
      sourceFile: 'drivers/fixture/driver.compose.json',
    },
    { ...version, sourceFile: '.homeycompose/app.json', sourcePath: 'version' },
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
  assert.equal(error.sourcePath, undefined);
});

test('keeps the full path in a plain app manifest', async (t) => {
  const appPath = await copyFixtureApp(t, 'node-basic');

  const [error] = validationErrors({ diagnostics: [capability] }, appPath);

  assert.equal(error.sourceFile, 'app.json');
  assert.equal(error.sourcePath, capability.path);
  assert.equal(error.path, capability.path);
});

test('uses the original message for errors without structured diagnostics', () => {
  const errors = validationErrors(new Error('Invalid image dimensions'), '/unused');

  assert.deepEqual(errors, [{ code: 'VALIDATION_FAILED', message: 'Invalid image dimensions' }]);
});

test('reads each driver once per report and refreshes it for the next validation', async (t) => {
  const appPath = await copyFixtureApp(t, 'node-compose-esm');
  const driver = path.join(appPath, 'drivers', 'fixture', 'driver.compose.json');
  const reads = t.mock.method(fse, 'readJsonSync');
  const error = { diagnostics: [capability, capability] };

  const first = validationErrors(error, appPath);

  assert.equal(reads.mock.callCount(), 1);
  assert.equal(first[1].sourcePath, 'capabilities[2]');

  await fs.writeFile(driver, JSON.stringify({ $extends: 'light' }));
  const second = validationErrors(error, appPath);

  assert.equal(reads.mock.callCount(), 2);
  assert.equal(second[0].sourceFile, undefined);
});
