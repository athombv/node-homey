import AppFactory from '../../../lib/AppFactory.js';
import AppPython from '../../../lib/AppPython.js';
import { withJsonOutput } from '../../../lib/CliOutput.mjs';
import { applyJsonOutputOption } from '../../../lib/api/ApiCommandOptions.mjs';
import { validationErrors } from '../../../lib/app/validationErrors.mjs';

export const desc = 'Validate a Homey App';
export const builder = (yargs) => {
  return applyJsonOutputOption(yargs)
    .option('level', {
      alias: 'l',
      default: 'publish',
      type: 'string',
      description:
        'Use debug during development, publish for the App Store or verified for verified apps.',
    })
    .option('docker-socket-path', {
      default: undefined,
      type: 'string',
      description: 'Path to the Docker socket.',
    })
    .option('find-links', {
      default: undefined,
      type: 'string',
      desc: 'Additional location to search for candidate Python package distributions',
    })
    .example('$0 app validate --level debug', 'Check local changes')
    .example('$0 app validate', 'Check before publishing')
    .example('$0 app validate -l verified --json', 'Verified app CI check')
    .epilog(
      [
        'Validation preserves .homeybuild/ and may update the root app.json, locales and driver views. TypeScript apps run their build script. Python dependencies may require Docker.',
        'With --json, stdout contains valid, level and errors. A failed check exits with status 1. Each path refers to the assembled manifest. When known, sourceFile and sourcePath identify the editable field.',
      ].join('\n\n'),
    );
};

export const handler = withJsonOutput(async (argv) => {
  const { level } = argv;

  try {
    if (!['debug', 'publish', 'verified'].includes(level)) {
      throw new Error('Invalid validation level. Use debug, publish or verified.');
    }

    const app = AppFactory.getAppInstance(argv.path);
    await app.validateProject({
      copyAppProductionDependencies: app instanceof AppPython,
      dockerSocketPath: argv.dockerSocketPath,
      findLinks: argv.findLinks,
      level,
    });

    return { valid: true, level, errors: [] };
  } catch (error) {
    if (!argv.json) {
      throw error;
    }

    process.exitCode = 1;
    return { valid: false, level, errors: validationErrors(error, argv.path) };
  }
});
