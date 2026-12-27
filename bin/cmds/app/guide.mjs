import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import App from '../../../lib/App.js';
import HomeyCompose from '../../../lib/HomeyCompose.js';
import Log from '../../../lib/Log.js';

export const desc = 'Show development guidance for this Homey app without building it';
export const builder = (yargs) => {
  return yargs
    .example('$0 app guide', 'Show guidance for the current directory')
    .example('$0 app guide --path ./com.example.lights', 'Inspect another app');
};

function manifestText(value) {
  if (typeof value !== 'string') return '';

  // Keep manifest values on one line in the Markdown guide.
  return value.replace(/[\p{Cc}\s]+/gu, ' ').trim();
}

async function projectGuidance(appPath) {
  if (!statSync(appPath).isDirectory()) {
    throw new Error('Expected --path to point to a directory.');
  }

  const source = App.getSourceManifest({ appPath, allowMissing: true });
  const hasComposeFolder = existsSync(path.join(appPath, '.homeycompose'));

  if (!source) {
    if (hasComposeFolder) {
      return [
        '**Warning** — Found `.homeycompose/` but both `.homeycompose/app.json` and the root `app.json` are missing. Restore the editable manifest before continuing.',
      ];
    }

    return [
      'No Homey app found in this directory.',
      'Run `homey app guide --path <app-directory>` or see `homey app create --help`.',
    ];
  }

  const { manifest, isCompose } = source;
  const name = manifestText(await App.getSourceName({ appPath, manifest }));
  const version = manifestText(manifest.version);
  const id = manifestText(manifest.id);
  const identity = [name, version && `v${version}`, id && `(\`${id}\`)`].filter(Boolean);
  const platforms = Array.isArray(manifest.platforms)
    ? manifest.platforms.map(manifestText).filter(Boolean)
    : [];

  const runtime = manifest.runtime ?? 'nodejs';
  const usesTypeScript = runtime === 'nodejs' && App.usesTypeScript({ appPath });
  const details = [];
  if (runtime === 'nodejs') {
    details.push(usesTypeScript ? 'Node.js (TypeScript)' : 'Node.js');
  } else if (runtime === 'python') {
    details.push('Python');
  }
  if (Number.isInteger(manifest.sdk)) {
    details.push(`SDK v${manifest.sdk}`);
  }
  if (platforms.length) {
    details.push(platforms.join(', '));
  }

  const cli = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  details.push(`CLI ${cli.version}`);

  const hasGeneratedManifest = isCompose && Boolean(HomeyCompose.getGeneratedManifestPath(appPath));
  const lines = [`# ${identity.join(' ') || 'Homey app'}`, '', details.join(' · '), ''];

  if (isCompose) {
    lines.push('- Edit `.homeycompose/app.json`. Builds write `.homeybuild/app.json`.');

    if (hasGeneratedManifest) {
      lines.push(
        '- Validation and builds overwrite the root `app.json`.',
        '  Move manual edits into the Compose sources first.',
      );
    }
  } else if (hasComposeFolder) {
    lines.push(
      '- **Warning** — `.homeycompose/app.json` is missing. Edit the root `app.json`.',
      '  `homey app driver create` requires the Compose manifest.',
    );
  } else {
    lines.push('- Edit the root `app.json` for app metadata, drivers and Flow cards.');
  }

  if (hasComposeFolder) {
    lines.push(
      '- Drivers live in `drivers/<id>/driver.compose.json`.',
      '- App Flow cards live in `.homeycompose/flow/`.',
      '- Validation can update locales and driver views. Review the diff.',
    );
  }

  if (usesTypeScript) {
    lines.push('- Validation runs `npm run build` and preserves the previous build.');
  } else if (runtime === 'python') {
    lines.push(
      '- Run and install always rebuild. Python dependencies may require Docker.',
      '  See `homey app dependencies --help`.',
    );
  }

  lines.push(
    '',
    '## From the app root',
    '',
    '- `homey app manifest --json` shows the assembled manifest without writing files.',
    '- `homey app validate --level debug` checks your changes. Add `--json` for structured errors.',
  );

  const validationWorkflow = '.github/workflows/homey-app-validate.yml';
  if (existsSync(path.join(appPath, validationWorkflow))) {
    lines.push(`- Check \`${validationWorkflow}\` for the validation level used by CI.`);
  }

  lines.push(
    '- `homey app run` tests the app on the selected Homey.',
    '- `homey app --help` lists app commands.',
  );

  if (hasGeneratedManifest) {
    lines.push(
      '',
      '## Optional migration — delete the root `app.json`',
      '',
      'You can stop generating this file by deleting it.',
      '',
      '1. Check that imports, scripts and CI work without it.',
      '2. Use CLI 4.10.0 or later locally and in CI.',
      '3. Delete `app.json` and commit the removal if tracked.',
      '',
      'To restore it, create an empty root `app.json` and run `homey app build`.',
    );
  }

  return lines;
}

export const handler = async ({ path: appPath }) => {
  try {
    const guidance = await projectGuidance(appPath);
    Log(guidance.join('\n'));
  } catch (error) {
    Log.error(error);
    process.exitCode = 1;
  }
};
