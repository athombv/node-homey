import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import { copyFixtureApp } from '../app/helpers.mjs';
import { createIsolatedHomeyHome, removeHomeyHome, runHomey } from './helpers.mjs';

async function setupReview(t) {
  const appPath = await copyFixtureApp(t, 'node-basic');
  const homeyHome = createIsolatedHomeyHome();
  t.after(() => {
    removeHomeyHome(homeyHome);
  });

  await writeFile(path.join(appPath, '.homeyreview.md'), 'Check the fixture README.');
  return { appPath, homeyHome };
}

async function setupCodexReview(t, config = {}) {
  const { appPath, homeyHome } = await setupReview(t);
  const fixture = new URL('../fixtures/codex.mjs', import.meta.url);
  const transcript = path.join(homeyHome, 'codex.jsonl');

  await writeFile(path.join(homeyHome, 'fake-codex.json'), JSON.stringify(config));
  if (process.platform === 'win32') {
    const packageDir = path.join(homeyHome, 'node_modules', '@openai', 'codex');
    await mkdir(path.join(packageDir, 'bin'), { recursive: true });
    await writeFile(path.join(homeyHome, 'codex.cmd'), '@exit /b 1\r\n');
    await writeFile(path.join(packageDir, 'package.json'), '{"type":"module"}');
    await copyFile(fixture, path.join(packageDir, 'bin', 'codex.js'));
  } else {
    const executable = path.join(homeyHome, 'codex');
    await copyFile(fixture, executable);
    await chmod(executable, 0o755);
    await symlink(process.execPath, path.join(homeyHome, 'node'));
  }

  function run(args, env = {}) {
    return runHomey(['app', 'review', '--path', appPath, ...args], homeyHome, {
      timeout: 30000,
      env: {
        HOME: homeyHome,
        CODEX_HOME: homeyHome,
        PATH: homeyHome,
        HOMEY_AI_REVIEW_DRY_RUN: undefined,
        OPENAI_API_KEY: undefined,
        CODEX_API_KEY: 'test',
        ANTHROPIC_API_KEY: 'test',
        OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        ...env,
      },
    });
  }

  return { run, transcript, appPath, homeyHome };
}

// Run the real CLI asynchronously so the local provider can answer its request.
async function reviewWithProvider(t, args, response) {
  const { appPath, homeyHome } = await setupReview(t);
  const requests = [];
  let cli;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: JSON.parse(body) });

    if (typeof response === 'function') {
      response(cli);
      return;
    }

    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(response));
  });
  t.after(() => {
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: homeyHome,
    HOMEY_HOME: homeyHome,
    HOMEY_SKIP_STARTUP_NOTIFIERS: '1',
    NO_UPDATE_NOTIFIER: '1',
    OPENAI_BASE_URL: `${endpoint}/v1`,
    ANTHROPIC_BASE_URL: endpoint,
    OPENAI_API_KEY: 'test',
    ANTHROPIC_API_KEY: 'test',
  };
  const command = ['bin/homey.mjs', 'app', 'review', '--path', appPath, ...args];
  const result = await new Promise((resolve, reject) => {
    cli = execFile(
      process.execPath,
      command,
      {
        cwd: path.resolve(import.meta.dirname, '../..'),
        env,
        timeout: 30000,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({ status: error?.code ?? 0, stdout, stderr });
      },
    );
  });

  assert.equal(requests.length, 1, result.stderr);
  return { ...result, request: requests[0] };
}

function assertPipedProgress({ stdout, stderr }, model) {
  assert.doesNotMatch(stdout + stderr, /\r|\[2K/);
  assert.equal(stdout.match(/Reviewing app with/g)?.length, 1);
  assert.ok(stdout.includes('Reviewing app with ' + model));
  assert.match(stdout, /Reviewing app with.*Review completed in \d+s\b.*Review findings/s);
}

const warning = {
  kind: 'review',
  severity: 'warning',
  category: 'documentation',
  title: 'Review README',
  explanation: 'Add a description.',
};

describe('homey app review', () => {
  it('reviews a new app with OpenAI and returns a review warning as JSON with exit 0', async (t) => {
    const result = await reviewWithProvider(t, ['--json'], {
      id: 'resp_test',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          name: 'submit_review',
          status: 'completed',
          arguments: JSON.stringify({ findings: [warning], verdict: 'approve' }),
        },
      ],
      usage: { input_tokens: 25, output_tokens: 8 },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /Reviewing app with|Review completed/);
    const { url, body } = result.request;
    assert.equal(url, '/v1/responses');
    assert.equal(body.model, 'gpt-6-luna');
    const { content } = body.input[0];
    assert.match(content[0].text, /Submission type:\*\* new app/);
    assert.equal(content[0].text.match(/Check the fixture README\./g)?.length, 1);
    assert.match(content[0].text, /## app\.js\n/);
    assert.doesNotMatch(content[0].text, /## (env\.json|ignored\.txt)\n/);
    const images = content.filter((block) => {
      return block.type === 'input_image';
    });
    assert.equal(images.length, 4);

    assert.deepEqual(JSON.parse(result.stdout), {
      findings: [warning],
      verdict: 'request_changes',
      model: 'gpt-6-luna',
      providerSessionId: 'resp_test',
      tokensUsed: { input: 25, output: 8, cacheRead: 0, cacheCreate: 0 },
    });
  });

  it('passes the selected Anthropic model and update type and exits 1 on rejection', async (t) => {
    const blocker = { ...warning, severity: 'blocker' };
    const args = ['--model', 'anthropic/claude-sonnet-4-6', '--type', 'update', '--json'];
    const result = await reviewWithProvider(t, args, {
      id: 'msg_test',
      stop_reason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          name: 'submit_review',
          input: { findings: [blocker], verdict: 'approve' },
        },
      ],
    });

    assert.equal(result.status, 1, result.stderr);
    const { url, body } = result.request;
    assert.equal(url, '/v1/messages');
    assert.equal(body.model, 'claude-sonnet-4-6');
    assert.match(body.messages[0].content[0].text, /Submission type:\*\* update/);

    const review = JSON.parse(result.stdout);
    assert.equal(review.verdict, 'reject');
    assert.deepEqual(review.findings, [blocker]);
    assert.equal(review.providerSessionId, 'msg_test');
  });

  it('prints the API model and elapsed time before the findings without animating pipes', async (t) => {
    const args = ['--model', 'anthropic/claude-sonnet-4-6'];
    const result = await reviewWithProvider(t, args, {
      id: 'msg_test',
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', name: 'submit_review', input: { findings: [], verdict: 'approve' } },
      ],
    });

    assert.equal(result.status, 0, result.stderr);
    assertPipedProgress(result, 'anthropic/claude-sonnet-4-6');
  });

  it(
    'cancels a pending API review on SIGINT',
    { skip: process.platform === 'win32' },
    async (t) => {
      const result = await reviewWithProvider(t, [], (cli) => {
        cli.kill('SIGINT');
      });

      assert.equal(result.status, 130, result.stderr);
      assert.match(result.stderr, /Review cancelled/);
      assert.doesNotMatch(result.stdout, /Review completed|Verdict/);
    },
  );

  it('reports files and exclusions in verbose dry runs without an API key', async (t) => {
    const { appPath, homeyHome } = await setupReview(t);
    const result = runHomey(['app', 'review', '--path', appPath, '--verbose'], homeyHome, {
      timeout: 30000,
      env: {
        HOMEY_AI_REVIEW_DRY_RUN: '1',
        OPENAI_API_KEY: '',
        OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
      },
    });

    assert.equal(result.status, 1);
    const output = result.stdout + result.stderr;
    assert.match(output, /app-specific instructions loaded/);
    assert.match(output, /app\.js\b/);
    assert.match(output, /NOT sent: env\.json/);
    assert.doesNotMatch(output, /ignored\.txt/);
    assert.match(output, /HOMEY_AI_REVIEW_DRY_RUN is set/);
    assert.doesNotMatch(output, /Connecting to Codex|Reviewing app with|Review completed/);
  });

  it('reviews via Codex without an OpenAI API key using only the extracted app content', async (t) => {
    const { run, transcript } = await setupCodexReview(t);
    const result = run(['--auth', 'codex', '--json']);

    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(
      result.stderr,
      /Connecting to Codex|Connected to Codex|Reviewing app with|Review completed/,
    );

    const review = JSON.parse(result.stdout);

    assert.equal(review.model, 'codex-default');
    assert.equal(review.providerSessionId, 'thread-1');
    assert.deepEqual(review.tokensUsed, { input: 38, cacheRead: 10, cacheCreate: 2, output: 8 });
    assert.equal(review.verdict, 'approve');
    assert.deepEqual(review.findings, []);

    const capture = await readFile(transcript, 'utf8');
    const [startup, ...requests] = capture
      .trim()
      .split('\n')
      .map((line) => {
        return JSON.parse(line);
      });
    const methods = requests.map((request) => {
      return request.method;
    });

    assert.deepEqual(startup.args, ['app-server', '--stdio']);
    assert.deepEqual(startup.apiKeys, []);
    assert.equal(existsSync(startup.cwd), false);
    assert.deepEqual(methods, [
      'initialize',
      'initialized',
      'account/read',
      'thread/start',
      'turn/start',
    ]);
    const thread = requests[3].params;

    assert.equal(thread.model, undefined);
    assert.equal(thread.modelProvider, 'openai');
    assert.equal(thread.allowProviderModelFallback, false);
    assert.equal(thread.ephemeral, true);
    assert.equal(thread.isolatedDynamicTools, true);
    assert.deepEqual(thread.dynamicTools, []);
    assert.deepEqual(thread.environments, []);
    assert.match(thread.developerInstructions, /Homey App Store/i);

    const { threadId, input, outputSchema } = requests[4].params;
    const finding = outputSchema.properties.findings.items;

    assert.equal(threadId, 'thread-1');
    assert.equal(outputSchema.additionalProperties, false);
    assert.equal(finding.additionalProperties, false);
    assert.deepEqual(finding.required.toSorted(), Object.keys(finding.properties).sort());
    assert.deepEqual(finding.properties.guidelineRef.type, ['string', 'null']);

    const text = input
      .map((block) => {
        return block.text;
      })
      .join('\n');

    assert.equal(text.match(/Check the fixture README\./g)?.length, 1);
    assert.match(text, /## app\.js\n/);
    assert.match(text, /class TestApp/);
    assert.doesNotMatch(
      capture,
      /FIXTURE_SECRET|not-a-real-secret|This file must not be included in a build/,
    );

    const images = input.filter((block) => {
      return block.type === 'image';
    });

    assert.equal(images.length, 4);

    for (const image of images) {
      assert.match(image.url, /^data:image\/[^;]+;base64,/);
    }
  });

  it('shows the resolved Codex model and elapsed time without animating pipes', async (t) => {
    const { run } = await setupCodexReview(t);
    const result = run(['--auth', 'codex']);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Connecting to Codex.*Connected to Codex.*Reviewing app with/s);
    assert.ok(result.stdout.includes('official review uses "openai/gpt-6-luna"'));
    assertPipedProgress(result, 'openai/codex-default');
  });

  it(
    'stops Codex and removes its temporary directory on SIGINT',
    { skip: process.platform === 'win32' },
    async (t) => {
      const { transcript, appPath, homeyHome } = await setupCodexReview(t, { holdTurn: true });
      const args = ['bin/homey.mjs', 'app', 'review', '--path', appPath, '--auth', 'codex'];
      const cli = spawn(process.execPath, args, {
        cwd: path.resolve(import.meta.dirname, '../..'),
        env: {
          PATH: homeyHome,
          HOME: homeyHome,
          HOMEY_HOME: homeyHome,
          HOMEY_SKIP_STARTUP_NOTIFIERS: '1',
          NO_UPDATE_NOTIFIER: '1',
        },
        timeout: 30000,
      });

      const exit = once(cli, 'close');
      const stderr = text(cli.stderr);
      const lines = createInterface({ input: cli.stdout });
      for await (const line of lines) {
        if (line.includes('Reviewing app with openai/codex-default')) cli.kill('SIGINT');
        assert.doesNotMatch(line, /Review completed|Verdict/);
      }

      const [status] = await exit;
      const errorOutput = await stderr;
      assert.equal(status, 130, errorOutput);
      assert.match(errorOutput, /Review cancelled/);

      const capture = await readFile(transcript, 'utf8');
      const startup = JSON.parse(capture.split('\n', 1)[0]);
      assert.equal(existsSync(startup.cwd), false);
      assert.throws(
        () => {
          process.kill(startup.pid, 0);
        },
        { code: 'ESRCH' },
      );
    },
  );

  it('omits ignored images from the Codex request and previews only selected image paths', async (t) => {
    const { run, transcript, appPath } = await setupCodexReview(t);
    await appendFile(path.join(appPath, '.gitignore'), '\n/assets/images/large.png\n');
    const dryRun = run(['--auth', 'codex'], { HOMEY_AI_REVIEW_DRY_RUN: '1' });
    assert.equal(dryRun.status, 1);
    assert.equal(existsSync(transcript), false);

    const result = run(['--auth', 'codex', '--verbose']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const output of [dryRun.stdout, result.stdout]) {
      assert.match(output, /1 image selected for review/);
      assert.ok(output.includes('assets/images/small.png'));
      assert.ok(!output.includes('assets/images/large.png'));
    }

    const capture = await readFile(transcript, 'utf8');
    const turn = JSON.parse(capture.trim().split('\n').at(-1));
    const images = turn.params.input.filter((block) => {
      return block.type === 'image';
    });
    // Two bundled references and only the selected app image.
    assert.equal(images.length, 3);
    const selected = await readFile(path.join(appPath, 'assets/images/small.png'), 'base64');
    const ignored = await readFile(path.join(appPath, 'assets/images/large.png'), 'base64');
    assert.equal(images.at(-1).url, `data:image/png;base64,${selected}`);
    assert.ok(!capture.includes(ignored));
  });

  it('does not report or submit whitespace-only local instructions', async (t) => {
    const { run, transcript, appPath } = await setupCodexReview(t);
    await writeFile(path.join(appPath, '.homeyreview.md'), ' \t\n ');
    const result = run(['--auth', 'codex', '--verbose']);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /app-specific instructions loaded/);
    const capture = await readFile(transcript, 'utf8');
    assert.doesNotMatch(capture, /## Local app review instructions/);
  });

  it('uses the redacted local instructions once and reports the redaction', async (t) => {
    const { run, transcript, appPath } = await setupCodexReview(t);
    const syntheticKey = 'sk-proj-AbCdEf0123456789AbCdEf0123456789';
    await writeFile(path.join(appPath, '.homeyreview.md'), `Check the README. ${syntheticKey}`);

    const result = run(['--auth', 'codex', '--verbose']);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 0, output);
    assert.match(output, /redacted in: \.homeyreview\.md/);
    const capture = await readFile(transcript, 'utf8');
    assert.equal(capture.match(/Check the README\./g)?.length, 1);
    assert.match(capture, /\[REDACTED:openai-key\]/);
    assert.ok(!capture.includes(syntheticKey));
  });

  it('leaves ignored local instructions out of both the file list and the Codex request', async (t) => {
    for (const ignoreFile of ['.homeyignore', '.gitignore']) {
      const { run, transcript, appPath } = await setupCodexReview(t);
      await appendFile(path.join(appPath, ignoreFile), '\n.homeyreview.md\n');

      const result = run(['--auth', 'codex', '--verbose']);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 0, output);
      assert.doesNotMatch(output, /app-specific instructions loaded|\.homeyreview\.md/);
      const capture = await readFile(transcript, 'utf8');
      assert.doesNotMatch(capture, /Check the fixture README\.|## Local app review instructions/);
    }
  });

  it('derives the verdict from Codex findings and removes null optional fields', async (t) => {
    const blocker = { ...warning, severity: 'blocker' };
    const text = JSON.stringify({
      findings: [{ ...blocker, guidelineRef: null, evidence: null }],
      verdict: 'approve',
    });
    const { run } = await setupCodexReview(t, { text });
    const result = run(['--auth', 'codex', '--json']);

    assert.equal(result.status, 1, result.stderr);
    const review = JSON.parse(result.stdout);
    assert.deepEqual(review.findings, [blocker]);
    assert.equal(review.verdict, 'reject');
  });

  it('drains large piped reviews before exiting in JSON and terminal modes', async (t) => {
    // Exceed the pipe buffer while staying below spawnSync's 1 MiB capture limit.
    const findings = [{ ...warning, explanation: warning.explanation.repeat(40_000) }];
    const text = JSON.stringify({ findings, verdict: 'request_changes' });
    const { run } = await setupCodexReview(t, { text });

    const json = run(['--auth', 'codex', '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).findings, findings);

    const terminal = run(['--auth', 'codex']);
    assert.equal(terminal.status, 0, terminal.stderr);
    assert.match(terminal.stdout, /Verdict: .*REQUEST_CHANGES/);
  });

  it('requires an installed Codex CLI', async (t) => {
    const { run } = await setupCodexReview(t);
    const result = run(['--auth', 'codex'], { PATH: '' });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /Install Codex CLI/);
  });

  it('stops before sending app files if ChatGPT sign-in or isolation is unavailable', async (t) => {
    for (const [config, expected] of [
      [{ account: 'apiKey' }, /codex login/],
      [{ isolated: false }, /isolated OpenAI review/],
      [{ provider: 'other' }, /isolated OpenAI review/],
    ]) {
      const { run, transcript } = await setupCodexReview(t, config);
      const result = run(['--auth', 'codex'], { OPENAI_API_KEY: 'test' });

      assert.equal(result.status, 1);
      assert.match(result.stdout + result.stderr, expected);
      assert.doesNotMatch(result.stdout + result.stderr, /Reviewing app with|Review completed/);
      assert.doesNotMatch(await readFile(transcript, 'utf8'), /turn\/start|class TestApp/);
    }
  });

  it('rejects partial or malformed Codex reviews without printing model output', async (t) => {
    for (const [config, expected] of [
      [{ status: 'failed' }, /Codex usage limit/],
      [{ text: 'private-output' }, /JSON review/],
      [{ text: '{}' }, /incomplete review/],
    ]) {
      const { run } = await setupCodexReview(t, config);
      const result = run(['--auth', 'codex', '--json']);

      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, expected);
      assert.doesNotMatch(result.stderr, /private-output/);
    }
  });

  it('explains the Codex input limit without printing the raw error', async (t) => {
    const { run } = await setupCodexReview(t, {
      turnError: {
        code: -32602,
        message: 'private-output',
        data: { input_error_code: 'input_too_large', max_chars: 1048576, actual_chars: 1050024 },
      },
    });
    const result = run(['--auth', 'codex', '--json']);
    const output = result.stdout + result.stderr;

    assert.equal(result.status, 1);
    assert.match(output, /1050024/);
    assert.match(output, /1048576/);
    assert.match(output, /\.homeyignore/);
    assert.doesNotMatch(output, /private-output|login/i);
  });

  it('forwards proxy settings and resolves CA paths before starting Codex in a temporary directory', async (t) => {
    const proxies = {
      HTTP_PROXY: 'http://localhost:8001',
      HTTPS_PROXY: 'http://localhost:8002',
      ALL_PROXY: 'http://localhost:8003',
      NO_PROXY: 'localhost',
    };
    if (process.platform !== 'win32') {
      proxies.https_proxy = 'http://localhost:8004';
      proxies.no_proxy = '127.0.0.1';
    }

    const root = path.resolve(import.meta.dirname, '../..');
    const caPath = path.join('certs', 'company root.pem');
    const settings = {
      ...proxies,
      CODEX_CA_CERTIFICATE: caPath,
      SSL_CERT_FILE: path.join(root, 'ssl.pem'),
    };
    const expectedEnv = { ...settings, CODEX_CA_CERTIFICATE: path.resolve(root, caPath) };
    const { run, transcript } = await setupCodexReview(t, { expectedEnv });
    const result = run(['--auth', 'codex', '--json'], settings);

    assert.equal(result.status, 0, result.stderr + result.stdout);
    const capture = await readFile(transcript, 'utf8');
    const startup = JSON.parse(capture.split('\n', 1)[0]);
    assert.equal(startup.environmentMatches, true);
    assert.deepEqual(startup.providerOverrides, []);
  });

  it('does not start Codex in a dry run', async (t) => {
    const { run, transcript } = await setupCodexReview(t);
    const result = run(['--auth', 'codex', '--verbose'], { HOMEY_AI_REVIEW_DRY_RUN: '1' });
    const output = result.stdout + result.stderr;

    assert.equal(result.status, 1, output);
    assert.match(output, /selected for OpenAI via Codex/);
    assert.match(output, /HOMEY_AI_REVIEW_DRY_RUN is set/);
    assert.doesNotMatch(output, /Connecting to Codex|Reviewing app with|Review completed/);
    assert.equal(existsSync(transcript), false);
  });

  it('uses the selected Codex model even when an OpenAI API key is configured', async (t) => {
    const { run, transcript } = await setupCodexReview(t);
    const result = run(['--auth', 'codex', '--model', 'openai/gpt-5.3-codex', '--json'], {
      OPENAI_API_KEY: 'test',
    });

    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).model, 'gpt-5.3-codex');

    const capture = await readFile(transcript, 'utf8');
    const startup = JSON.parse(capture.split('\n', 1)[0]);
    assert.deepEqual(startup.apiKeys, []);
  });

  it('rejects invalid authentication and Codex models before starting a review', async (t) => {
    const { run, transcript } = await setupCodexReview(t);
    const invalidOptions = [
      [['--auth', 'unknown'], /Invalid values/],
      [['--auth', 'codex', '--auth', 'api-key'], /Specify --auth only once/],
      [['--auth', 'codex', '--model', 'anthropic/claude-sonnet-4-6'], /--auth codex requires/],
      [['--auth', 'codex', '--model', 'openai/   '], /--auth codex requires/],
      [['--auth', 'codex', '--model', 'gpt-6-luna'], /--model must be/],
      [['--auth', 'api-key'], /OPENAI_API_KEY is not set/],
    ];

    for (const [args, expected] of invalidOptions) {
      const result = run(args);

      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stdout + result.stderr, expected, args.join(' '));
    }

    assert.equal(existsSync(transcript), false);
  });
});
