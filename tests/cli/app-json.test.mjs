import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { copyFixtureApp, createManifestApp } from '../app/helpers.mjs';
import { createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

const publishFixture = fileURLToPath(new URL('../fixtures/app-publish.js', import.meta.url));

function initGit(appPath) {
  function git(...args) {
    return execFileSync('git', args, { cwd: appPath, encoding: 'utf8' }).trim();
  }

  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-qm', 'Initial version');
  return git;
}

function runApp(t, appPath, args, env = {}) {
  const homeyHome = createIsolatedHomeyHome({ athomMessageCached: 'Startup notice' });
  t.after(() => {
    return removeHomeyHome(homeyHome);
  });

  return runHomey(['app', ...args, '--path', appPath], homeyHome, {
    timeout: 30000,
    env: { HOMEY_SKIP_STARTUP_NOTIFIERS: '0', ...env },
  });
}

describe('app command JSON output', () => {
  it('validates current Compose sources without replacing the saved build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const build = path.join(appPath, '.homeybuild');
    await fs.unlink(root);
    await fs.mkdir(build);
    await fs.writeFile(path.join(build, 'app.json'), 'previous build');

    const result = runApp(t, appPath, ['validate', '--level', 'debug', '--json']);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { valid: true, level: 'debug', errors: [] });
    assert.match(result.stderr, /Validating app/);
    await assert.rejects(fs.access(root), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(build, 'app.json'), 'utf8'), 'previous build');
  });

  it('returns a failure status and a JSON report for the default publish check', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');

    const result = runApp(t, appPath, ['validate', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.valid, false);
    assert.equal(report.level, 'publish');
    assert.equal(report.errors.length, 1);
    assert.match(report.errors[0].message, /drivers.fixture.*images/);
    assert.match(report.errors[0].code, /^[A-Z_]+$/);
  });

  for (const sourceFile of [
    '.homeycompose/app.json',
    'drivers/fixture/driver.compose.json',
    'drivers/fixture/driver.settings.compose.json',
    'drivers/fixture/driver.flow.compose.json',
    'drivers/fixture/driver.firmware.compose.json',
  ]) {
    it(`identifies malformed ${sourceFile} before validation`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      await fs.writeFile(path.join(appPath, sourceFile), '{');

      const result = runApp(t, appPath, ['validate', '--level', 'verified', '--json']);

      assert.equal(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.valid, false);
      assert.equal(report.level, 'verified');
      assert.equal(report.errors[0].sourceFile, sourceFile);
      assert.equal(report.errors[0].code, 'INVALID_MANIFEST');
    });
  }

  it('rejects invalid levels before preparing the app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    await fs.unlink(root);

    const result = runApp(t, appPath, ['validate', '--json', '--level', 'preview']);

    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.valid, false);
    assert.match(report.errors[0].message, /debug, publish or verified/);
    assert.equal(result.stderr, '');
  });

  it('reports both manifest and source paths for an invalid capability', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const sourceFile = 'drivers/fixture/driver.compose.json';
    const file = path.join(appPath, sourceFile);
    const driver = JSON.parse(await fs.readFile(file, 'utf8'));
    driver.capabilities.push('invalid_test');
    await fs.writeFile(file, JSON.stringify(driver));

    const result = runApp(t, appPath, ['validate', '--level', 'debug', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const { errors } = JSON.parse(result.stdout);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /invalid_test/);
    assert.equal(errors[0].code, 'INVALID_CAPABILITY');
    assert.equal(errors[0].path, 'drivers[0].capabilities[1]');
    assert.equal(errors[0].sourceFile, sourceFile);
    assert.equal(errors[0].sourcePath, 'capabilities[1]');
  });

  it('distinguishes unexpected keys on the same driver in both paths', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const sourceFile = 'drivers/fixture/driver.compose.json';
    const file = path.join(appPath, sourceFile);
    const driver = JSON.parse(await fs.readFile(file, 'utf8'));
    driver.images = { small: '/small.png', large: '/large.png', larg: 'typo', 'a.b': 'extra' };
    await fs.writeFile(file, JSON.stringify(driver));

    const result = runApp(t, appPath, ['validate', '--level', 'debug', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const { errors } = JSON.parse(result.stdout);
    assert.equal(errors.length, 2);
    for (const [index, sourcePath] of ['images.larg', 'images["a.b"]'].entries()) {
      assert.equal(errors[index].code, 'MANIFEST_SCHEMA');
      assert.equal(errors[index].path, `drivers[0].${sourcePath}`);
      assert.equal(errors[index].sourceFile, sourceFile);
      assert.equal(errors[index].sourcePath, sourcePath);
    }
  });

  it('reports all missing discovery properties without preparing an incomplete app', async (t) => {
    const appPath = await createManifestApp(t, { version: undefined, compatibility: undefined });

    const result = runApp(t, appPath, ['validate', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const { errors } = JSON.parse(result.stdout);
    assert.deepEqual(
      errors,
      ['version', 'compatibility'].map((field) => {
        return {
          code: 'REQUIRED_PROPERTY',
          message: `Missing required property '${field}'.`,
          path: field,
          sourceFile: 'app.json',
          sourcePath: field,
        };
      }),
    );
    assert.equal(result.stderr, '');
  });

  it('never identifies a temporary manifest as editable', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await fs.appendFile(path.join(appPath, '.homeyignore'), '\n/app.json\n');

    const result = runApp(t, appPath, ['validate', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const [error] = JSON.parse(result.stdout).errors;
    assert.match(error.message, /app\.json/);
    assert.equal(error.sourceFile, undefined);
    assert.equal(error.sourcePath, undefined);
  });

  it('prints the assembled manifest without creating root output or replacing a build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const root = path.join(appPath, 'app.json');
    const build = path.join(appPath, '.homeybuild');
    await fs.unlink(root);
    await fs.mkdir(build);
    await fs.writeFile(path.join(build, 'app.json'), 'previous build');

    const result = runApp(t, appPath, ['manifest', '--json']);

    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.equal(manifest.id, 'com.test.node-compose-esm');
    assert.equal(manifest.drivers[0].name.nl, 'Fixture-apparaat');
    assert.equal(manifest.flow.actions[0].id, 'set_fixture');
    assert.equal(result.stderr, '');
    await assert.rejects(fs.access(root), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(build, 'app.json'), 'utf8'), 'previous build');
  });

  it('uses the Python runtime even when project tooling uses ES modules', async (t) => {
    const appPath = await copyFixtureApp(t, 'python-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));
    await fs.rename(
      path.join(appPath, 'app.json'),
      path.join(appPath, '.homeycompose', 'app.json'),
    );
    await fs.writeFile(path.join(appPath, 'package.json'), '{"type":"module"}');

    const result = runApp(t, appPath, ['manifest', '--json']);

    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.equal(manifest.runtime, 'python');
    assert.equal(manifest.esm, undefined);
  });

  it('prints a plain app manifest with or without --json', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const expected = JSON.parse(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'));

    for (const args of [['manifest'], ['manifest', '--json']]) {
      const result = runApp(t, appPath, args, { HOMEY_SKIP_STARTUP_NOTIFIERS: '1' });

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), expected);
    }
  });

  it('reports a Compose error instead of returning stale root output', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const driver = path.join(appPath, 'drivers', 'fixture', 'driver.compose.json');
    await fs.writeFile(driver, '{');

    const result = runApp(t, appPath, ['manifest', '--json']);

    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /driver\.compose\.json/);
  });

  it('reports the actual Compose version change and keeps progress off stdout', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    const manifest = JSON.parse(await fs.readFile(source, 'utf8'));
    delete manifest.name;
    await fs.writeFile(source, JSON.stringify(manifest));
    await fs.writeFile(
      path.join(appPath, '.homeycompose', 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Localized app' } }),
    );

    const root = path.join(appPath, 'app.json');
    const stale = JSON.parse(await fs.readFile(root, 'utf8'));
    await fs.writeFile(root, JSON.stringify({ ...stale, version: '0.1.0' }));

    const result = runApp(t, appPath, ['version', 'minor', '--changelog', 'New feature', '--json']);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      id: 'com.test.node-compose-esm',
      previousVersion: '1.0.0',
      version: '1.1.0',
    });
    assert.equal(JSON.parse(await fs.readFile(source, 'utf8')).version, '1.1.0');
    const generated = JSON.parse(await fs.readFile(root, 'utf8'));
    assert.equal(generated.version, '1.1.0');
    assert.equal(generated.name.en, 'Localized app');
    assert.equal(generated.drivers[0].id, 'fixture');
    assert.doesNotMatch(result.stderr, /Added FlowCard/);
    assert.match(result.stderr, /Updated changelog/);
    const changes = JSON.parse(
      await fs.readFile(path.join(appPath, '.homeychangelog.json'), 'utf8'),
    );
    assert.equal(changes['1.1.0'].en, 'New feature');
  });

  for (const version of ['1.0.1-beta.0', '1.0.1-rc.1+build.2']) {
    it(`rejects ${version} before updating Compose files or Git`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const git = initGit(appPath);
      const head = git('rev-parse', 'HEAD');

      const result = runApp(t, appPath, [
        'version',
        version,
        '--json',
        '--commit',
        '--changelog',
        'Fix pairing',
      ]);

      assert.equal(result.status, 1);
      assert.match(JSON.parse(result.stdout).error, /without a prerelease suffix/);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(git('status', '--porcelain'), '');
      assert.equal(git('tag'), '');
    });
  }

  it('keeps accepting release versions with build metadata and writes the normalized version', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');

    const result = runApp(t, appPath, ['version', '1.0.1+build.2', '--json']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).version, '1.0.1');
    const manifest = JSON.parse(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'));
    assert.equal(manifest.version, '1.0.1');
  });

  it('leaves the manifest and changelog untouched when a version cannot be incremented', async (t) => {
    const appPath = await createManifestApp(t, { version: 'bad' });
    const manifest = path.join(appPath, 'app.json');
    const changelog = path.join(appPath, '.homeychangelog.json');
    const before = await Promise.all([fs.readFile(manifest), fs.readFile(changelog)]);

    const result = runApp(t, appPath, ['version', 'patch', '--changelog', 'Fix pairing', '--json']);

    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Cannot increment.*bad/);
    const after = await Promise.all([fs.readFile(manifest), fs.readFile(changelog)]);
    assert.deepEqual(after, before);
  });

  for (const root of ['tracked', 'ignored', 'missing', 'untracked']) {
    it(`commits and tags Compose versions when the generated manifest is ${root}`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      if (root === 'missing') {
        await fs.unlink(path.join(appPath, 'app.json'));
      }
      if (root === 'ignored') {
        await fs.appendFile(path.join(appPath, '.gitignore'), '\n/app.json\n');
      }

      const git = initGit(appPath);
      if (root === 'untracked') {
        git('rm', '--cached', 'app.json');
        git('commit', '-qm', 'Stop tracking generated manifest');
      }

      const result = runApp(t, appPath, [
        'version',
        'patch',
        '--commit',
        '--changelog',
        'New release',
        '--json',
      ]);

      assert.equal(result.status, 0, result.stdout);
      assert.equal(JSON.parse(result.stdout).version, '1.0.1');
      assert.equal(git('tag', '--points-at', 'HEAD'), 'v1.0.1');
      assert.equal(git('tag', '-l', '--format=%(contents:subject)', 'v1.0.1'), 'New release');
      const committed = git('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n');
      const expected = ['.homeychangelog.json', '.homeycompose/app.json'];
      if (root === 'tracked') expected.push('app.json');
      assert.deepEqual(committed, expected);
      const rootPath = path.join(appPath, 'app.json');
      if (root === 'missing') {
        await assert.rejects(fs.access(rootPath), { code: 'ENOENT' });
      } else {
        assert.equal(JSON.parse(await fs.readFile(rootPath, 'utf8')).version, '1.0.1');
      }
      assert.equal(git('status', '--porcelain'), root === 'untracked' ? '?? app.json' : '');
      await assert.rejects(fs.access(path.join(appPath, 'locales', 'nl.json')), { code: 'ENOENT' });
    });
  }

  for (const state of ['staged', 'unstaged']) {
    it(`rejects version --commit before editing when root removal is ${state}`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-compose-esm');
      const git = initGit(appPath);
      const before = git('rev-parse', 'HEAD');
      await fs.unlink(path.join(appPath, 'app.json'));
      if (state === 'staged') git('add', 'app.json');
      const status = git('status', '--porcelain');

      const result = runApp(t, appPath, ['version', 'patch', '--commit', '--json']);

      assert.equal(result.status, 1);
      assert.match(JSON.parse(result.stdout).error, /removal of app\.json/);
      assert.equal(git('rev-parse', 'HEAD'), before);
      assert.equal(git('status', '--porcelain'), status);
    });
  }

  it('keeps unrelated edits out of a Compose version commit and refuses to tag them', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    await fs.unlink(path.join(appPath, 'app.json'));
    const git = initGit(appPath);
    await fs.appendFile(path.join(appPath, 'locales', 'en.json'), '\n');
    git('add', 'locales/en.json');

    const result = runApp(t, appPath, ['version', 'patch', '--commit', '--json']);

    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Committed.*could not create tag/);
    assert.equal(git('diff', '--name-only', 'HEAD~1', 'HEAD'), '.homeycompose/app.json');
    assert.equal(git('diff', '--cached', '--name-only'), 'locales/en.json');
    assert.equal(git('tag', '--points-at', 'HEAD'), '');
  });

  it('creates a tag without requiring a changelog for --commit', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const git = initGit(appPath);

    const result = runApp(t, appPath, ['version', 'patch', '--commit', '--json']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).version, '1.0.1');
    assert.equal(git('tag', '--points-at', 'HEAD'), 'v1.0.1');
  });

  it('reports the completed commit and failed tag when the tag already exists', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const git = initGit(appPath);
    git('tag', 'v1.0.1');

    const result = runApp(t, appPath, ['version', 'patch', '--commit', '--json']);

    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /Committed.*could not create.*v1\.0\.1/);
    assert.equal(git('log', '-1', '--format=%s'), 'Bump version to v1.0.1');
    assert.equal(git('tag', '--points-at', 'HEAD'), '');
  });

  it('retains the ordinary version output without --json', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const result = runApp(t, appPath, ['version', 'patch']);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /Startup/);
    assert.match(result.stdout, /Updated app.json version to .*1\.0\.1/);
  });

  it('reports a late failure without also emitting version success', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const result = runApp(t, appPath, ['version', 'patch', '--commit', '--json=true']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Updated app.json version/);
    assert.deepEqual(JSON.parse(result.stdout), {
      error: 'A git executable or repository was not found, could not commit version bump',
    });
  });

  it('returns the Developer Tools build URL after a successful headless upload', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const result = runApp(t, appPath, ['publish', '--json'], {
      HOMEY_HEADLESS: '1',
      NODE_OPTIONS: `--require="${publishFixture}"`,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      id: 'com.test.node-basic',
      version: '1.0.0',
      buildId: 'build-123',
      url: 'https://tools.developer.homey.app/apps/app/com.test.node-basic/build/build-123',
    });
    assert.match(result.stderr, /successfully uploaded/);
    assert.doesNotMatch(result.stderr, /not-a|fixture-token|private-upload/);
  });

  it('keeps TypeScript compiler diagnostics on stderr when publishing JSON', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    await fs.unlink(path.join(appPath, 'app.json'));
    await fs.writeFile(
      path.join(appPath, 'package.json'),
      JSON.stringify({
        devDependencies: { typescript: '*' },
        scripts: { build: 'node build.cjs' },
      }),
    );
    await fs.writeFile(
      path.join(appPath, 'build.cjs'),
      `require('./.homeybuild/app.json');
console.log("error TS2307: Cannot find module './app.json'");
process.exitCode = 1;`,
    );
    // Keep the configuration lookup local without downloading a compiler.
    const config = JSON.stringify({ compilerOptions: { outDir: './.homeybuild' } });
    if (process.platform === 'win32') {
      await fs.writeFile(path.join(appPath, 'npx.cmd'), `@echo ${config}\r\n`);
    } else {
      await fs.writeFile(path.join(appPath, 'npx'), `#!/bin/sh\necho '${config}'\n`, {
        mode: 0o755,
      });
    }

    const result = runApp(t, appPath, ['publish', '--json'], {
      HOMEY_HEADLESS: '1',
      NODE_OPTIONS: `--require="${publishFixture}"`,
      PATH: `${appPath}${path.delimiter}${process.env.PATH}`,
      npm_config_offline: 'true',
    });

    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { error: 'Typescript compilation failed.' });
    assert.match(result.stderr, /TS2307.*app\.json/);
  });

  it('reports an upload failure as a single error with a nonzero exit', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const result = runApp(t, appPath, ['publish', '--json'], {
      HOMEY_HEADLESS: '1',
      NODE_OPTIONS: `--require="${publishFixture}"`,
      HOMEY_TEST_UPLOAD_FAILURE: '1',
    });

    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout), { error: 'Upload failed' });
    assert.doesNotMatch(result.stderr, /successfully uploaded/);
  });

  it('does not silently approve publishing when stdin is not a terminal', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const result = runApp(t, appPath, ['publish', '--json'], { HOMEY_HEADLESS: '0' });
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /HOMEY_HEADLESS=1/);
  });
});
