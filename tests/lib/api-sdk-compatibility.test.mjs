import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import {
  getHomeyApiSpecification,
  getHomeyManagerDefinition,
  getHomeyManagerDefinitions,
} from '../../lib/api/ApiCommandDefinition.mjs';
import { buildOperationArgs } from '../../lib/api/ApiCommandParser.mjs';
import { getFilteredSchema } from '../../lib/api/ApiSchemaCommand.mjs';
import { createIsolatedHomeyHome, removeHomeyHome } from '../cli/helpers.mjs';

function operation(manager, id) {
  return getHomeyManagerDefinition(manager).operations.find((entry) => {
    return entry.id === id;
  });
}

test('every public schema operation has a generated command, including Schedules and Portal', () => {
  const { managers } = getFilteredSchema({ specification: getHomeyApiSpecification() });
  const commands = getHomeyManagerDefinitions();
  assert.equal(Object.keys(managers.ManagerSchedules.operations).length, 10);
  assert.equal(Object.keys(managers.ManagerPortal.operations).length, 9);

  for (const [name, manager] of Object.entries(managers)) {
    const definition = commands.find((entry) => {
      return entry.managerName === name;
    });
    assert.ok(definition, name);
    const ids = definition.operations.map((entry) => {
      return entry.id;
    });
    assert.deepEqual(ids.sort(), Object.keys(manager.operations).sort(), name);
  }
});

test('geolocation accepts JSON objects, files and null with the SDK parameter types', async (t) => {
  const setLocation = operation('geolocation', 'setOptionLocation');
  const location = { latitude: 0, longitude: 0 };
  const home = createIsolatedHomeyHome();
  t.after(() => {
    removeHomeyHome(home);
  });
  const file = path.join(home, 'location.json');
  await writeFile(file, JSON.stringify(location));
  for (const value of [JSON.stringify(location), '@' + file]) {
    assert.deepEqual(buildOperationArgs({ value }, setLocation), { value: location });
  }
  assert.deepEqual(buildOperationArgs({ value: 'null' }, setLocation), { value: null });
  for (const value of ['[]', '1', 'true', '"string"']) {
    assert.throws(() => {
      buildOperationArgs({ value }, setLocation);
    }, /Invalid value/);
  }
});

test('legacy weather and Cloud energy commands retain their platform availability', () => {
  assert.equal(operation('weather', 'getWeatherHourly').availability, 'both');
  for (const prefix of ['get', 'set', 'unset']) {
    const interval = operation('energy', prefix + 'OptionElectricityPriceDynamicPreferredInterval');
    assert.equal(interval.availability, 'cloud');
    assert.equal(interval.path, '/option/electricityPriceDynamicPreferredInterval');
  }
});

test('the merged schema preserves nested fields and excludes the unsupported multipart command', () => {
  const { managers } = getHomeyApiSpecification();
  assert.equal(managers.ManagerDevkit.operations.runApp, undefined);
  assert.equal(operation('devkit', 'runApp'), undefined);
  assert.equal(operation('flow', 'createFlow').parameters.flow.properties.name.type, 'string');
  assert.equal(
    operation('logic', 'createVariable').parameters.variable.properties.name.type,
    'string',
  );
});
