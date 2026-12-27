import { withJsonOutput } from '../../../lib/CliOutput.mjs';
import { applyJsonOutputOption } from '../../../lib/api/ApiCommandOptions.mjs';
import AppFactory from '../../../lib/AppFactory.js';

export const command = 'version <next>';
export const desc = "Update a Homey App's version";
export const builder = (yargs) => {
  return applyJsonOutputOption(yargs)
    .positional('next', {
      describe: 'patch, minor, major or a release version such as 1.2.3',
      type: 'string',
    })
    .option('changelog', {
      default: null,
      type: 'string',
      description:
        'What\'s new in this version? Use dot-notation for translation. Example: --changelog.en "Add new feature" --changelog.de "Neue Funktionalität"',
    })
    .option('commit', {
      type: 'boolean',
      description: 'Create a git commit and tag for the new version',
    });
};

export const handler = withJsonOutput(async (argv) => {
  const app = AppFactory.getAppInstance(argv.path);
  const update = await app.version(argv.next, { commit: argv.commit });

  if (argv.changelog) {
    await app.changelog(argv.changelog);
  }

  if (argv.commit) {
    await app.commit(update, { updatedChangelog: Boolean(argv.changelog) });
  }

  const { id, previousVersion, version } = update;
  return { id, previousVersion, version };
});
