import fs from 'node:fs/promises';
import HomeyLib from 'homey-lib';
import Log from '../../../lib/Log.js';
import AppFactory from '../../../lib/AppFactory.js';

// Answers given as options, keyed like AppFactory.promptAnswers() returns them. With --yes the command is non-interactive,
// so REQUIRED must be passed and DEFAULTS fill in the rest.
const REQUIRED = ['appName', 'appDescription', 'id', 'category'];
const DEFAULTS = {
  platforms: ['local'],
  license: true,
  agents: true,
  'programming-language': 'javascript',
  'github-workflows': false,
  eslint: true,
};
const NODE_ONLY = ['github-workflows', 'eslint'];
const ANSWER_KEYS = [...REQUIRED, ...Object.keys(DEFAULTS)];

// yargs collects a repeated option into an array; these options take one value.
const once = (flag) => (value) => {
  if (Array.isArray(value)) throw new Error(`Pass --${flag} only once`);
  return value;
};

const toFlag = (key) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

function validateLanguageOptions(answers) {
  if (answers['programming-language'] !== 'python') return;

  for (const key of NODE_ONLY) {
    if (answers[key] === true) {
      throw new Error(`${toFlag(key)} is not supported with --programming-language python`);
    }
  }
}

/**
 * Take the answers passed as options, and reject ones that are invalid or don't fit together.
 * Prompts skip validation for answers given up front, so this runs in both modes.
 * @param {object} argv Parsed command-line options; only answer keys are used
 * @returns {object} The answers that were passed
 */
export function givenAnswers(argv) {
  const answers = {};
  for (const key of ANSWER_KEYS) {
    // An empty value ('' or a bare --platforms) counts as not passed.
    if (argv[key] != null && argv[key].length !== 0) answers[key] = argv[key];
  }

  for (const key of ['appName', 'appDescription']) {
    const value = answers[key];
    if (value === undefined) continue;

    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`${toFlag(key)} must be a nonblank string`);
    }
  }

  validateLanguageOptions(answers);
  if (answers['programming-language'] === 'python') {
    // Turning them off is harmless; drop them so the answers match the Python prompts.
    for (const key of NODE_ONLY) delete answers[key];
  }

  if (answers.id !== undefined && !HomeyLib.App.isValidId(answers.id)) {
    throw new Error(`Invalid --id "${answers.id}", expected something like com.company.myapp`);
  }

  return answers;
}

/**
 * Build complete answers for --yes, or throw on missing options.
 * @param {object} argv Parsed command-line options; only answer keys are used
 * @returns {object} Answers in the shape of AppFactory.promptAnswers()
 */
export function completeAnswers(argv) {
  const answers = { ...givenAnswers(argv), confirm: true };

  const missing = REQUIRED.filter((key) => answers[key] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Missing required options: ${missing.map(toFlag).join(', ')}. Run \`homey app create --help\` for details.`,
    );
  }

  const language = answers['programming-language'] ?? DEFAULTS['programming-language'];
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (answers[key] === undefined && !(language === 'python' && NODE_ONLY.includes(key))) {
      answers[key] = value;
    }
  }

  return answers;
}

export const desc = 'Create a new Homey App';
export const builder = (yargs) => {
  // No yargs defaults: only options that were passed may answer a question.
  return yargs
    .option('yes', {
      alias: 'y',
      type: 'boolean',
      desc: 'Run non-interactively, using the options and defaults',
    })
    .option('app-name', {
      alias: 'name',
      type: 'string',
      coerce: once('app-name'),
      desc: 'App name',
    })
    .option('app-description', {
      alias: 'description',
      type: 'string',
      coerce: once('app-description'),
      desc: 'App description',
    })
    .option('id', {
      type: 'string',
      coerce: once('id'),
      desc: 'Unique app ID, e.g. com.company.myapp',
    })
    .option('category', {
      type: 'string',
      choices: HomeyLib.App.getCategories(),
      coerce: once('category'),
      desc: 'App Store category',
    })
    .option('platforms', {
      type: 'array',
      choices: ['local', 'cloud'],
      coerce: (platforms) => [...new Set(platforms)],
      desc: 'Supported platforms (default: local)',
    })
    .option('programming-language', {
      alias: 'language',
      type: 'string',
      choices: ['javascript', 'typescript', 'python'],
      coerce: once('programming-language'),
      desc: 'Programming language (default: javascript)',
    })
    .option('license', { type: 'boolean', desc: 'Add the GPL3 license (default: true)' })
    .option('agents', {
      type: 'boolean',
      desc: 'Include AGENTS.md for coding agents (default: true). Use --no-agents to skip it.',
    })
    .option('eslint', { type: 'boolean', desc: 'Use ESLint, not for Python (default: true)' })
    .option('github-workflows', {
      type: 'boolean',
      desc: 'Add GitHub workflows, not for Python (default: false)',
    })
    .example('$0 app create', 'Create an app interactively')
    .example(
      '$0 app create --language typescript',
      'Create an app interactively, with the language set',
    )
    .example(
      '$0 app create -y --name "My App" --description "Adds support for MyBrand devices." --id com.company.myapp --category lights',
      'Create an app non-interactively',
    )
    .epilogue(
      'By default, this command is interactive; options you pass are used instead of asking for them. ' +
        'With -y (or HOMEY_HEADLESS=1) it is non-interactive: --app-name, --app-description, --id and --category ' +
        'are then required, and the other options use the defaults shown.',
    );
};
export const handler = async (yargs) => {
  try {
    if (!(await fs.stat(yargs.path)).isDirectory()) {
      throw new Error('Invalid path, must be a directory');
    }

    let answers;
    if (yargs.yes || process.env.HOMEY_HEADLESS === '1') {
      answers = completeAnswers(yargs);
    } else {
      answers = await AppFactory.promptAnswers(givenAnswers(yargs));
      if (answers) validateLanguageOptions(answers);
    }

    if (answers) await AppFactory.createApp({ appPath: yargs.path, answers });
    process.exit(0);
  } catch (err) {
    Log.error(err);
    process.exit(1);
  }
};
