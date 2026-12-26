import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { AthomAppsAPI } from 'homey-api';
import inquirer from 'inquirer';

import { handler as publishHandler } from '../../bin/cmds/app/publish.mjs';
import App from '../../lib/App.js';
import AppFactory from '../../lib/AppFactory.js';
import Log from '../../lib/Log.js';
import AthomApi from '../../services/AthomApi.js';
import { copyFixtureApp, extractArchive } from './helpers.mjs';

function setHeadless(t, value) {
  const originalValue = process.env.HOMEY_HEADLESS;

  if (value === undefined) {
    delete process.env.HOMEY_HEADLESS;
  } else {
    process.env.HOMEY_HEADLESS = value;
  }

  t.after(() => {
    if (originalValue === undefined) {
      delete process.env.HOMEY_HEADLESS;
    } else {
      process.env.HOMEY_HEADLESS = originalValue;
    }
  });
}

function mockPublishApi(t, options = {}) {
  const apiCalls = [];
  const tokenCalls = [];

  t.mock.method(AthomApi, 'getProfile', async () => {
    return { roleIds: options.roleIds ?? [] };
  });
  t.mock.method(AthomApi, 'createDelegationToken', async (tokenOptions) => {
    tokenCalls.push(tokenOptions);
    return 'delegation-token';
  });
  t.mock.method(AthomAppsAPI.prototype, 'call', async (request) => {
    apiCalls.push(request);
    return {
      url: 'https://upload.example.test/build',
      method: 'PUT',
      headers: { Authorization: 'fixture-upload' },
      buildId: 'build-1',
    };
  });

  return { apiCalls, tokenCalls };
}

describe('app publish characterization', () => {
  it('skips the push question in headless mode even with a terminal and origin', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    setHeadless(t, '1');
    t.mock.getter(process, 'stdin', () => {
      return { isTTY: true };
    });
    t.mock.method(app._git, 'commitFiles', async () => {});
    t.mock.method(app._git, 'createTag', async () => {});
    t.mock.method(app._git, 'hasRemoteOrigin', async () => {
      return true;
    });
    const prompt = t.mock.method(Log, 'prompt', async () => {
      return { push: false };
    });

    await fs.mkdir(path.join(appPath, '.git'));
    const update = await app.version('patch');
    await app.commit(update, { updatedChangelog: false });

    assert.equal(prompt.mock.callCount(), 0);
  });

  for (const failure of ['commitFiles', 'createTag', 'push']) {
    it(`preserves the uploaded build in JSON if optional Git ${failure} fails`, async (t) => {
      const appPath = await copyFixtureApp(t, 'node-basic');
      const app = new App(appPath);
      await fs.mkdir(path.join(appPath, '.git'));
      setHeadless(t, undefined);
      mockPublishApi(t);
      t.mock.method(AppFactory, 'getAppInstance', () => {
        return app;
      });
      t.mock.getter(process, 'stdin', () => {
        return { isTTY: true };
      });
      t.mock.method(Log, 'prompt', async () => {
        return {
          hasReadGuidelines: true,
          value: true,
          version: 'patch',
          text: 'Patch release',
          confirm: true,
          push: true,
        };
      });
      t.mock.method(app._git, 'hasUncommittedChanges', async () => {
        return false;
      });
      t.mock.method(app._git, 'hasRemoteOrigin', async () => {
        return true;
      });
      for (const method of ['commitFiles', 'createTag', 'pushTag', 'push']) {
        t.mock.method(app._git, method, async () => {
          if (method === failure) throw new Error(`${method} failed`);
        });
      }
      const upload = t.mock.method(app, '_uploadBuildArchive', async ({ archiveStream }) => {
        await extractArchive(t, archiveStream);
      });
      const stdout = t.mock.method(console, 'log', () => {});
      const stderr = t.mock.method(console, 'error', () => {});

      await publishHandler({ path: appPath, json: true });

      assert.equal(upload.mock.callCount(), 1);
      assert.equal(stdout.mock.callCount(), 1);
      assert.deepEqual(JSON.parse(stdout.mock.calls[0].arguments[0]), {
        id: 'com.test.node-basic',
        version: '1.0.1',
        buildId: 'build-1',
        url: 'https://tools.developer.homey.app/apps/app/com.test.node-basic/build/build-1',
      });
      const diagnostics = stderr.mock.calls.map((call) => {
        return call.arguments.join(' ');
      });
      assert.match(
        diagnostics.join('\n'),
        new RegExp(`optional Git step failed.*${failure} failed`),
      );
    });
  }

  it('generates a publish workflow that prefers the developer token and accepts the legacy secret', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');

    await App.addGitHubWorkflows({ appPath });

    const workflow = path.join(appPath, '.github', 'workflows', 'homey-app-publish.yml');
    const contents = await fs.readFile(workflow, 'utf8');
    assert.ok(
      contents.includes(
        'personal_access_token: ${{ secrets.HOMEY_DEVELOPER_TOKEN || secrets.HOMEY_PAT }}',
      ),
    );
  });

  it('builds the App Store payload and uploads the archive from Compose sources in headless mode', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    await fs.mkdir(path.join(appPath, '.homeycompose'));
    await fs.rename(
      path.join(appPath, 'app.json'),
      path.join(appPath, '.homeycompose', 'app.json'),
    );
    const app = new App(appPath);
    const { apiCalls, tokenCalls } = mockPublishApi(t);
    const validateLevels = [];
    const uploadCalls = [];
    const originalValidate = app.validate.bind(app);

    setHeadless(t, '1');
    t.mock.method(app, 'validate', async (options) => {
      validateLevels.push(options.level);
      return await originalValidate(options);
    });
    t.mock.method(app, '_uploadBuildArchive', async (options) => {
      uploadCalls.push(options);
      for await (const chunk of options.archiveStream) {
        assert.ok(Buffer.isBuffer(chunk));
      }
    });

    await app.publish();

    assert.deepStrictEqual(validateLevels, ['publish']);
    assert.deepStrictEqual(tokenCalls, [{ audience: 'apps' }]);
    assert.strictEqual(apiCalls.length, 1);
    assert.strictEqual(apiCalls[0].headers.Authorization, 'Bearer delegation-token');
    assert.strictEqual(apiCalls[0].path, '/app/com.test.node-basic/build');
    assert.strictEqual(apiCalls[0].body.version, '1.0.0');
    assert.deepStrictEqual(apiCalls[0].body.changelog, { en: 'Initial fixture release.' });
    assert.deepStrictEqual(apiCalls[0].body.readme, {
      en: 'A minimal Node.js fixture app.\n',
    });
    assert.deepStrictEqual(apiCalls[0].body.env, {
      FIXTURE_SECRET: 'not-a-real-secret',
    });
    assert.strictEqual(uploadCalls.length, 1);
    assert.strictEqual(uploadCalls[0].url, 'https://upload.example.test/build');
    assert.strictEqual(uploadCalls[0].method, 'PUT');
    assert.ok(uploadCalls[0].size > 0);
  });

  it('uploads the validated archive even when another command replaces the build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const other = new App(appPath);
    setHeadless(t, '1');
    mockPublishApi(t);
    t.mock.method(AthomApi, 'getProfile', async () => {
      await other.validateProject();
      return { roleIds: [] };
    });
    t.mock.method(AthomApi, 'createDelegationToken', async () => {
      await fs.writeFile(path.join(appPath, 'app.js'), 'updated after packing');
      await other.build();
      return 'delegation-token';
    });
    t.mock.method(app, '_uploadBuildArchive', async ({ archiveStream }) => {
      const archive = await extractArchive(t, archiveStream);
      await fs.access(path.join(archive, 'node_modules', '.gitkeep'));
      assert.match(await fs.readFile(path.join(archive, 'app.js'), 'utf8'), /class TestApp/);
    });

    await app.publish();

    assert.equal(
      await fs.readFile(path.join(appPath, '.homeybuild', 'app.js'), 'utf8'),
      'updated after packing',
    );
  });

  it('uses verified validation for trusted app developers', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const levels = [];

    setHeadless(t, '1');
    mockPublishApi(t, { roleIds: ['app_developer_trusted'] });
    t.mock.method(app, 'validate', async ({ level }) => {
      levels.push(level);
      return true;
    });
    t.mock.method(app, '_getPackStream', async () => {
      return { path: path.join(appPath, 'app.json') };
    });
    t.mock.method(app, '_uploadBuildArchive', async () => {});

    await app.publish();

    assert.deepStrictEqual(levels, ['verified']);
  });

  it('rejects a missing changelog in headless mode', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);

    setHeadless(t, '1');
    mockPublishApi(t);
    await fs.writeFile(path.join(appPath, '.homeychangelog.json'), '{}');

    await assert.rejects(() => {
      return app.publish();
    }, /Missing changelog for v1\.0\.0/);
  });

  it('rejects a missing README before creating a build', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const { apiCalls } = mockPublishApi(t);

    setHeadless(t, '1');
    await fs.rm(path.join(appPath, 'README.txt'));

    await assert.rejects(() => {
      return app.publish();
    }, /Missing file `\/README\.txt`/);
    assert.strictEqual(apiCalls.length, 0);
  });

  it('restores an interactive version bump when validation fails', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const app = new App(appPath);
    const validationError = new Error('validation failed');

    setHeadless(t, undefined);
    mockPublishApi(t);
    t.mock.method(inquirer, 'prompt', async (questions) => {
      const name = questions[0].name;

      if (name === 'hasReadGuidelines') {
        return { hasReadGuidelines: true };
      }

      if (name === 'value') {
        return { value: true };
      }

      if (name === 'version') {
        return { version: 'patch' };
      }

      throw new Error(`Unexpected prompt: ${name}`);
    });
    t.mock.method(app, 'validate', async () => {
      throw validationError;
    });

    await assert.rejects(
      () => {
        return app.publish();
      },
      (error) => {
        return error === validationError;
      },
    );

    const manifest = JSON.parse(await fs.readFile(path.join(appPath, 'app.json'), 'utf8'));
    assert.strictEqual(manifest.version, '1.0.0');
  });

  it('preserves edits made after an interactive version bump when publication aborts', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const source = path.join(appPath, '.homeycompose', 'app.json');
    await fs.mkdir(path.dirname(source));
    await fs.rename(path.join(appPath, 'app.json'), source);
    const edited = JSON.stringify({
      ...App.getComposeManifest({ appPath }),
      version: '2.0.0',
      name: { en: 'Concurrent edit' },
    });
    setHeadless(t, undefined);
    const { apiCalls } = mockPublishApi(t);
    const warning = t.mock.method(Log, 'warning', () => {});
    t.mock.method(Log, 'prompt', async () => {
      return { hasReadGuidelines: true, value: true, version: 'patch' };
    });
    t.mock.method(AthomApi, 'getProfile', async () => {
      assert.equal(App.getComposeManifest({ appPath }).version, '1.0.1');
      await fs.writeFile(source, edited);
      return { roleIds: [] };
    });

    await assert.rejects(new App(appPath).publish(), /ID or version changed/);

    assert.equal(apiCalls.length, 0);
    assert.equal(await fs.readFile(source, 'utf8'), edited);
    assert.match(warning.mock.calls[0].arguments[0], /Skipped version rollback/);
  });

  it('characterizes an upload failure after validation as retaining the version bump', async (t) => {
    const appPath = await copyFixtureApp(t, 'node-basic');
    const root = path.join(appPath, 'app.json');
    const compose = path.join(appPath, '.homeycompose');
    await fs.mkdir(path.join(compose, 'locales'), { recursive: true });
    await fs.rename(root, path.join(compose, 'app.json'));
    await fs.writeFile(
      path.join(compose, 'locales', 'en.json'),
      JSON.stringify({ $app: { name: 'Assembled app' } }),
    );
    const app = new App(appPath);
    const uploadError = new Error('upload failed');

    setHeadless(t, undefined);
    mockPublishApi(t);
    t.mock.method(inquirer, 'prompt', async (questions) => {
      const name = questions[0].name;

      if (name === 'hasReadGuidelines') {
        return { hasReadGuidelines: true };
      }

      if (name === 'value') {
        return { value: true };
      }

      if (name === 'version') {
        return { version: 'patch' };
      }

      if (name === 'text') {
        assert.match(questions[0].message, /Assembled app v1\.0\.1/);
        return { text: 'Fixture patch release.' };
      }

      throw new Error(`Unexpected prompt: ${name}`);
    });
    t.mock.method(app, '_uploadBuildArchive', async ({ archiveStream }) => {
      archiveStream.destroy();
      throw uploadError;
    });

    await assert.rejects(
      () => {
        return app.publish();
      },
      (error) => {
        return error === uploadError;
      },
    );

    await assert.rejects(fs.access(root), { code: 'ENOENT' });
    const manifest = App.getComposeManifest({ appPath });
    assert.strictEqual(manifest.version, '1.0.1');
  });
});
