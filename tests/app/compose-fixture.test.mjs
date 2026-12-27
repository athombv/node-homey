import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import App from '../../lib/App.js';
import Translate from '../../lib/app/Translate.js';
import HomeyCompose from '../../lib/HomeyCompose.js';
import Log from '../../lib/Log.js';
import { copyFixtureApp } from './helpers.mjs';

describe('Compose fixture characterization', () => {
  it('assembles the generated manifest without writing files or logging progress', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const locale = path.join(appPath, 'locales', 'en.json');
    const before = await fs.readFile(locale, 'utf8');
    const progress = t.mock.method(Log, 'info');
    await fs.unlink(root);
    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized fixture' }, pairing: 'Welcome' }),
    );

    const manifest = await HomeyCompose.composeManifest(App, appPath);

    assert.equal(progress.mock.callCount(), 0);
    assert.equal(manifest.name.en, 'Localized fixture');
    assert.equal(manifest.esm, true);
    assert.equal(manifest.flow.actions[0].title.nl, 'Stel de fixture in');
    assert.equal(await fs.readFile(locale, 'utf8'), before);
    await assert.rejects(fs.access(root), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(appPath, '.homeybuild')), { code: 'ENOENT' });

    await new App(appPath).build();

    await assert.rejects(fs.access(root), { code: 'ENOENT' });
    const output = await fs.readFile(path.join(appPath, '.homeybuild', 'app.json'), 'utf8');
    assert.equal(output, JSON.stringify(manifest, null, 2));
    assert.deepEqual(JSON.parse(await fs.readFile(locale, 'utf8')), { pairing: 'Welcome' });
    assert.ok(progress.mock.callCount() > 0);
  });

  for (const kind of ['pair', 'repair']) {
    it(`rejects a version bump if a ${kind} template lacks its HTML`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const template = path.join(appPath, '.homeycompose', 'drivers', kind, 'welcome');
      const driver = path.join(appPath, 'drivers', 'fixture');
      await fs.mkdir(template, { recursive: true });
      await fs.writeFile(
        path.join(driver, 'driver.compose.json'),
        JSON.stringify({ [kind]: [{ id: 'start', $template: 'welcome' }] }),
      );

      await assert.rejects(new App(appPath).version('patch'), /index\.html/);

      assert.equal(App.getComposeManifest({ appPath }).version, '1.0.0');
      await assert.rejects(fs.access(path.join(driver, kind)), { code: 'ENOENT' });
    });

    it(`resolves ${kind} options but only generates HTML and assets on build`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const template = path.join(appPath, '.homeycompose', 'drivers', kind, 'welcome');
      const driver = path.join(appPath, 'drivers', 'fixture');
      const output = path.join(driver, kind);
      await fs.mkdir(path.join(template, 'assets'), { recursive: true });
      await fs.writeFile(path.join(template, 'index.html'), '{{assets}}/icon.svg');
      await fs.writeFile(path.join(template, 'assets', 'icon.svg'), '<svg/>');
      await fs.writeFile(
        path.join(driver, 'driver.compose.json'),
        JSON.stringify({
          [kind]: [{ id: 'start', $template: 'welcome' }],
          [`$${kind}Options`]: { start: { title: 'Welcome' } },
        }),
      );

      const manifest = await HomeyCompose.composeManifest(App, appPath);

      assert.deepStrictEqual(manifest.drivers[0][kind], [
        { id: 'start', options: { title: 'Welcome' } },
      ]);
      await assert.rejects(fs.access(output), { code: 'ENOENT' });

      await new App(appPath).version('patch');
      await assert.rejects(fs.access(output), { code: 'ENOENT' });

      const built = await HomeyCompose.buildIfUsed(App, appPath);

      assert.deepStrictEqual(built, { ...manifest, version: '1.0.1' });
      assert.equal(
        await fs.readFile(path.join(output, 'start.html'), 'utf8'),
        'start.assets/icon.svg',
      );
      assert.equal(
        await fs.readFile(path.join(output, 'start.assets', 'icon.svg'), 'utf8'),
        '<svg/>',
      );
    });
  }

  it('updates and restores the source version without generating a root manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const app = new App(appPath);
    await fs.unlink(path.join(appPath, 'app.json'));

    const { undo } = await app.version('patch');
    assert.strictEqual(App.getComposeManifest({ appPath }).version, '1.0.1');
    await assert.rejects(fs.access(path.join(appPath, 'app.json')), { code: 'ENOENT' });

    await undo();
    assert.strictEqual(App.getComposeManifest({ appPath }).version, '1.0.0');
    await assert.rejects(fs.access(path.join(appPath, 'app.json')), { code: 'ENOENT' });
  });

  it('restores the original bytes of both manifests on rollback', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    const original = await fs.readFile(source);
    await fs.writeFile(root, 'old output');

    const manifest = await HomeyCompose.composeManifest(App, appPath);
    assert.equal(await fs.readFile(root, 'utf8'), 'old output');
    const { undo } = await new App(appPath).version('patch');
    assert.deepEqual(JSON.parse(await fs.readFile(root, 'utf8')), {
      ...manifest,
      version: '1.0.1',
    });

    await undo();
    assert.deepEqual(await fs.readFile(source), original);
    assert.equal(await fs.readFile(root, 'utf8'), 'old output');
  });

  it('leaves a root manifest removed after a version bump absent on rollback', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const { undo } = await new App(appPath).version('patch');
    await fs.unlink(root);

    await undo();

    assert.equal(App.getComposeManifest({ appPath }).version, '1.0.0');
    await assert.rejects(fs.access(root), { code: 'ENOENT' });
  });

  it('leaves the original version untouched on a Compose error', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    const before = await fs.readFile(source);
    await fs.unlink(path.join(appPath, 'app.json'));
    await fs.writeFile(path.join(appPath, 'drivers', 'fixture', 'driver.compose.json'), '{');

    await assert.rejects(new App(appPath).version('patch'), /driver\.compose\.json/);
    assert.deepEqual(await fs.readFile(source), before);
  });

  it('preserves edits made while checking Compose inputs for a version bump', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    const edited = JSON.stringify({ ...App.getComposeManifest({ appPath }), version: '2.0.0' });
    t.mock.method(HomeyCompose, 'composeManifest', async () => {
      await fs.writeFile(source, edited);
    });

    await assert.rejects(new App(appPath).version('patch'), /manifest changed/);

    assert.equal(await fs.readFile(source, 'utf8'), edited);
  });

  it('uses the localized name or app ID for translation without generated output', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const manifest = App.getComposeManifest({ appPath });
    delete manifest.name;
    const file = path.join(appPath, '.homeycompose', 'app.json');
    await fs.writeFile(file, JSON.stringify(manifest));
    await fs.unlink(path.join(appPath, 'app.json'));

    const translate = new Translate({ appPath });
    const translated = t.mock.method(translate, '_translateFile', async () => {});
    const options = { file, languages: ['nl'], apiKey: 'fixture' };
    await translate.translateWithOpenAI(options);
    assert.equal(translated.mock.calls[0].arguments[2], manifest.id);

    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized fixture' } }),
    );
    await translate.translateWithOpenAI(options);
    assert.equal(translated.mock.calls[1].arguments[2], 'Localized fixture');
  });

  it('restores formatting quietly when TypeScript reprints an imported manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const built = path.join(appPath, '.homeybuild', 'app.json');
    const warning = t.mock.method(Log, 'warning', () => {});
    t.mock.method(App, 'usesTypeScript', () => true);
    t.mock.method(App, 'transpileToTypescript', async () => {
      const imported = JSON.parse(await fs.readFile(root, 'utf8'));
      await fs.writeFile(built, JSON.stringify(imported, null, 4));
    });

    await new App(appPath).build();

    assert.deepEqual(await fs.readFile(built), await fs.readFile(root));
    assert.equal(warning.mock.callCount(), 0);
  });

  it('refreshes both copies before TypeScript and restores changed build output', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const app = new App(appPath);
    const root = path.join(appPath, 'app.json');
    const built = path.join(appPath, '.homeybuild', 'app.json');
    const stale = JSON.stringify({ version: '0.1.0' });
    const warning = t.mock.method(Log, 'warning', () => {});
    await fs.writeFile(root, stale);
    t.mock.method(App, 'usesTypeScript', () => {
      return true;
    });
    t.mock.method(App, 'transpileToTypescript', async () => {
      assert.equal(JSON.parse(await fs.readFile(built, 'utf8')).version, '1.0.0');
      assert.deepEqual(await fs.readFile(root), await fs.readFile(built));
      await fs.writeFile(built, stale);
    });

    await app.build();
    const validated = await app.validateProject();

    assert.equal(validated.version, '1.0.0');
    assert.equal(JSON.parse(await fs.readFile(built, 'utf8')).version, '1.0.0');
    assert.deepEqual(await fs.readFile(root), await fs.readFile(built));
    assert.match(warning.mock.calls[0].arguments[0], /build.*app\.json.*Compose/);
  });

  for (const link of ['link', 'symlink']) {
    it(`never writes through a root ${link} to the Compose source`, async (t) => {
      if (link === 'symlink' && process.platform === 'win32') {
        return t.skip('Creating symbolic links can require elevation on Windows');
      }

      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const root = path.join(appPath, 'app.json');
      const source = path.join(appPath, '.homeycompose', 'app.json');
      const original = await fs.readFile(source);
      await fs.unlink(root);
      await fs[link](source, root);

      await new App(appPath).build();

      assert.deepEqual(await fs.readFile(source), original);
      const built = App.getManifest({ appPath: path.join(appPath, '.homeybuild') });
      assert.equal(built.drivers[0].id, 'fixture');
    });

    it(`replaces a TypeScript output ${link} without writing through it`, async (t) => {
      if (link === 'symlink' && process.platform === 'win32') {
        return t.skip('Creating symbolic links can require elevation on Windows');
      }

      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const app = new App(appPath);
      const source = path.join(appPath, '.homeycompose', 'app.json');
      const original = await fs.readFile(source);
      const built = path.join(appPath, '.homeybuild', 'app.json');
      t.mock.method(App, 'usesTypeScript', () => {
        return true;
      });
      t.mock.method(App, 'transpileToTypescript', async () => {
        await fs.unlink(built);
        await fs[link](source, built);
      });

      await app.build();
      const validated = await app.validateProject();

      assert.deepEqual(await fs.readFile(source), original);
      assert.ok((await fs.lstat(built)).isFile());
      assert.equal((await fs.stat(built)).nlink, 1);
      assert.deepEqual(JSON.parse(await fs.readFile(built, 'utf8')), validated);
    });
  }

  it('generates the same manifest repeatedly from Compose sources', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');

    const app = new App(appPath);
    const output = path.join(appPath, '.homeybuild', 'app.json');

    await app.build();
    const firstManifestText = await fs.readFile(output, 'utf8');

    await app.build();
    const secondManifestText = await fs.readFile(output, 'utf8');
    const manifest = JSON.parse(secondManifestText);

    assert.strictEqual(secondManifestText, firstManifestText);
    assert.strictEqual(manifest.esm, true);
    assert.deepStrictEqual(manifest.capabilities.alarm_fixture.title, {
      en: 'Fixture Alarm',
      nl: 'Fixturealarm',
    });
    assert.deepStrictEqual(manifest.capabilities.alarm_fixture.titleShort, {
      en: 'Alarm',
      nl: 'Alarm',
    });
    assert.deepStrictEqual(manifest.drivers[0].name, {
      en: 'Fixture Device',
      nl: 'Fixture-apparaat',
    });
    assert.strictEqual(manifest.flow.actions[0].id, 'set_fixture');
    assert.strictEqual(manifest.flow.actions[0].title.nl, 'Stel de fixture in');
  });

  it('writes runtime locales only when a build changes their contents', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const en = path.join(appPath, 'locales', 'en.json');
    const nl = path.join(appPath, 'locales', 'nl.json');
    const before = await fs.readFile(en, 'utf8');
    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized fixture' }, pairing: 'Welcome' }),
    );

    await new App(appPath).version('patch');
    const current = await HomeyCompose.composeManifest(App, appPath);
    assert.equal(current.name.en, 'Localized fixture');
    assert.equal(await fs.readFile(en, 'utf8'), before);

    await HomeyCompose.buildIfUsed(App, appPath);
    assert.deepEqual(JSON.parse(await fs.readFile(en, 'utf8')), { pairing: 'Welcome' });
    await assert.rejects(fs.access(nl), { code: 'ENOENT' });

    const formatted = '{"pairing":"Welcome"}\n';
    await fs.writeFile(en, formatted);
    await HomeyCompose.buildIfUsed(App, appPath);
    assert.equal(await fs.readFile(en, 'utf8'), formatted);
  });

  it('assembles legacy Compose projects without overwriting their source manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    await fs.rename(path.join(appPath, '.homeycompose', 'app.json'), root);
    const before = await fs.readFile(root, 'utf8');

    const manifest = await HomeyCompose.composeManifest(App, appPath);

    assert.equal(manifest.drivers[0].name.nl, 'Fixture-apparaat');
    assert.equal(manifest._comment, undefined);

    await new App(appPath).build();

    assert.deepStrictEqual(
      App.getManifest({ appPath: path.join(appPath, '.homeybuild') }),
      manifest,
    );
    assert.equal(await fs.readFile(root, 'utf8'), before);
  });

  it('does not change a non-Compose app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const before = await fs.readFile(path.join(appPath, 'app.json'), 'utf8');

    const manifest = await HomeyCompose.composeManifest(App, appPath);
    await HomeyCompose.buildIfUsed(App, appPath);

    assert.deepStrictEqual(manifest, JSON.parse(before));
    assert.strictEqual(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'), before);
  });
});
