import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import App from '../../lib/App.js';
import AppFactory from '../../lib/AppFactory.js';
import DockerHelper from '../../lib/DockerHelper.js';
import { withTemporaryBuild } from '../../lib/app/temporaryBuild.js';
import { createFakeHomey } from './fakes.mjs';
import { copyFixtureApp, createManifestApp, extractArchive, listTree } from './helpers.mjs';

describe('reusing a Node.js build', () => {
  it('installs the validated files after the source version changes', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();
    await app.version('patch');
    await fs.writeFile(path.join(appPath, 'app.js'), 'throw new Error("not built");');

    const { homey, calls } = createFakeHomey();
    const next = AppFactory.getAppInstance(appPath);
    await next.install({ homey, skipBuild: true });

    const archive = await extractArchive(t, calls.runApp[0].app);
    assert.equal(App.getManifest({ appPath: archive }).version, '1.0.0');
    assert.equal(App.getManifest({ appPath }).version, '1.0.1');
    assert.match(await fs.readFile(path.join(archive, 'app.js'), 'utf8'), /class TestApp/);
    const files = await listTree(archive);
    assert.ok(files.includes('node_modules/.gitkeep'));
    assert.ok(!files.includes('env.json'));
    assert.ok(!files.includes('ignored.txt'));
    assert.ok(!files.includes('AGENTS.md'));
    assert.ok(
      !files.some((file) => {
        return file.startsWith('.homey');
      }),
    );
  });

  it('isolates the validated Docker build while another command replaces it', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const dependency = path.join('node_modules', 'example.js');
    await fs.writeFile(path.join(appPath, dependency), 'original');
    await app.build();
    await app.version('patch');

    const other = new App(appPath);
    const copy = DockerHelper.copyRunnerBuild;
    let runnerPath;
    t.mock.method(DockerHelper, 'copyRunnerBuild', async (source, destination) => {
      await assert.rejects(other.build(), /Another command is using/);
      await copy(source, destination);
      runnerPath = destination;
    });

    const stop = new Error('stop before starting the runner');
    const { homey } = createFakeHomey({
      devkit: {
        async installApp({ manifest }) {
          assert.equal(manifest.version, '1.0.0');

          await fs.writeFile(path.join(runnerPath, dependency), 'runner change');
          assert.equal(
            await fs.readFile(path.join(app._homeyBuildPath, dependency), 'utf8'),
            'original',
          );

          await other.build();

          assert.equal(App.getManifest({ appPath: app._homeyBuildPath }).version, '1.0.1');
          assert.deepEqual(App.getManifest({ appPath: runnerPath }), manifest);
          assert.equal(
            await fs.readFile(path.join(runnerPath, dependency), 'utf8'),
            'runner change',
          );
          await assert.rejects(fs.access(path.join(runnerPath, 'env.json')), { code: 'ENOENT' });
          throw stop;
        },
      },
    });
    t.mock.method(DockerHelper, 'ensureDocker', async () => {
      return {};
    });

    await assert.rejects(app.runDocker({ homey, skipBuild: true }), stop);

    await assert.rejects(fs.access(path.dirname(runnerPath)), { code: 'ENOENT' });
  });

  it('keeps sessions out of later builds when the temp directory is in the app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();

    for (const relativePath of ['tmp', '.homeybuild', '.homeybuild/tmp']) {
      const tmp = path.join(appPath, relativePath);
      await fs.mkdir(tmp, { recursive: true });
      const tempDirectory = t.mock.method(os, 'tmpdir', () => {
        return tmp;
      });

      await withTemporaryBuild(appPath, async (runnerPath) => {
        await app.buildForLocalRunner({ skipBuild: true }, runnerPath);
        await app.build();

        await fs.access(path.join(runnerPath, 'app.json'));
        const files = await listTree(app._homeyBuildPath);
        assert.deepStrictEqual(
          files.filter((file) => {
            return file.endsWith('app.json');
          }),
          ['app.json'],
        );
        assert.ok(!runnerPath.startsWith(appPath + path.sep));
      });
      tempDirectory.mock.restore();
    }
  });

  it('copies the contents of relative and absolute build links into independent sessions', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const output = path.join(appPath, '.prebuilt');
    await app.build();
    await fs.rename(app._homeyBuildPath, output);

    for (const target of ['.prebuilt', output]) {
      await fs.symlink(target, app._homeyBuildPath, 'dir');

      await withTemporaryBuild(appPath, async (runnerPath) => {
        const manifest = await app.buildForLocalRunner({ skipBuild: true }, runnerPath);
        await fs.writeFile(path.join(runnerPath, 'node_modules', 'added.js'), 'runner');

        assert.equal(manifest.version, '1.0.0');
        await assert.rejects(fs.access(path.join(output, 'node_modules', 'added.js')), {
          code: 'ENOENT',
        });
      });

      await fs.unlink(app._homeyBuildPath);
    }
  });

  it('reuses a full build for a remote run and revalidates the files before upload', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();
    await app.version('patch');
    const { homey, calls } = createFakeHomey();
    t.mock.method(App, 'monitorCtrlC', () => {});

    await app.runRemote({ homey, skipBuild: true });
    const archive = await extractArchive(t, calls.runApp[0].app);
    assert.equal(App.getManifest({ appPath: archive }).version, '1.0.0');
    assert.equal(calls.runApp[0].debug, true);

    await fs.writeFile(path.join(appPath, '.homeybuild', 'locales', 'en.json'), '{');
    await assert.rejects(app.install({ homey, skipBuild: true }), /Malformed locale/);
    assert.equal(calls.runApp.length, 1);
  });

  it('rejects a build from a different app', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await new App(appPath).build();
    const source = App.getManifest({ appPath });
    await fs.writeFile(
      path.join(appPath, 'app.json'),
      JSON.stringify({ ...source, id: 'com.test.other' }),
    );

    const app = AppFactory.getAppInstance(appPath);
    await assert.rejects(
      app.buildForLocalRunner({ skipBuild: true }),
      /com\.test\.node-basic.*com\.test\.other/,
    );
  });

  it('does not turn a validation into a reusable build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const { homey, calls } = createFakeHomey();
    await assert.rejects(app.install({ homey, skipBuild: true }), /homey app build/);

    await app.validateProject();

    await assert.rejects(app.install({ homey, skipBuild: true }), /homey app build/);
    await assert.rejects(app.buildForLocalRunner({ skipBuild: true }), /homey app build/);
    assert.equal(calls.runApp.length, 0);
  });

  it('validates current sources while preserving the previous runnable build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const app = new App(appPath);
    await app.build();
    await app.version('patch');

    const manifest = await app.validateProject();

    assert.equal(manifest.version, '1.0.1');
    assert.equal(manifest.drivers[0].id, 'fixture');
    await assert.rejects(fs.access(path.join(appPath, '.homeybuild-validation')), {
      code: 'ENOENT',
    });

    const { homey, calls } = createFakeHomey();
    await app.install({ homey, skipBuild: true });
    const archive = await extractArchive(t, calls.runApp[0].app);

    assert.equal(App.getManifest({ appPath: archive }).version, '1.0.0');
    await fs.access(path.join(archive, 'node_modules', 'homey'));
  });

  for (const fixture of ['node-basic', 'python-basic']) {
    it(`keeps the existing ${fixture} build in place during validation`, async (t) => {
      const appPath = await copyFixtureApp(t, fixture);
      const app = AppFactory.getAppInstance(appPath);
      await app.build();
      await app.version('patch');
      t.mock.method(os, 'tmpdir', () => {
        return appPath;
      });

      let directory;
      const validate = App.prototype.validate;
      t.mock.method(App.prototype, 'validate', async function (options) {
        directory = path.dirname(this._homeyBuildPath);
        assert.equal(path.dirname(directory), path.dirname(appPath));
        assert.equal(App.getManifest({ appPath: app._homeyBuildPath }).version, '1.0.0');
        await assert.rejects(app.build(), /Another command is using/);

        const files = await app._getAppSourceFiles();
        assert.ok(
          !files.some((file) => {
            return file.includes(path.basename(directory));
          }),
        );

        await validate.call(this, options);
      });

      const manifest = await app.validateProject();

      assert.equal(manifest.version, '1.0.1');
      await assert.rejects(fs.access(directory), { code: 'ENOENT' });
    });
  }

  it('restores the build on validation and compilation failures', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();
    const entry = path.join(appPath, '.homeybuild', 'app.js');
    const original = await fs.readFile(entry, 'utf8');
    await fs.unlink(path.join(appPath, 'assets', 'icon.svg'));

    await assert.rejects(app.validateProject(), /icon\.svg/);
    await app.prepareBuild({ skipBuild: true });

    t.mock.method(App, 'usesTypeScript', () => {
      return true;
    });
    t.mock.method(App, 'transpileToTypescript', async () => {
      await fs.writeFile(entry, 'incomplete output');
      throw new Error('compile failed');
    });

    await assert.rejects(app.validateProject(), /compile failed/);
    await app.prepareBuild({ skipBuild: true });
    assert.equal(await fs.readFile(entry, 'utf8'), original);
  });

  it('leaves the TypeScript build intact if it cannot be moved aside', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();
    t.mock.method(App, 'usesTypeScript', () => {
      return true;
    });
    t.mock.method(fs, 'rename', async () => {
      throw new Error('build in use');
    });

    await assert.rejects(app.validateProject(), /build in use/);

    await fs.access(path.join(appPath, '.homeybuild', '.homey-build-complete'));
    await assert.rejects(fs.access(path.join(appPath, '.homeybuild-validation')), {
      code: 'ENOENT',
    });
  });

  it(
    'restores the runnable build after Ctrl+C during a TypeScript build script',
    { skip: process.platform === 'win32' },
    async (t) => {
      const appPath = await copyFixtureApp(t, 'node-basic');
      const app = new App(appPath);
      await app.build();
      await app.version('patch');
      const tools = path.join(appPath, '.tools');
      await fs.mkdir(tools);
      await fs.writeFile(
        path.join(tools, 'npx'),
        `#!/bin/sh
echo '{"compilerOptions":{"outDir":"./.homeybuild"}}'
`,
        { mode: 0o755 },
      );
      // Simulate Ctrl+C in the CLI's own foreground process group.
      await fs.writeFile(
        path.join(appPath, 'package.json'),
        JSON.stringify({
          devDependencies: { typescript: '*' },
          scripts: { build: 'kill -INT 0' },
        }),
      );

      const cli = spawn(process.execPath, ['bin/homey.mjs', 'app', 'validate', '--path', appPath], {
        cwd: path.resolve(import.meta.dirname, '../..'),
        detached: true,
        env: {
          ...process.env,
          HOMEY_HOME: tools,
          HOMEY_SKIP_STARTUP_NOTIFIERS: '1',
          PATH: `${tools}${path.delimiter}${process.env.PATH}`,
          npm_config_offline: 'true',
        },
        timeout: 30000,
      });
      const [[status], stdout, stderr] = await Promise.all([
        once(cli, 'close'),
        text(cli.stdout),
        text(cli.stderr),
      ]);

      assert.equal(status, 1, stderr);
      assert.match(stdout, /Validation cancelled/);
      assert.equal(App.getManifest({ appPath: app._homeyBuildPath }).version, '1.0.0');
      await app.prepareBuild({ skipBuild: true });
    },
  );

  it('keeps an interrupted validation backup available for recovery', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();
    const saved = path.join(appPath, '.homeybuild-validation', '.homeybuild');
    await fs.mkdir(path.dirname(saved));
    await fs.rename(path.join(appPath, '.homeybuild'), saved);

    await assert.rejects(app.validateProject(), /saved build.*homeybuild-validation/);
    await assert.rejects(app.build(), /saved build.*homeybuild-validation/);
    await fs.access(path.join(saved, '.homey-build-complete'));
  });

  it('blocks competing validation until the validated archive has been packed', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const other = new App(appPath);
    const { homey, calls } = createFakeHomey();
    const validateOnly = () => {
      return other.validateProject();
    };

    const validate = app.validate.bind(app);
    t.mock.method(app, 'validate', async (options) => {
      await assert.rejects(validateOnly, /Another command is using/);
      await validate(options);
    });
    const pack = app._getPackStream.bind(app);
    t.mock.method(app, '_getPackStream', async (options) => {
      await assert.rejects(validateOnly, /Another command is using/);
      return await pack(options);
    });

    await app.install({ homey });
    await validateOnly();
    const archive = await extractArchive(t, calls.runApp[0].app);
    await fs.access(path.join(archive, 'node_modules', '.gitkeep'));
    await other.prepareBuild({ skipBuild: true });
  });

  it('rejects an interrupted build even when the manifest and dependencies were copied', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();

    t.mock.method(App, 'usesTypeScript', () => {
      return true;
    });
    t.mock.method(App, 'transpileToTypescript', async () => {
      throw new Error('compile failed');
    });
    await assert.rejects(app.build(), /compile failed/);
    await assert.rejects(app.buildForLocalRunner({ skipBuild: true }), /homey app build/);
  });

  it('rejects a build that failed validation', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await fs.unlink(path.join(appPath, 'assets', 'icon.svg'));
    await assert.rejects(app.build(), /icon\.svg/);
    await assert.rejects(app.buildForLocalRunner({ skipBuild: true }), /homey app build/);
  });

  it('uses an empty completion marker and tolerates unrelated files in the build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    await app.build();

    const buildPath = path.join(appPath, '.homeybuild');
    const marker = await fs.readFile(path.join(buildPath, '.homey-build-complete'), 'utf8');
    assert.equal(marker, '');

    await fs.writeFile(path.join(buildPath, '.DS_Store'), '');
    await app.buildForLocalRunner({ skipBuild: true }, path.join(appPath, '.runner'));
  });

  it('checks the editable Compose ID even when the root still matches the build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const composePath = path.join(appPath, '.homeycompose');
    await new App(appPath).build();

    const source = App.getComposeManifest({ appPath });
    await fs.writeFile(
      path.join(composePath, 'app.json'),
      JSON.stringify({ ...source, id: 'com.test.other' }),
    );

    const { homey, calls } = createFakeHomey();
    const app = AppFactory.getAppInstance(appPath);
    await assert.rejects(
      app.install({ homey, skipBuild: true }),
      /com\.test\.node-compose-esm.*com\.test\.other/,
    );
    assert.equal(calls.runApp.length, 0);
  });

  it('keeps the previous build reusable when Compose fails before replacing it', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-compose-esm');
    const app = new App(appPath);
    await app.build();

    const actions = path.join(appPath, '.homeycompose', 'flow', 'actions');
    await fs.mkdir(actions, { recursive: true });
    await fs.writeFile(path.join(actions, 'broken.json'), '{');
    await assert.rejects(app.preprocess({ copyAppProductionDependencies: false }), /broken\.json/);

    const next = AppFactory.getAppInstance(appPath);
    await next.buildForLocalRunner({ skipBuild: true }, path.join(appPath, '.runner'));
  });

  it('does not mark a build complete when ESM package preparation fails', async (t) => {
    const appPath = await createManifestApp(t, { esm: true });
    const app = new App(appPath);

    await assert.rejects(app.build(), /package\.json/);
    await assert.rejects(app.buildForLocalRunner({ skipBuild: true }), /homey app build/);
  });
});
