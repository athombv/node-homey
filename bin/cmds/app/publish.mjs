import { withJsonOutput } from '../../../lib/CliOutput.mjs';
import { applyJsonOutputOption } from '../../../lib/api/ApiCommandOptions.mjs';
import AppFactory from '../../../lib/AppFactory.js';

export const desc = 'Publish a Homey App to the Homey Apps Store';
export const builder = (yargs) => {
  return applyJsonOutputOption(yargs)
    .option('docker-socket-path', {
      default: undefined,
      type: 'string',
      description: 'Path to the Docker socket.',
    })
    .option('find-links', {
      default: undefined,
      type: 'string',
      desc: 'Additional location to search for candidate Python package distributions',
    });
};

export const handler = withJsonOutput(async (argv) => {
  const app = AppFactory.getAppInstance(argv.path);

  if (argv.json && !process.stdin.isTTY && process.env.HOMEY_HEADLESS !== '1') {
    throw new Error('Set HOMEY_HEADLESS=1 to publish without interactive confirmation.');
  }

  const result = await app.publish({
    dockerSocketPath: argv.dockerSocketPath,
    findLinks: argv.findLinks,
  });

  if (argv.json && result === undefined) {
    throw new Error('Publish cancelled.');
  }

  return result;
});
