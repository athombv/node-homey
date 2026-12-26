'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const onExit = require('signal-exit');

const Log = require('../Log');

async function withTemporaryBuild(appPath, useBuild) {
  // A project-local TMPDIR would put the snapshot in the next build's inputs.
  const project = fs.realpathSync(appPath);
  const tmp = fs.realpathSync(os.tmpdir());
  const insideProject = tmp === project || tmp.startsWith(project + path.sep);
  const parent = insideProject ? path.dirname(project) : tmp;
  const directory = fs.mkdtempSync(path.join(parent, '.homey-build-'));
  const removal = { recursive: true, force: true, maxRetries: 3 };

  const warn = (error) => {
    Log.warning(`Could not remove temporary build at ${directory}: ${error.message}`);
  };

  // Signals and explicit process.exit() can bypass finally.
  const unregister = onExit(() => {
    try {
      fs.rmSync(directory, removal);
    } catch (error) {
      warn(error);
    }
  });

  try {
    return await useBuild(path.join(directory, '.homeybuild'));
  } finally {
    await fs.promises.rm(directory, removal).catch(warn);
    unregister();
  }
}

module.exports = { withTemporaryBuild };
