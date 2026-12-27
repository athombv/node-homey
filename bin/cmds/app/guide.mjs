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

  const lines = ['## This project', ''];
  if (identity.length) {
    lines.push(`- ${identity.join(' ')}`);
  }
  if (platforms.length) {
    lines.push(`- Platforms · ${platforms.join(', ')}`);
  }
  if (Number.isInteger(manifest.sdk)) {
    lines.push(`- Homey Apps SDK v${manifest.sdk}`);
  }

  const runtime = manifest.runtime ?? 'nodejs';
  if (runtime === 'python') {
    lines.push(
      '- Python apps always rebuild. Preparing dependencies can require Docker.',
      '  Use `homey app dependencies --help` to manage Python packages.',
    );
  } else if (runtime === 'nodejs' && App.usesTypeScript({ appPath })) {
    lines.push('- Node.js with TypeScript. Validation runs `npm run build` into `.homeybuild/`.');
  } else if (runtime === 'nodejs') {
    lines.push('- Node.js app. Check `package.json` for project-specific scripts.');
  }

  if (runtime === 'nodejs') {
    lines.push(
      '- `homey app run --skip-build` and `homey app install --skip-build` reuse a complete build.',
      '  Validation preserves that build. Rebuild to pick up source changes.',
    );
  }

  if (isCompose) {
    lines.push(
      '- Edit `.homeycompose/app.json` for app metadata. Builds write `.homeybuild/app.json`.',
    );
    if (HomeyCompose.getGeneratedManifestPath(appPath)) {
      lines.push(
        '- The CLI regenerates the root `app.json` while it exists. Move any manual edits into the Compose sources.',
        '  To stop generating it, check imports, scripts and CI. Use CLI 4.10.0 or later everywhere, then delete the file and commit the removal if tracked.',
      );
    }
  } else if (hasComposeFolder) {
    lines.push(
      '- **Warning** — `.homeycompose/app.json` is missing. Older apps can use the root `app.json`, but `homey app driver create` requires the Compose manifest.',
    );
  } else {
    lines.push('- Edit the root `app.json` for app metadata.');
  }

  if (hasComposeFolder) {
    lines.push(
      '- Edit driver definitions in `drivers/<id>/driver.compose.json` and app Flow cards in `.homeycompose/flow/`.',
      isCompose
        ? '- Use `homey app driver create` or `homey app flow create` to add new components.'
        : '- Use `homey app flow create` to add Flow cards.',
      '- Validation can update locales and driver views. Review the resulting diff.',
    );
  } else {
    lines.push(
      '- Define drivers and Flow cards in `app.json`. Use `homey app compose` only to migrate to Homey Compose.',
    );
  }

  if (existsSync(path.join(appPath, '.github/workflows/homey-app-validate.yml'))) {
    lines.push(
      '- Check `.github/workflows/homey-app-validate.yml` for the validation level used by CI.',
    );
  }

  return lines;
}

export const handler = async ({ path: appPath }) => {
  try {
    const { version } = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    const guidance = await projectGuidance(appPath);
    const lines = [
      `# Homey app development · CLI ${version}`,
      '',
      ...guidance,
      '',
      '## Working from the app root',
      '',
      '- Inspect the current manifest with `homey app manifest --json` without building or writing files.',
      '- Run `homey app validate --level debug` after edits.',
      '- Use `homey app build` to prepare the app. Treat `.homeybuild/` as generated output.',
      '- Use `homey app run` to test on the selected Homey.',
      '- Before release, run `homey app validate --level publish` or use `--level verified` for verified apps.',
      '',
      'For automation, `homey app version` and `homey app publish` support `--json`. Check the exit status before using the result.',
      '',
      'Use `homey app --help` to discover commands and `homey app <command> --help` for options.',
      'https://apps.developer.homey.app',
    ];

    Log(lines.join('\n'));
  } catch (error) {
    Log.error(error);
    process.exitCode = 1;
  }
};
