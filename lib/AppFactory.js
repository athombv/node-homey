/**
 * AppFactory is responsible for retrieving the app instance.
 *
 * This factory automatically determines if the app instance should be using runtime 'Node.js' or 'Python'
 *
 * This Factory is also responsible for the creation of a app instance (and asking some questions)
 *
 * We kept the App.js file original, to prevent breaking the working code. For the Python runtime, there is a copy named 'AppPython.js'.
 * We thought about making App.js a abstract class, and creating both 'AppPython.js' and 'AppNode.js',
 * but that idea was rejected, because it would complicate things more and it would touch the existing code too much.
 */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const colors = require('colors');
const inquirer = require('inquirer');

const HomeyLibApp = require('homey-lib').App;

const App = require('./App');
const AppPython = require('./AppPython');
const Log = require('./Log');

const recognizedRuntimes = new Map([
  ['nodejs', App],
  ['python', AppPython],
]);

class AppFactory {
  /**
   * Get the App class for the runtime of the current project
   * @param {string} appPath Path to root-folder of the App
   * @returns {App | AppPython} The app instance
   */
  static getAppInstance(appPath) {
    const { manifest, manifestPath } = App.getSourceManifest({ appPath });
    const runtime = manifest.runtime ?? 'nodejs';
    const AppClass = recognizedRuntimes.get(runtime);
    if (AppClass === undefined) {
      throw Error(
        `The property \`runtime\` in ${manifestPath} must be one of [${[...recognizedRuntimes.keys()].join(', ')}]`,
      );
    }
    return new AppClass(appPath);
  }

  /**
   * Ask the questions for a new App project
   * @param {object} [givenAnswers] Answers that are already known; their questions are skipped
   * @returns {Promise<object | null>} The answers, or null when the user did not confirm
   */
  static async promptAnswers(givenAnswers = {}) {
    const questions = [
      {
        type: 'input',
        name: 'appName',
        message: "What is your app's name?",
        default: 'My App',
        validate: (input) => {
          return input.trim().length > 0;
        },
      },
      {
        type: 'input',
        name: 'appDescription',
        message: "What is your app's description?",
        default: 'Adds support for MyBrand devices.',
        validate: (input) => {
          return input.trim().length > 0;
        },
      },
      {
        type: 'input',
        name: 'id',
        message: "What is your app's unique ID?",
        default: 'com.company.myapp',
        validate: (input) => {
          return HomeyLibApp.isValidId(input);
        },
      },
      {
        type: 'checkbox',
        name: 'platforms',
        message: 'What platforms will your app support?',
        choices: [
          { name: 'Homey Pro', value: 'local', checked: true },
          { name: 'Homey Cloud', value: 'cloud' },
        ],
      },
      {
        type: 'list',
        name: 'category',
        message: "What is your app's category?",
        choices: HomeyLibApp.getCategories(),
      },
      {
        type: 'confirm',
        name: 'license',
        message: 'Use standard license for Homey Apps (GPL3)?',
        default: true,
      },
      {
        type: 'list',
        name: 'programming-language',
        message: 'What language do you want to use?',
        choices: [
          {
            name: 'JavaScript',
            value: 'javascript',
          },
          {
            name: 'TypeScript',
            value: 'typescript',
          },
          {
            name: 'Python',
            value: 'python',
          },
        ],
        default: 'javascript',
      },
      {
        type: 'confirm',
        name: 'github-workflows',
        message: 'Use GitHub workflows to validate, update version, and publish your app?',
        default: false,
        when: (answers) => answers['programming-language'] !== 'python',
      },
      {
        type: 'confirm',
        name: 'eslint',
        message: 'Use ESLint?',
        default: true,
        when: (answers) => answers['programming-language'] !== 'python',
      },
      {
        type: 'confirm',
        name: 'agents',
        message: 'Include AGENTS.md with instructions for coding agents?',
        default: true,
      },
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Seems good?',
        default: true,
      },
    ];
    const answers = await inquirer.prompt(questions, givenAnswers);

    return answers.confirm ? answers : null;
  }

  /**
   * Create a new App project: folders, files and dependencies
   * @param {object} config
   * @param {string} config.appPath Path to the folder where the app should be created
   * @param {object} config.answers Answers, as returned by `promptAnswers()`
   */
  static async createApp({ appPath, answers }) {
    const python = answers['programming-language'] === 'python';
    const AppClass = python ? AppPython : App;
    const projectPath = await AppClass.create({ appPath, answers });

    if (answers.agents !== false) {
      const templatePath = path.join(__dirname, '../assets/templates/app/AGENTS.md.template');
      const template = await fs.readFile(templatePath, 'utf8');
      const sdkReference = python
        ? 'https://python-apps-sdk-v3.developer.homey.app'
        : 'https://apps-sdk-v3.developer.homey.app';
      const instructions = template.replace('{{sdkReference}}', sdkReference);

      await fs.writeFile(path.join(projectPath, 'AGENTS.md'), instructions, { flag: 'wx' });
    }

    Log.success(`App created in \`${projectPath}\``);
    Log('Run `homey app guide` from the app directory for development instructions.');
    Log(
      `\nLearn more about Homey app development at: ${colors.underline('https://apps.developer.homey.app')}\n`,
    );
  }
}

module.exports = AppFactory;
