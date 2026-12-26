import fs from 'node:fs';
import path from 'node:path';
import colors from 'colors';
import { AIReviewer } from '@homey/app-reviewer';

import Log from '../../../lib/Log.js';
import AppFactory from '../../../lib/AppFactory.js';
import AppPython from '../../../lib/AppPython.js';
import HomeyCompose from '../../../lib/HomeyCompose.js';
import { ClaudeReviewClient } from '../../../lib/app/ClaudeReviewClient.mjs';
import { CodexReviewClient } from '../../../lib/app/CodexReviewClient.mjs';
import { ReviewProgress } from '../../../lib/app/ReviewProgress.mjs';

const DEFAULT_MODEL = 'openai/gpt-6-luna';
const SUBMISSION_TYPES = ['new', 'update'];

const PROVIDER_ENV = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

const SEVERITY_STYLE = {
  blocker: (t) => colors.red.bold(t),
  warning: (t) => colors.yellow(t),
  suggestion: (t) => colors.cyan(t),
};

const VERDICT_STYLE = {
  approve: (t) => colors.green.bold(t),
  request_changes: (t) => colors.yellow.bold(t),
  reject: (t) => colors.red.bold(t),
};

export const desc = 'Run an AI review of the app against the Homey App Store guidelines';

export const builder = (yargs) => {
  return yargs
    .option('type', {
      choices: SUBMISSION_TYPES,
      default: 'new',
      description:
        'Submission type — "new" for first submission, "update" if the app is already live.',
    })
    .option('auth', {
      choices: ['api-key', 'codex', 'claude'],
      default: 'api-key',
      type: 'string',
      requiresArg: true,
      description:
        'Use a provider API key, Codex signed in with ChatGPT, or Claude Code signed in with a Claude plan.',
    })
    .option('model', {
      type: 'string',
      requiresArg: true,
      description: `Model in "<provider>/<model>" form. Defaults to ${DEFAULT_MODEL} with API keys or the selected CLI’s default model.`,
    })
    .option('json', {
      type: 'boolean',
      default: false,
      description: 'Emit machine-readable JSON instead of pretty terminal output.',
    })
    .option('verbose', {
      alias: 'v',
      type: 'boolean',
      default: false,
      description:
        'Print token counts, timings, the full list of files sent, and other diagnostics.',
    })
    .epilogue(
      [
        'Data handling:',
        "  With --auth api-key, the app's source files and images go to OpenAI or",
        '  Anthropic using your API key. With --auth codex, the Codex CLI sends them',
        '  to OpenAI using your ChatGPT account. Run "codex login" first.',
        '  With --auth claude, Claude Code sends them to Anthropic using your Claude',
        '  plan. Run "claude auth login" first. Plan limits, any enabled usage credits',
        '  and managed policies apply. Use --model anthropic/<model> or omit --model.',
        '  The reviewer skips credential files (.env, env.json, .npmrc, private keys)',
        '  and files ignored by .homeyignore/.gitignore. Secret-shaped',
        '  values found in the remaining source are replaced with [REDACTED:…] markers.',
        '  A summary of what will be sent is printed before the request; use --verbose',
        '  for the full file list.',
        '',
        'Not covered locally:',
        '  Overlap with apps already in the App Store is only checked in the official',
        '  review after submission.',
      ].join('\n'),
    );
};

export const handler = async (yargs) => {
  const controller = new AbortController();
  const { signal } = controller;
  const showProgress = !yargs.json && !process.env.HOMEY_AI_REVIEW_DRY_RUN;
  const progress = showProgress ? new ReviewProgress() : undefined;

  function cancelReview() {
    progress?.stop();
    console.error('Review cancelled.');
    controller.abort();

    // The built-in API clients don't accept an AbortSignal. Exit to close
    // their HTTP connection. Local CLIs need to finish their asynchronous cleanup.
    if (yargs.auth === 'api-key') process.exit(130);
  }

  try {
    const appPath = path.resolve(yargs.path);
    const { manifestPath } = HomeyCompose.resolveManifestSource(appPath);
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `No app.json found in ${appPath}. Run this from a Homey app directory or pass --path.`,
      );
    }

    const { auth } = yargs;
    const model = auth === 'api-key' ? (yargs.model ?? DEFAULT_MODEL) : yargs.model;
    const { reviewer, destination, cliName, provider } = createReviewer({
      auth,
      model,
      signal,
      onReviewStarted: (selectedModel) => {
        if (!progress) return;

        progress.stop();
        Log.success(`Connected to ${cliName}`);
        const resolvedModel = `${provider}/${selectedModel}`;
        warnIfUnofficialModel(resolvedModel);
        progress.start(`Reviewing app with ${resolvedModel}`);
      },
    });

    // Structural rules are the validator's job: an app that fails publish
    // validation can never reach the store review, so don't spend tokens on it.
    const manifest = await validateForPublish(appPath, { quiet: yargs.json });

    if (!yargs.json) {
      Log.info(`→ Reviewing ${manifest.id}@${manifest.version} (${yargs.type})`);
      Log.info('→ Overlap with existing App Store apps is only checked in the official review');
      if (auth === 'api-key') warnIfUnofficialModel(model);
    }

    process.once('SIGINT', cancelReview);
    progress?.start('Preparing review');
    const result = await reviewer.review({
      appPath,
      manifest,
      brandColor: manifest.brandColor,
      submissionType: yargs.type,
      images: collectImages(appPath, manifest),
      // Legacy Compose apps also assemble files into their editable root manifest.
      useLocalReviewManifest: fs.existsSync(path.join(appPath, '.homeycompose')),
      useLocalReviewImages: true,
      useLocalReviewInstructions: true,
      onExtracted: (extraction) => {
        signal.throwIfAborted();
        progress?.stop();
        reportExtraction(extraction, { destination, quiet: yargs.json, verbose: yargs.verbose });
        progress?.start(cliName ? `Connecting to ${cliName}` : `Reviewing app with ${model}`);
      },
    });

    signal.throwIfAborted();
    progress?.stop();

    if (yargs.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (progress) {
      Log.success(`Review completed in ${progress.elapsed} with ${result.model}`);
      renderResult(result, {
        duration: progress.elapsedSeconds.toFixed(1),
        verbose: yargs.verbose,
      });
    }

    // Let Node drain large reviews when stdout is piped.
    process.exitCode = result.verdict === 'reject' ? 1 : 0;
  } catch (err) {
    progress?.stop();
    if (signal.aborted) {
      process.exitCode = 130;
      return;
    }

    if (yargs.json) {
      console.error(err.message);
    } else {
      Log.error(err);
    }
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancelReview);
  }
};

function warnIfUnofficialModel(model) {
  if (model === DEFAULT_MODEL) return;

  Log(
    colors.yellow(
      `⚠  Using ${model}. Athom's official review uses "${DEFAULT_MODEL}". Results may differ.`,
    ),
  );
}

function createReviewer({ auth, model, signal, onReviewStarted }) {
  if (Array.isArray(auth)) {
    throw new Error('Specify --auth only once.');
  }

  if (Array.isArray(model)) {
    throw new Error('Specify --model only once.');
  }

  const slash = model?.indexOf('/');
  if (slash === -1) {
    throw new Error(`--model must be "<provider>/<model>" (got "${model}")`);
  }

  const provider = model?.slice(0, slash);

  if (auth === 'claude' || auth === 'codex') {
    const isClaude = auth === 'claude';
    const expectedProvider = isClaude ? 'anthropic' : 'openai';
    const vendor = isClaude ? 'Anthropic' : 'OpenAI';
    const cliName = isClaude ? 'Claude Code' : 'Codex';
    const modelName = model?.slice(slash + 1).trim();

    if (
      model !== undefined &&
      (provider !== expectedProvider || !modelName || modelName.startsWith('-'))
    ) {
      throw new Error(
        `--auth ${auth} requires an ${vendor} model. Use --model "${expectedProvider}/<model>" or omit --model.`,
      );
    }

    const Client = isClaude ? ClaudeReviewClient : CodexReviewClient;
    const client = new Client({ model: modelName, signal, onReviewStarted });

    return {
      reviewer: new AIReviewer({ client }),
      destination: `${vendor} via ${cliName}`,
      cliName,
      provider: expectedProvider,
    };
  }

  if (!Object.hasOwn(PROVIDER_ENV, provider)) {
    throw new Error(
      `Unsupported provider "${provider}". Supported: ${Object.keys(PROVIDER_ENV).join(', ')}.`,
    );
  }

  const envVar = PROVIDER_ENV[provider];

  if (!process.env[envVar] && !process.env.HOMEY_AI_REVIEW_DRY_RUN) {
    throw new Error(
      `${envVar} is not set. Create an API key and export it, e.g.:\n  export ${envVar}="sk-…"\n  homey app review`,
    );
  }

  return { reviewer: new AIReviewer({ modelString: model }), destination: provider };
}

/**
 * Same check `homey app validate` does. With --json, its progress output goes
 * to stderr so stdout stays parseable.
 */
async function validateForPublish(appPath, { quiet }) {
  const consoleLog = console.log;
  if (quiet) console.log = console.error;
  try {
    const app = AppFactory.getAppInstance(appPath);
    return await app.validateProject({
      copyAppProductionDependencies: app instanceof AppPython,
      level: 'publish',
    });
  } finally {
    console.log = consoleLog;
  }
}

/**
 * Printed before anything leaves the machine, so it is always visible what the
 * provider is about to receive.
 */
function reportExtraction(
  { files, excluded, redactions, totalSize, imagePaths, hasLocalReviewInstructions },
  { destination, quiet, verbose },
) {
  if (quiet) return;

  const action = process.env.HOMEY_AI_REVIEW_DRY_RUN ? 'selected for' : 'will be sent to';

  Log.info(
    `→ ${imagePaths.length} ${imagePaths.length === 1 ? 'image' : 'images'} selected for review`,
  );
  if (verbose || process.env.HOMEY_AI_REVIEW_DRY_RUN) {
    for (const imagePath of imagePaths) Log(colors.grey(`    ${imagePath}`));
  }

  if (hasLocalReviewInstructions) {
    Log.info('→ Local app-specific instructions loaded from .homeyreview.md');
  }

  Log.info(
    `→ ${files.length} source files (${(totalSize / 1024).toFixed(1)}KB) ${action} ${destination}`,
  );
  if (verbose) {
    for (const file of files) Log(colors.grey(`    ${file}`));
  }

  const secrets = excluded.filter((e) => e.reason === 'secret');
  if (secrets.length > 0) {
    Log(
      colors.yellow(
        `⚠  ${secrets.length} file(s) may contain credentials and were NOT sent: ${secrets
          .map((e) => e.path)
          .join(', ')}`,
      ),
    );
  }

  if (redactions.length > 0) {
    Log(
      colors.yellow(
        `⚠  Secret-shaped values were redacted in: ${redactions.map((r) => r.path).join(', ')}`,
      ),
    );
  }
}

function collectImages(appPath, manifest) {
  const images = [];
  const add = (label, rel) => {
    if (!rel) return;

    const source = path.resolve(appPath, rel.replace(/^\/+/, ''));
    images.push({ label, source });
  };

  const mImages = manifest.images || {};
  add('app imageLarge (target 500×350)', mImages.large);
  add('app imageSmall (target 250×175)', mImages.small);
  add('app imageXLarge (target 1000×700, optional)', mImages.xlarge);

  if (Array.isArray(manifest.drivers)) {
    for (const driver of manifest.drivers) {
      if (driver && driver.images && driver.images.large) {
        add(`driver "${driver.id}" imageLarge (target 500×500)`, driver.images.large);
      }
    }
  }

  if (manifest.widgets && typeof manifest.widgets === 'object') {
    for (const widgetId of Object.keys(manifest.widgets)) {
      add(`widget "${widgetId}" preview-light`, `/widgets/${widgetId}/preview-light.png`);
      add(`widget "${widgetId}" preview-dark`, `/widgets/${widgetId}/preview-dark.png`);
    }
  }

  return images;
}

function renderResult(result, { duration, verbose }) {
  const reviewFindings = result.findings.filter((f) => f.kind === 'review');
  const codeFindings = result.findings.filter((f) => f.kind === 'code');

  Log('');
  Log(colors.bold('Review findings') + colors.grey(` (${reviewFindings.length})`));
  if (reviewFindings.length === 0) {
    Log(colors.grey('  (none)'));
  } else {
    renderFindingsByCategory(reviewFindings);
  }

  if (codeFindings.length > 0) {
    Log('');
    Log(colors.bold('Code findings') + colors.grey(` (${codeFindings.length}, advisory)`));
    renderFindingsByCategory(codeFindings);
  }

  Log('');
  const verdictLabel = VERDICT_STYLE[result.verdict]
    ? VERDICT_STYLE[result.verdict](result.verdict.toUpperCase())
    : result.verdict;
  Log(`Verdict: ${verdictLabel}`);

  if (verbose) {
    const t = result.tokensUsed;
    Log('');
    Log(colors.grey(`Model: ${result.model}`));
    Log(colors.grey(`Duration: ${duration}s`));
    Log(
      colors.grey(
        `Tokens: in=${t.input} out=${t.output} cacheRead=${t.cacheRead} cacheCreate=${t.cacheCreate}`,
      ),
    );
  }
}

function renderFindingsByCategory(findings) {
  const byCategory = new Map();
  for (const f of findings) {
    if (!byCategory.has(f.category)) byCategory.set(f.category, []);
    byCategory.get(f.category).push(f);
  }
  for (const [category, items] of byCategory) {
    Log('');
    Log(colors.grey(`  [${category}]`));
    for (const f of items) {
      const style = SEVERITY_STYLE[f.severity] || ((t) => t);
      Log(`    ${style(f.severity.padEnd(10))} ${f.title}`);
      if (f.explanation)
        Log(colors.grey(`               ${wrap(f.explanation, 78, '               ')}`));
      if (f.evidence) Log(colors.grey(`               evidence: ${f.evidence}`));
      if (f.guidelineRef) Log(colors.grey(`               ref: ${f.guidelineRef}`));
    }
  }
}

function wrap(text, width, indent) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) {
      lines.push(line.trim());
      line = w;
    } else {
      line = (line + ' ' + w).trim();
    }
  }
  if (line) lines.push(line);
  return lines.join(`\n${indent}`);
}
