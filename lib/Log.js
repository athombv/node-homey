'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const inquirer = require('inquirer');
const figures = require('figures');
const colors = require('colors');

// Scope the destination to one command, including nested Compose and validation logs.
const output = new AsyncLocalStorage();

module.exports = (...props) => {
  // Replace every prop's symbols to platform-specific symbols
  for (const [key, value] of Object.entries(props)) {
    props[key] = figures(value instanceof Error ? value.message || value.toString() : value);
  }

  if (output.getStore() === process.stderr) {
    console.error(...props);
    return;
  }

  console.log(...props);
};

module.exports.withStderr = (operation, ...args) => {
  return output.run(process.stderr, operation, ...args);
};

module.exports.prompt = async (questions) => {
  const stream = output.getStore();
  if (!stream) {
    return await inquirer.prompt(questions);
  }

  const prompt = inquirer.createPromptModule({ output: stream, skipTTYChecks: false });
  return await prompt(questions);
};

module.exports.info = (...props) => {
  module.exports(colors.grey(...props));
};

module.exports.success = (...props) => {
  module.exports(colors.green('✓', ...props));
};

module.exports.warning = (...props) => {
  module.exports(colors.yellow('ℹ', ...props));
};

module.exports.error = (...props) => {
  // Replace Error with Error.message
  for (const [key, value] of Object.entries(props)) {
    if (value instanceof Error) {
      props[key] = value.message ?? value.toString();
    }
  }

  module.exports(colors.red('✖', ...props));
};
