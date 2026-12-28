import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import inquirer from 'inquirer';
import yargs from 'yargs';

import AppFactory from '../../lib/AppFactory.js';
import { builder, completeAnswers, givenAnswers, handler } from '../../bin/cmds/app/create.mjs';
import Log from '../../lib/Log.js';
import NpmCommands from '../../lib/NpmCommands.js';
import AthomApi from '../../services/AthomApi.js';

const REQUIRED = {
  appName: 'My App',
  appDescription: 'Adds support for MyBrand devices.',
  id: 'com.example.myapp',
  category: 'lights',
};

async function createHeadless(t, answers) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'homey-create-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));

  const installs = [];
  t.mock.method(NpmCommands, 'installDev', async (packages) => {
    installs.push(...packages);
  });
  t.mock.method(AthomApi, 'getProfile', async () => {
    throw new Error('Not logged in');
  });

  await AppFactory.createApp({ appPath: cwd, answers: completeAnswers(answers) });

  const appPath = path.join(cwd, answers.id);
  await assert.rejects(fs.access(path.join(appPath, 'app.json')), { code: 'ENOENT' });
  const appJson = JSON.parse(
    await fs.readFile(path.join(appPath, '.homeycompose', 'app.json'), 'utf8'),
  );
  const exists = (file) =>
    fs.access(path.join(appPath, file)).then(
      () => true,
      () => false,
    );

  return { appPath, appJson, installs, exists };
}

describe('app create, non-interactive answers', () => {
  it('lists every missing required option at once', () => {
    assert.throws(
      () => completeAnswers({}),
      /Missing required options: --app-name, --app-description, --id, --category\./,
    );
  });

  it('lists only the required options that are missing', () => {
    assert.throws(
      () => completeAnswers({ appName: 'My App', id: 'com.example.myapp' }),
      /Missing required options: --app-description, --category\./,
    );
  });

  it('rejects Node.js-only options for Python', () => {
    assert.throws(
      () =>
        completeAnswers({
          ...REQUIRED,
          'programming-language': 'python',
          eslint: true,
        }),
      /--eslint is not supported with --programming-language python/,
    );
  });

  it('rejects an invalid app ID', () => {
    assert.throws(
      () => completeAnswers({ ...REQUIRED, id: '../not-valid' }),
      /Invalid --id "\.\.\/not-valid"/,
    );
  });
});

describe('app create, command-line options', () => {
  const parse = (args) => builder(yargs(args)).exitProcess(false).fail(false).parse();

  for (const flag of ['name', 'description']) {
    it(`rejects negated and whitespace-only --${flag} values`, () => {
      for (const args of [[`--no-${flag}`], [`--${flag}`, '   ']]) {
        const options = parse(args);
        assert.throws(
          () => {
            completeAnswers({ ...REQUIRED, ...options });
          },
          new RegExp(`--app-${flag}`),
        );
      }
    });
  }

  it('maps aliases to answers and accepts turning off Node.js-only options for Python', () => {
    const answers = completeAnswers(
      parse([
        '-y',
        '--name',
        'My App',
        '--description',
        'Adds support for MyBrand devices.',
        '--id',
        'com.example.myapp',
        '--category',
        'lights',
        '--language',
        'python',
        '--no-eslint',
      ]),
    );

    assert.deepStrictEqual(answers, {
      confirm: true,
      appName: 'My App',
      appDescription: 'Adds support for MyBrand devices.',
      id: 'com.example.myapp',
      category: 'lights',
      'programming-language': 'python',
      platforms: ['local'],
      license: true,
      agents: true,
    });
  });

  it('defaults to local when --platforms is passed without values', () => {
    const answers = completeAnswers(
      parse([
        '--name',
        'My App',
        '--description',
        'Adds support for MyBrand devices.',
        '--id',
        'com.example.myapp',
        '--category',
        'lights',
        '--platforms',
      ]),
    );

    assert.deepStrictEqual(answers.platforms, ['local']);
  });

  it('accepts --no-agents in interactive and unattended mode', () => {
    const options = parse(['--no-agents']);

    assert.strictEqual(givenAnswers(options).agents, false);
    assert.strictEqual(completeAnswers({ ...REQUIRED, ...options }).agents, false);
  });

  it('removes duplicate platforms', () => {
    assert.deepStrictEqual(parse(['--platforms', 'local', 'cloud', 'local']).platforms, [
      'local',
      'cloud',
    ]);
  });

  it('rejects an option that takes one value when it is passed twice', () => {
    assert.throws(
      () => parse(['--category', 'lights', '--category', 'music']),
      /Pass --category only once/,
    );
  });
});

describe('app create, options answering prompts in advance', () => {
  const parse = (args) => builder(yargs(args)).exitProcess(false).fail(false).parse();

  for (const flag of ['github-workflows', 'eslint']) {
    it(`rejects --${flag} before creating an app when Python is selected interactively`, async (t) => {
      if (process.env.HOMEY_HEADLESS === '1') {
        delete process.env.HOMEY_HEADLESS;
        t.after(() => {
          process.env.HOMEY_HEADLESS = '1';
        });
      }

      t.mock.method(inquirer, 'prompt', async (questions, answers) => {
        return { ...answers, 'programming-language': 'python', confirm: true };
      });
      const create = t.mock.method(AppFactory, 'createApp', async () => {});
      const error = t.mock.method(Log, 'error', () => {});
      const exit = t.mock.method(process, 'exit', () => {});

      await handler({ ...REQUIRED, ...parse([`--${flag}`]), path: process.cwd() });

      assert.strictEqual(create.mock.callCount(), 0);
      assert.match(
        error.mock.calls[0].arguments[0].message,
        new RegExp(`--${flag} is not supported`),
      );
      assert.deepStrictEqual(exit.mock.calls[0].arguments, [1]);
    });
  }

  it('returns only the options that were passed, without defaults', () => {
    assert.deepStrictEqual(givenAnswers(parse(['--language', 'python', '--no-eslint'])), {
      'programming-language': 'python',
    });
  });

  it('rejects an invalid app ID before asking anything', () => {
    assert.throws(() => givenAnswers(parse(['--id', '../not-valid'])), /Invalid --id/);
  });

  it('requires nonblank names and descriptions at the prompts', async (t) => {
    t.mock.method(inquirer, 'prompt', async (questions) => {
      for (const key of ['appName', 'appDescription']) {
        const question = questions.find((entry) => {
          return entry.name === key;
        });
        assert.strictEqual(question.validate('   '), false);
        assert.strictEqual(question.validate(REQUIRED[key]), true);
      }
      return { confirm: false };
    });

    assert.strictEqual(await AppFactory.promptAnswers(), null);
  });

  it('offers AGENTS.md by default and respects the interactive opt-out', async (t) => {
    t.mock.method(inquirer, 'prompt', async (questions) => {
      const agents = questions.find((question) => {
        return question.name === 'agents';
      });

      assert.strictEqual(agents.type, 'confirm');
      assert.strictEqual(agents.default, true);
      return { confirm: true, agents: false };
    });

    const answers = await AppFactory.promptAnswers();
    assert.strictEqual(answers.agents, false);
  });

  it('skips the questions that were answered in advance', async (t) => {
    const calls = [];
    t.mock.method(inquirer, 'prompt', async (questions, answers) => {
      calls.push(answers);
      return { ...answers, confirm: true };
    });

    await AppFactory.promptAnswers({ appName: 'My App' });

    assert.deepStrictEqual(calls, [{ appName: 'My App' }]);
  });
});

describe('app create, non-interactive scaffolding', () => {
  for (const language of ['javascript', 'typescript', 'python']) {
    it(`declares only required image paths for a new ${language} app`, async (t) => {
      const { appJson } = await createHeadless(t, {
        ...REQUIRED,
        'programming-language': language,
      });

      assert.deepStrictEqual(appJson.images, {
        small: '/assets/images/small.png',
        large: '/assets/images/large.png',
      });
    });

    it(`includes stable instructions and the ${language} SDK reference by default`, async (t) => {
      const { appPath } = await createHeadless(t, {
        ...REQUIRED,
        'programming-language': language,
      });
      const instructions = await fs.readFile(path.join(appPath, 'AGENTS.md'), 'utf8');

      assert.match(instructions, /homey app guide/);
      assert.match(instructions, /homey app validate --level debug/);
      assert.match(instructions, /homey app validate --level publish/);
      assert.doesNotMatch(instructions, /compose|\.homeybuild/i);
      const sdk = language === 'python' ? 'python-apps-sdk-v3' : 'apps-sdk-v3';
      assert.ok(instructions.includes(`https://${sdk}.developer.homey.app`));
    });
  }

  it('declares only required image paths for a new driver', async (t) => {
    const { appPath } = await createHeadless(t, REQUIRED);
    const app = AppFactory.getAppInstance(appPath);
    const answers = {
      driverName: 'Lamp',
      driverId: 'lamp',
      driverClass: 'light',
      driverCapabilities: ['onoff'],
      confirm: true,
    };
    t.mock.method(inquirer, 'prompt', async () => {
      return answers;
    });
    t.mock.method(app, 'questionDriverWireless', async () => {
      return { connectivity: ['lan'] };
    });

    await app.createDriver();
    const driverPath = path.join(appPath, 'drivers', 'lamp', 'driver.compose.json');
    const driver = JSON.parse(await fs.readFile(driverPath, 'utf8'));

    assert.deepStrictEqual(driver.images, {
      small: '{{driverAssetsPath}}/images/small.png',
      large: '{{driverAssetsPath}}/images/large.png',
    });
  });

  it('skips AGENTS.md when opted out', async (t) => {
    const { exists } = await createHeadless(t, { ...REQUIRED, agents: false });

    assert.strictEqual(await exists('AGENTS.md'), false);
  });

  it('creates a JavaScript app with defaults for everything optional', async (t) => {
    const { appJson, installs, exists } = await createHeadless(t, REQUIRED);

    assert.strictEqual(appJson.id, 'com.example.myapp');
    assert.deepStrictEqual(appJson.name, { en: 'My App' });
    assert.deepStrictEqual(appJson.description, { en: 'Adds support for MyBrand devices.' });
    assert.deepStrictEqual(appJson.category, ['lights']);
    assert.deepStrictEqual(appJson.platforms, ['local']);
    assert.strictEqual(appJson.runtime, 'nodejs');
    assert.ok(await exists('app.js'));
    assert.ok(await exists('LICENSE'));
    assert.ok(await exists('.eslintrc.json'));
    assert.ok(!(await exists('.github')));
    assert.ok(installs.some((pkg) => pkg.startsWith('eslint@')));
  });

  it('creates a Python app without installing npm packages', async (t) => {
    const { appJson, installs, exists } = await createHeadless(t, {
      ...REQUIRED,
      'programming-language': 'python',
    });

    assert.strictEqual(appJson.runtime, 'python');
    assert.deepStrictEqual(appJson.category, ['lights']);
    assert.ok(await exists('app.py'));
    assert.deepStrictEqual(installs, []);
  });

  it('applies every optional answer that is passed', async (t) => {
    const { appJson, installs, exists } = await createHeadless(t, {
      ...REQUIRED,
      platforms: ['local', 'cloud'],
      license: false,
      eslint: false,
      'github-workflows': true,
    });

    assert.deepStrictEqual(appJson.platforms, ['local', 'cloud']);
    assert.ok(!(await exists('LICENSE')));
    assert.ok(!(await exists('.eslintrc.json')));
    assert.ok(await exists('.github/workflows/homey-app-publish.yml'));
    assert.ok(!installs.some((pkg) => pkg.startsWith('eslint@')));
  });
});
