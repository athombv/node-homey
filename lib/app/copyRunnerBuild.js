'use strict';

const fs = require('node:fs');
const { workerData } = require('node:worker_threads');

// Follow a symlinked build root, but keep relative links inside the copy intact.
const source = fs.realpathSync(workerData.source);
fs.cpSync(source, workerData.destination, {
  recursive: true,
  verbatimSymlinks: true,
  mode: fs.constants.COPYFILE_FICLONE,
});
