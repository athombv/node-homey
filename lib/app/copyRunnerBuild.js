'use strict';

const fs = require('node:fs');
const { workerData } = require('node:worker_threads');

// Keep relative links local to this copy, especially in Python virtual environments.
// Writable Docker mounts must never share file contents with the reusable build.
fs.cpSync(workerData.source, workerData.destination, {
  recursive: true,
  verbatimSymlinks: true,
  mode: fs.constants.COPYFILE_FICLONE,
});
