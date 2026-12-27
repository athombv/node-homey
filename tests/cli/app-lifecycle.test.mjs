import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { copyFixtureApp } from '../app/helpers.mjs';
import { assertSuccess, createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

describe('CLI app lifecycle fixtures', () => {
  it('builds a Node.js fixture through the CLI', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const homeyHome = createIsolatedHomeyHome();
    t.after(() => {
      return removeHomeyHome(homeyHome);
    });

    const result = runHomey(['app', 'build', '--path', appPath], homeyHome, { timeout: 30000 });

    assertSuccess(result, `homey app build --path ${appPath}`);
    assert.match(result.stdout, /App built successfully/);
    assert.strictEqual(
      await fs.readFile(path.join(appPath, '.homeybuild', 'app.js'), 'utf8'),
      "'use strict';\n\nmodule.exports = class TestApp {};\n",
    );
  });

  it('checks TypeScript configuration in the app selected with --path', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const homeyHome = createIsolatedHomeyHome();
    t.after(() => {
      removeHomeyHome(homeyHome);
    });

    await fs.writeFile(
      path.join(appPath, 'package.json'),
      JSON.stringify({ devDependencies: { typescript: '*' }, scripts: { build: 'node -v' } }),
    );
    await fs.writeFile(
      path.join(appPath, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { outDir: './.homeybuild' } }),
    );
    // Keep the configuration lookup local and avoid downloading a compiler.
    if (process.platform === 'win32') {
      await fs.writeFile(path.join(homeyHome, 'npx.cmd'), '@type tsconfig.json\r\n');
    } else {
      await fs.writeFile(path.join(homeyHome, 'npx'), '#!/bin/sh\ncat tsconfig.json\n', {
        mode: 0o755,
      });
    }

    const result = runHomey(['app', 'validate', '--path', appPath, '--level', 'debug'], homeyHome, {
      env: { PATH: `${homeyHome}${path.delimiter}${process.env.PATH}`, npm_config_offline: 'true' },
    });

    assertSuccess(result, 'homey app validate --path');
    assert.match(result.stdout, /Typescript compilation successful/);
  });

  it('validates a Compose ESM app without a generated manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    await fs.unlink(path.join(appPath, 'app.json'));
    const homeyHome = createIsolatedHomeyHome();
    t.after(() => {
      return removeHomeyHome(homeyHome);
    });

    const result = runHomey(['app', 'validate', '--path', appPath, '--level', 'debug'], homeyHome, {
      timeout: 30000,
    });

    assertSuccess(result, `homey app validate --path ${appPath}`);
    assert.match(result.stdout, /App validated successfully against level `debug`/);

    await assert.rejects(fs.access(path.join(appPath, 'app.json')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(appPath, '.homeybuild')), { code: 'ENOENT' });
  });

  it('replaces malformed root output when Compose supplies the app name through locales', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const homeyHome = createIsolatedHomeyHome();
    t.after(() => {
      removeHomeyHome(homeyHome);
    });

    const sourcePath = path.join(appPath, '.homeycompose', 'app.json');
    const source = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
    delete source.name;
    await fs.writeFile(sourcePath, JSON.stringify(source));
    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized app' } }),
    );
    await fs.writeFile(path.join(appPath, 'app.json'), '{');

    const result = runHomey(['app', 'build', '--path', appPath], homeyHome, { timeout: 30000 });

    assertSuccess(result, 'homey app build');
    const built = await fs.readFile(path.join(appPath, '.homeybuild', 'app.json'), 'utf8');
    assert.strictEqual(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'), built);
    const manifest = JSON.parse(built);
    assert.strictEqual(manifest.esm, true);
    assert.strictEqual(manifest.drivers[0].id, 'fixture');
    assert.strictEqual(manifest.flow.actions[0].id, 'set_fixture');
    assert.strictEqual(manifest.name.en, 'Localized app');
    assert.strictEqual(await fs.readFile(sourcePath, 'utf8'), JSON.stringify(source));
  });

  it('returns a failure exit for an invalid fixture', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const homeyHome = createIsolatedHomeyHome();
    t.after(() => {
      return removeHomeyHome(homeyHome);
    });

    await fs.writeFile(path.join(appPath, 'app.json'), '{');

    const result = runHomey(['app', 'validate', '--path', appPath, '--level', 'debug'], homeyHome, {
      timeout: 30000,
    });

    assert.strictEqual(result.status, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /Could not find a valid Homey App/);
  });
});
