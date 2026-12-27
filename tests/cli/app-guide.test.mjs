import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { copyFixtureApp, createManifestApp, listTree } from '../app/helpers.mjs';
import { assertSuccess, createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

function runGuide(t, appPath) {
  const homeyHome = createIsolatedHomeyHome();
  t.after(() => {
    removeHomeyHome(homeyHome);
  });

  return runHomey(['app', 'guide', '--path', appPath ?? homeyHome], homeyHome);
}

describe('homey app guide', () => {
  it('explains Compose sources without generating files or changing the manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const manifestPath = path.join(appPath, 'app.json');
    const manifest = await fs.readFile(manifestPath, 'utf8');
    const sourcePath = path.join(appPath, '.homeycompose', 'app.json');
    const source = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
    source.name = { en: 'Office Lights', nl: 'Kantoorlampen' };
    source.version = '2.1.0';
    source.platforms = ['local', 'cloud'];
    await fs.writeFile(sourcePath, JSON.stringify(source));
    const files = await listTree(appPath);

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.ok(result.stdout.includes('Office Lights v2.1.0 (`com.test.node-compose-esm`)'));
    assert.match(result.stdout, /Platforms · local, cloud/);
    assert.match(result.stdout, /Homey Apps SDK v3/);
    assert.match(result.stdout, /Edit `\.homeycompose\/app\.json`/);
    assert.match(result.stdout, /driver\.compose\.json/);
    assert.match(result.stdout, /Use `homey app driver create`/);
    assert.match(result.stdout, /regenerates the root `app\.json` while it exists/);
    assert.match(result.stdout, /check imports, scripts and CI.*commit the removal/);
    assert.doesNotMatch(result.stdout, /Warning/);
    assert.match(result.stdout, /homey app validate --level debug/);
    assert.match(result.stdout, /--skip-build.*complete build/);
    assert.match(result.stdout, /homey app version.*homey app publish.*--json/);
    assert.strictEqual(await fs.readFile(manifestPath, 'utf8'), manifest);
    assert.deepStrictEqual(await listTree(appPath), files);
  });

  it('handles a plain app name and an omitted platforms field', async (t) => {
    const appPath = await createManifestApp(t, { name: 'My\nLights', platforms: undefined });

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.ok(result.stdout.includes('My Lights v1.0.0 (`com.test.node-basic`)'));
    assert.doesNotMatch(result.stdout, /Platforms/);
  });

  it('recognizes TypeScript and a root manifest without running the build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const workflows = path.join(appPath, '.github', 'workflows');
    await fs.mkdir(workflows, { recursive: true });
    await fs.writeFile(path.join(workflows, 'homey-app-validate.yml'), '');
    await fs.writeFile(
      path.join(appPath, 'package.json'),
      JSON.stringify({
        devDependencies: { typescript: '*' },
        scripts: { build: 'exit 1' },
      }),
    );

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /TypeScript/);
    assert.match(result.stdout, /homey-app-validate\.yml/);
    assert.match(result.stdout, /Edit the root `app\.json`/);
    assert.doesNotMatch(result.stdout, /\.homeycompose/);
  });

  it('warns that driver creation needs the missing Compose manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /Python apps always rebuild/);
    assert.doesNotMatch(result.stdout, /--skip-build/);
    assert.match(result.stdout, /homey app dependencies --help/);
    assert.match(result.stdout, /Warning.*`\.homeycompose\/app\.json` is missing/);
    assert.match(result.stdout, /Older apps can use the root `app\.json`/);
    assert.match(result.stdout, /`homey app driver create` requires the Compose manifest/);
    assert.doesNotMatch(result.stdout, /Use `homey app driver create`/);
    assert.match(result.stdout, /Use `homey app flow create`/);
    assert.match(result.stdout, /driver\.compose\.json/);
  });

  for (const problem of ['missing', 'invalid']) {
    it(`uses Compose without warnings or writes when the root manifest is ${problem}`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const rootPath = path.join(appPath, 'app.json');
      if (problem === 'missing') {
        await fs.unlink(rootPath);
      } else {
        await fs.writeFile(rootPath, '{');
      }

      const result = runGuide(t, appPath);

      assertSuccess(result, 'app guide');
      assert.match(result.stdout, /Compose ESM v1\.0\.0/);
      assert.doesNotMatch(result.stdout, /Warning|Restore/);
      assert.match(result.stdout, /Builds write `\.homeybuild\/app\.json`/);
      if (problem === 'missing') {
        assert.doesNotMatch(result.stdout, /regenerates the root|commit the removal/);
        await assert.rejects(fs.access(rootPath), { code: 'ENOENT' });
      } else {
        assert.match(result.stdout, /regenerates the root/);
        assert.strictEqual(await fs.readFile(rootPath, 'utf8'), '{');
      }
    });
  }

  it('uses the localized name and runtime from Compose even with stale root output', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const sourcePath = path.join(appPath, '.homeycompose', 'app.json');
    const source = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
    delete source.name;
    source.runtime = 'python';
    await fs.writeFile(sourcePath, JSON.stringify(source));
    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized Lights' } }),
    );

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /Localized Lights v1\.0\.0/);
    assert.match(result.stdout, /Python apps always rebuild/);
    assert.doesNotMatch(result.stdout, /Compose ESM|Node\.js|--skip-build/);
  });

  it('reports an invalid Compose source even with valid root output', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    await fs.writeFile(path.join(appPath, '.homeycompose', 'app.json'), '{');

    const result = runGuide(t, appPath);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /Could not find a valid Homey App.*\.homeycompose/);
    assert.doesNotMatch(result.stdout, /Compose ESM/);
  });

  it('distinguishes a Compose directory missing both manifests from an unrelated directory', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));
    await fs.unlink(path.join(appPath, 'app.json'));

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /Warning.*both .* are missing/);
    assert.doesNotMatch(result.stdout, /No Homey app found/);
  });

  it('shows general guidance outside an app', (t) => {
    const result = runGuide(t);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /homey app create --help/);
    assert.match(result.stdout, /homey app --help/);
  });

  it('reports an invalid manifest instead of guessing the project layout', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await fs.writeFile(path.join(appPath, 'app.json'), '{');

    const result = runGuide(t, appPath);

    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /Could not find a valid Homey App/);
  });
});
