import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import App from '../../lib/App.js';
import AppFactory from '../../lib/AppFactory.js';
import AppPython from '../../lib/AppPython.js';
import { copyFixtureApp, createManifestApp } from './helpers.mjs';

describe('app manifest characterization', () => {
  for (const fixture of ['node-basic', 'node-compose-esm']) {
    it(`versions and restores a UTF-8 BOM manifest in ${fixture}`, async (t) => {
      const appPath = await copyFixtureApp(t, fixture);
      const { manifestPath, manifest } = App.getSourceManifest({ appPath });
      const original = Buffer.from(`\uFEFF${JSON.stringify(manifest)}\n`);
      await fs.writeFile(manifestPath, original);

      const { undo } = await new App(appPath).version('patch');
      assert.equal(App.getSourceManifest({ appPath }).manifest.version, '1.0.1');

      await undo();
      assert.deepEqual(await fs.readFile(manifestPath), original);
    });
  }

  it('loads the required manifest fields', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const manifest = App.getManifest({ appPath });

    assert.strictEqual(manifest.id, 'com.test.node-basic');
    assert.strictEqual(manifest.version, '1.0.0');
    assert.strictEqual(manifest.compatibility, '>=12.3.0');
    assert.deepStrictEqual(manifest.name, { en: 'Node Basic' });
  });

  it('defaults a manifest without runtime to the Node.js implementation', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');

    assert.ok(AppFactory.getAppInstance(appPath) instanceof App);
  });

  it('selects the Python implementation from the manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');

    assert.ok(AppFactory.getAppInstance(appPath) instanceof AppPython);
  });

  it('selects Python from Compose without creating or changing root output', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');
    const rootPath = path.join(appPath, 'app.json');
    const composePath = path.join(appPath, '.homeycompose');
    await fs.mkdir(composePath);
    await fs.rename(rootPath, path.join(composePath, 'app.json'));

    assert.ok(AppFactory.getAppInstance(appPath) instanceof AppPython);
    await assert.rejects(fs.access(rootPath), { code: 'ENOENT' });

    const stale = JSON.stringify({ ...App.getComposeManifest({ appPath }), runtime: 'nodejs' });
    await fs.writeFile(rootPath, stale);
    assert.ok(AppFactory.getAppInstance(appPath) instanceof AppPython);
    assert.strictEqual(await fs.readFile(rootPath, 'utf8'), stale);
  });

  it('uses the root manifest for a legacy Compose directory without app.json', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));

    assert.ok(AppFactory.getAppInstance(appPath) instanceof AppPython);
  });

  it('reports an invalid Compose source even when the generated manifest is valid', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const sourcePath = path.join(appPath, '.homeycompose', 'app.json');
    const manifest = App.getComposeManifest({ appPath });

    for (const source of ['{', '{}']) {
      await fs.writeFile(sourcePath, source);
      assert.throws(() => {
        return AppFactory.getAppInstance(appPath);
      }, /\.homeycompose/);
    }

    await fs.writeFile(sourcePath, JSON.stringify({ ...manifest, runtime: 'ruby' }));
    assert.throws(() => {
      return AppFactory.getAppInstance(appPath);
    }, /runtime.*must be one of/);
  });

  it('rejects an unsupported runtime', async (t) => {
    const appPath = await createManifestApp(t, { runtime: 'ruby' });

    assert.throws(() => {
      return AppFactory.getAppInstance(appPath);
    }, /runtime.*must be one of \[nodejs, python\]/);
  });

  it('rejects a manifest missing a required CLI field', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const manifestPath = path.join(appPath, 'app.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    delete manifest.compatibility;
    await fs.writeFile(manifestPath, JSON.stringify(manifest));

    assert.throws(() => {
      return App.getManifest({ appPath });
    }, /does not contain the required properties/);
  });

  it('adds path context when the manifest is malformed', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');

    await fs.writeFile(path.join(appPath, 'app.json'), '{');

    assert.throws(
      () => {
        return App.getManifest({ appPath });
      },
      (error) => {
        assert.match(error.message, /Could not find a valid Homey App/);
        assert.match(error.message, /app\.json/);
        return true;
      },
    );
  });

  it('adds path context when app.json is missing', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');

    await fs.rm(path.join(appPath, 'app.json'));

    assert.throws(() => {
      return App.getManifest({ appPath });
    }, /Could not find a valid Homey App/);
  });

  it('detects ESM from package.json and tolerates invalid package JSON', async (t) => {
    const esmPath = await copyFixtureApp(t, 'node-compose-esm');
    const invalidPath = await copyFixtureApp(t, 'node-basic');

    await fs.writeFile(path.join(invalidPath, 'package.json'), '{');

    assert.strictEqual(App.usesModules({ appPath: esmPath }), true);
    assert.strictEqual(App.usesModules({ appPath: invalidPath }), false);
  });
});
