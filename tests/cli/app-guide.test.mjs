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
    assert.ok(result.stdout.startsWith('# Office Lights v2.1.0 (`com.test.node-compose-esm`)'));
    assert.match(result.stdout, /Node\.js · SDK v3 · local, cloud · CLI \d/);
    assert.match(result.stdout, /\.homeycompose\/app\.json/);
    assert.match(result.stdout, /driver\.compose\.json/);
    assert.match(result.stdout, /\.homeycompose\/flow\//);
    assert.match(result.stdout, /locales.*driver views/);

    const [project, commands] = result.stdout.split(/^## .*app root$/im);
    assert.match(project, /overwrite.*`app\.json`/i);
    assert.match(project, /manual edits/i);
    assert.match(commands, /homey app manifest --json/);
    assert.match(commands, /homey app validate --level debug/);
    assert.match(commands, /homey app --help/);

    assert.match(result.stdout, /^## Optional migration .*`app\.json`/m);
    assert.match(result.stdout, /homey app build/);
    assert.strictEqual(await fs.readFile(manifestPath, 'utf8'), manifest);
    assert.deepStrictEqual(await listTree(appPath), files);
  });

  it('only points to the validation workflow when present in the inspected app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const workflow = '.github/workflows/homey-app-validate.yml';
    const workflowPath = path.join(appPath, workflow);

    const before = runGuide(t, appPath);

    assertSuccess(before, 'app guide');
    assert.ok(!before.stdout.includes(workflow));

    await fs.mkdir(path.dirname(workflowPath), { recursive: true });
    await fs.writeFile(workflowPath, '');

    const after = runGuide(t, appPath);

    assertSuccess(after, 'app guide');
    assert.ok(after.stdout.includes(workflow));
    assert.doesNotMatch(after.stdout, /--level verified/);
  });

  it('handles a plain app name and an omitted platforms field', async (t) => {
    const appPath = await createManifestApp(t, { name: 'My\nLights', platforms: undefined });

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.ok(result.stdout.includes('My Lights v1.0.0 (`com.test.node-basic`)'));
    assert.match(result.stdout, /Node\.js · SDK v3 · CLI \d/);
    assert.doesNotMatch(result.stdout, /Optional migration|overwrite/i);
  });

  it('recognizes TypeScript and a root manifest without running the build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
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
    assert.match(result.stdout, /npm run build/);
    assert.match(result.stdout, /Edit the root `app\.json`/);
    assert.doesNotMatch(result.stdout, /\.homeycompose/);
  });

  it('warns that driver creation needs the missing Compose manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /always rebuild/);
    assert.doesNotMatch(result.stdout, /Optional migration|overwrite/i);
    assert.match(result.stdout, /homey app dependencies --help/);
    assert.match(result.stdout, /Warning.*`\.homeycompose\/app\.json` is missing/);
    assert.match(result.stdout, /Edit the root `app\.json`/);
    assert.match(result.stdout, /homey app driver create/);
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
      assert.doesNotMatch(result.stdout, /Warning/);
      assert.match(result.stdout, /\.homeybuild\/app\.json/);
      if (problem === 'missing') {
        assert.doesNotMatch(result.stdout, /Optional migration|overwrite|delete the root/i);
        await assert.rejects(fs.access(rootPath), { code: 'ENOENT' });
      } else {
        assert.match(result.stdout, /Optional migration/);
        assert.strictEqual(await fs.readFile(rootPath, 'utf8'), '{');
      }
    });
  }

  it('does not suggest deleting a linked root manifest', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const rootPath = path.join(appPath, 'app.json');
    await fs.unlink(rootPath);
    await fs.link(path.join(appPath, '.homeycompose', 'app.json'), rootPath);

    const result = runGuide(t, appPath);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /Edit `\.homeycompose\/app\.json`/);
    assert.doesNotMatch(result.stdout, /Optional migration|overwrite|delete the root/i);
  });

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
    assert.match(result.stdout, /Python · SDK v3/);
    assert.doesNotMatch(result.stdout, /Compose ESM|Node\.js/);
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
    assert.doesNotMatch(result.stdout, /No Homey app found|homey app validate|Optional migration/);
  });

  it('only suggests finding or creating an app outside a project', (t) => {
    const result = runGuide(t);

    assertSuccess(result, 'app guide');
    assert.match(result.stdout, /homey app create --help/);
    assert.match(result.stdout, /homey app guide --path/);
    assert.doesNotMatch(result.stdout, /homey app validate|Optional migration/);
  });

  it('reports an invalid manifest instead of guessing the project layout', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await fs.writeFile(path.join(appPath, 'app.json'), '{');

    const result = runGuide(t, appPath);

    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /Could not find a valid Homey App/);
  });
});
