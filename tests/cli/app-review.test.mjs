import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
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

// Run the real CLI asynchronously so the local provider can answer its request.
async function reviewWithProvider(t, args, response) {
  const { appPath, homeyHome } = await setupReview(t);
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: JSON.parse(body) });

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
  const command = ['bin/homey.mjs', 'app', 'review', '--path', appPath, '--json', ...args];
  const result = await new Promise((resolve, reject) => {
    execFile(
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

const warning = {
  kind: 'review',
  severity: 'warning',
  category: 'documentation',
  title: 'Review README',
  explanation: 'Add a description.',
};

describe('homey app review', () => {
  it('reviews a new app with OpenAI and returns a review warning as JSON with exit 0', async (t) => {
    const result = await reviewWithProvider(t, [], {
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
    const { url, body } = result.request;
    assert.equal(url, '/v1/responses');
    assert.equal(body.model, 'gpt-5.4');
    const { content } = body.input[0];
    assert.match(content[0].text, /Submission type:\*\* new app/);
    assert.match(content[0].text, /Check the fixture README\./);
    assert.match(content[0].text, /## app\.js\n/);
    assert.doesNotMatch(content[0].text, /## (env\.json|ignored\.txt)\n/);
    const images = content.filter((block) => {
      return block.type === 'input_image';
    });
    assert.equal(images.length, 4);

    assert.deepEqual(JSON.parse(result.stdout), {
      findings: [warning],
      verdict: 'request_changes',
      model: 'gpt-5.4',
      providerSessionId: 'resp_test',
      tokensUsed: { input: 25, output: 8, cacheRead: 0, cacheCreate: 0 },
    });
  });

  it('passes the selected Anthropic model and update type and exits 1 on rejection', async (t) => {
    const blocker = { ...warning, severity: 'blocker' };
    const args = ['--model', 'anthropic/claude-sonnet-4-6', '--type', 'update'];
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
  });
});
