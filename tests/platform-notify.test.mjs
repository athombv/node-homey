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
  const reads = join(dir, 'reads');
  for (const path of [output, summary, calls, reads]) {
    writeFileSync(path, '');
  }
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash
read_response() {
  local endpoint="$1" failures="$2" response="$3"
  echo "$endpoint" >> "$READS"
  if (( $(grep -c "^$endpoint$" "$READS") <= failures )); then
    echo '{"message":"Service Unavailable"}'
    exit 1
  fi
  echo "$response"
}
case "$*" in
  *--method*POST*) echo "$*" >> "$CALLS"; echo 456 ;;
  */runs/456*) read_response status "$STATUS_FAILURES" "$RESULT" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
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
      READS: reads,
      STATUS_FAILURES: '0',
      RESULT: 'success',
      ...overrides,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return {
    result,
    reads: readFileSync(reads, 'utf8').trim().split('\n'),
    output: readFileSync(output, 'utf8'),
    summary: readFileSync(summary, 'utf8'),
    calls: readFileSync(calls, 'utf8'),
  };
}

const { name } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('sends only this package and the source run, without reading platform jobs', (t) => {
  const { result, calls, output, reads } = dispatch(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    calls.includes(
      `ref=candidate -f inputs[product]=${name} -f inputs[operation]=preview -f inputs[release_tag]=v1.2.3 -f inputs[source_run_id]=123`,
    ),
  );
  assert.equal(output, 'run_id=456\n');
  assert.deepEqual(reads, ['status']);
});

test('retries failed reads without repeating a dispatch', (t) => {
  const { result, calls, reads } = dispatch(t, { STATUS_FAILURES: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.trim().split('\n').length, 1);
  assert.deepEqual(reads, ['status', 'status']);
});

test('persistent read failures retain the run ID for recovery', (t) => {
  const { result, calls, reads, output, summary } = dispatch(t, { STATUS_FAILURES: '10' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /platform run 456/);
  assert.equal(calls.trim().split('\n').length, 1);
  assert.equal(reads.length, 4);
  assert.equal(output, 'run_id=456\n');
  assert.match(summary, /actions\/runs\/456/);
});

test('rejects unauthorized operations before contacting the platform', (t) => {
  for (const env of [
    { OPERATION: 'release' },
    { OPERATION: 'validate' },
    { OPERATION: 'unknown' },
    { GITHUB_REPOSITORY: 'other/fork' },
    { GITHUB_EVENT_NAME: 'push' },
    { OPERATION: 'deployment', GITHUB_EVENT_NAME: 'pull_request' },
    { OPERATION: 'slack-release', GITHUB_REF: 'refs/heads/production' },
    { OPERATION: 'slack-resend', GITHUB_REF: 'refs/heads/feature' },
    { OPERATION: 'dashboard', GITHUB_REF: 'refs/heads/feature' },
  ]) {
    const { result, calls } = dispatch(t, env);
    assert.equal(result.status, 1);
    assert.equal(calls, '');
  }
});

test('propagates partial failures and points operators to the platform run', (t) => {
  const { result, calls, summary, output } = dispatch(t, {
    OPERATION: 'release',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/production',
    RESULT: 'failure',
  });
  assert.equal(result.status, 1);
  assert.match(calls, /ref=master/);
  assert.match(summary, /homey-developer-platform\/actions\/runs\/456/);
  assert.equal(output, 'run_id=456\n');
});

test('uses the preview ref only for previews and passes the published version to dashboard refreshes', (t) => {
  for (const [operation, ref] of [
    ['slack-preview', 'candidate'],
    ['forum-preview', 'candidate'],
    ['slack-resend', 'master'],
    ['deployment', 'master'],
    ['slack-release', 'master'],
    ['dashboard', 'master'],
  ]) {
    const { result, calls } = dispatch(t, { OPERATION: operation });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(calls.includes(`ref=${ref} `));
    const published = operation === 'dashboard' ? `${name}@1.2.3` : '';
    assert.ok(calls.includes(`inputs[published]=${published} `));
  }
  assert.ok(
    dispatch(t, { OPERATION: 'dashboard', RELEASE_TAG: '' }).calls.includes('inputs[published]= '),
  );
});
