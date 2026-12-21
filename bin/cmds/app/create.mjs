import fs from 'node:fs/promises';
import Log from '../../../lib/Log.js';
import AppFactory from '../../../lib/AppFactory.js';

export const desc = 'Create a new Homey App';
export const handler = async (yargs) => {
  try {
    if (!(await fs.stat(yargs.path)).isDirectory()) {
      throw new Error('Invalid path, must be a directory');
    }

    const answers = await AppFactory.promptAnswers();
    if (answers) await AppFactory.createApp({ appPath: yargs.path, answers });
    process.exit(0);
  } catch (err) {
    Log.error(err);
    process.exit(1);
  }
};
