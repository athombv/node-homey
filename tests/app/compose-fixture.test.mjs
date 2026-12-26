import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import App from '../../lib/App.js';
import Translate from '../../lib/app/Translate.js';
import HomeyCompose from '../../lib/HomeyCompose.js';
import { copyFixtureApp } from './helpers.mjs';

describe('Compose fixture characterization', () => {
  it('updates and restores the source version and regenerates the root manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const app = new App(appPath);
    await fs.unlink(path.join(appPath, 'app.json'));

    const { undo } = await app.version('patch');
    assert.strictEqual(App.getComposeManifest({ appPath }).version, '1.0.1');
    assert.strictEqual(App.getManifest({ appPath }).version, '1.0.1');

    await undo();
    assert.strictEqual(App.getComposeManifest({ appPath }).version, '1.0.0');
    assert.strictEqual(App.getManifest({ appPath }).version, '1.0.0');
  });

  it('restores the original source bytes when version regeneration fails', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    const before = await fs.readFile(source);
    await fs.unlink(path.join(appPath, 'app.json'));
    await fs.writeFile(path.join(appPath, 'drivers', 'fixture', 'driver.compose.json'), '{');

    await assert.rejects(new App(appPath).version('patch'), /driver\.compose\.json/);
    assert.deepEqual(await fs.readFile(source), before);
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

  it('generates the same manifest repeatedly from Compose sources', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');

    await HomeyCompose.buildIfUsed(App, appPath);
    const firstManifestText = await fs.readFile(path.join(appPath, 'app.json'), 'utf8');

    await HomeyCompose.buildIfUsed(App, appPath);
    const secondManifestText = await fs.readFile(path.join(appPath, 'app.json'), 'utf8');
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
    assert.equal(App.getManifest({ appPath }).name.en, 'Localized fixture');
    assert.equal(await fs.readFile(en, 'utf8'), before);

    await HomeyCompose.buildIfUsed(App, appPath);
    assert.deepEqual(JSON.parse(await fs.readFile(en, 'utf8')), { pairing: 'Welcome' });
    await assert.rejects(fs.access(nl), { code: 'ENOENT' });

    const formatted = '{"pairing":"Welcome"}\n';
    await fs.writeFile(en, formatted);
    await HomeyCompose.buildIfUsed(App, appPath);
    assert.equal(await fs.readFile(en, 'utf8'), formatted);
  });

  it('does not change a non-Compose app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const before = await fs.readFile(path.join(appPath, 'app.json'), 'utf8');

    await HomeyCompose.buildIfUsed(App, appPath);

    assert.strictEqual(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'), before);
  });
});
