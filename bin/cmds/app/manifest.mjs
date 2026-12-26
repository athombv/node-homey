import AppFactory from '../../../lib/AppFactory.js';
import HomeyCompose from '../../../lib/HomeyCompose.js';
import { withJsonOutput } from '../../../lib/CliOutput.mjs';
import { applyJsonOutputOption } from '../../../lib/api/ApiCommandOptions.mjs';

export const desc = 'Print the assembled app manifest without building or writing files';
export const builder = applyJsonOutputOption;

export const handler = withJsonOutput(async (argv) => {
  const app = AppFactory.getAppInstance(argv.path);
  const manifest = await HomeyCompose.composeManifest(app.constructor, app.path);

  if (!argv.json) {
    console.log(JSON.stringify(manifest, null, 2));
  }

  return manifest;
});
