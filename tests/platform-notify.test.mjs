import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const file = new URL('../.github/workflows/platform-notify.yml', import.meta.url);
const { run } = parse(readFileSync(file, 'utf8')).jobs.dispatch.steps[0];

function dispatch(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'platform-notify-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const output = join(dir, 'output');
  const summary = join(dir, 'summary');
  const calls = join(dir, 'calls');
  for (const path of [output, summary, calls]) {
    writeFileSync(path, '');
  }
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash
case "$*" in
  *--method*POST*) echo "$*" >> "$CALLS"; echo 456 ;;
  */runs/456/jobs*) echo "$JOBS" ;;
  */runs/456*) echo "$RESULT" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync('bash', ['-c', run], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'athombv/node-homey',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/develop',
      GITHUB_RUN_ID: '123',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      PREVIEW_REF: 'candidate',
      OPERATION: 'preview',
      RELEASE_TAG: 'v1.2.3',
      CALLS: calls,
      RESULT: 'success',
      JOBS: JSON.stringify({
        jobs: [
          { name: 'Slack / #release-test', conclusion: 'success' },
          { name: 'Discord / #release-test', conclusion: 'success' },
        ],
      }),
      ...overrides,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return {
    result,
    output: readFileSync(output, 'utf8'),
    summary: readFileSync(summary, 'utf8'),
    calls: readFileSync(calls, 'utf8'),
  };
}

test('dispatches once with the package, source and preview ref', (t) => {
  for (const [repo, product] of [
    ['node-homey', 'homey'],
    ['node-homey-api', 'homey-api'],
    ['node-homey-mcp', '@homey/mcp'],
  ]) {
    const { result, calls, output } = dispatch(t, { GITHUB_REPOSITORY: `athombv/${repo}` });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls.trim().split('\n').length, 1);
    assert.ok(
      calls.includes(
        `ref=candidate -f inputs[product]=${product} -f inputs[operation]=preview -f inputs[release_tag]=v1.2.3 -f inputs[source_run_id]=123`,
      ),
    );
    assert.match(output, /run_id=456/);
  }
});

test('rejects unauthorized operations before contacting the platform', (t) => {
  for (const env of [
    { OPERATION: 'release' },
    { OPERATION: 'validate' },
    { OPERATION: 'unknown' },
    { GITHUB_REPOSITORY: 'other/node-homey' },
    { GITHUB_EVENT_NAME: 'push' },
  ]) {
    const { result, calls } = dispatch(t, env);
    assert.equal(result.status, 1);
    assert.equal(calls, '');
  }
});

test('partial failure on master reports both outcomes and the recovery link', (t) => {
  const { result, calls, summary, output } = dispatch(t, {
    OPERATION: 'release',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/production',
    RESULT: 'failure',
    JOBS: JSON.stringify({
      jobs: [
        { name: 'Slack / #developers', conclusion: 'success' },
        { name: 'Discord / #release-test', conclusion: 'failure' },
      ],
    }),
  });
  assert.equal(result.status, 1);
  assert.match(calls, /ref=master/);
  assert.match(summary, /homey-developer-platform\/actions\/runs\/456/);
  assert.equal(output, 'run_id=456\nslack=#developers success\ndiscord=#release-test failure\n');
});

test('a successful platform run must include every requested destination', (t) => {
  const env = { JOBS: '{"jobs":[]}' };
  assert.equal(dispatch(t, env).result.status, 1);
  assert.equal(dispatch(t, { ...env, OPERATION: 'forum-preview' }).result.status, 0);
});
