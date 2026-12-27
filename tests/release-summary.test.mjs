import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/release-summary.mjs', import.meta.url));

function summary(t, version, env) {
  const cwd = mkdtempSync(join(tmpdir(), 'homey-summary-'));
  t.after(() => {
    rmSync(cwd, { force: true, recursive: true });
  });

  const output = join(cwd, 'summary.md');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'homey', version }));
  execFileSync(process.execPath, [script], {
    cwd,
    env: {
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_SHA: 'abc123',
      GITHUB_REF_NAME: 'develop',
      GITHUB_STEP_SUMMARY: output,
      DIST_TAG: 'alpha',
      ...env,
    },
  });
  return readFileSync(output, 'utf8');
}

test('dry runs give the exact command without linking to unpublished versions', (t) => {
  const report = summary(t, '1.0.0-alpha.3', { DRY_RUN: 'true' });
  assert.match(report, /Dry run passed/);
  assert.ok(report.includes('https://github.com/example/repo/commit/abc123'));
  assert.ok(report.includes('v1.0.0-alpha.3'));
  assert.ok(report.includes('npm install --global homey@1.0.0-alpha.3'));
  assert.doesNotMatch(report, /\/tree\/v|\/v\/1|npm accepted/);
});

test('alpha publication and identical retries have different outcomes', (t) => {
  const published = summary(t, '1.0.0-alpha.1', {
    PUBLISH_NEEDED: 'true',
    GIT_RELEASE: 'true',
  });
  assert.ok(published.includes('npm install --global homey@1.0.0-alpha.1'));
  assert.ok(published.includes('https://github.com/example/repo/tree/v1.0.0-alpha.1'));
  assert.match(published, /npm accepted/);

  const existing = summary(t, '1.0.0-alpha.1', { PUBLISH_NEEDED: 'false' });
  assert.match(existing, /npm tags are unchanged/);
  assert.doesNotMatch(existing, /\/tree\/v|npm accepted/);
});

test('beta and stable preparation give promotion instructions before publication', (t) => {
  const beta = summary(t, '1.0.0-beta.2', { DIST_TAG: 'beta' });
  assert.match(beta, /testing/);
  assert.match(beta, /No beta announcement was requested/);
  assert.ok(beta.includes('npm install --global homey@1.0.0-beta.2'));

  const announced = summary(t, '1.0.0-beta.2', {
    DIST_TAG: 'beta',
    ANNOUNCE_BETA: 'true',
    RELEASE_URL: 'https://example.com/beta',
  });
  assert.match(announced, /Review and publish/);
  assert.ok(announced.includes('https://example.com/beta'));

  const stable = summary(t, '1.0.0', {
    DIST_TAG: 'latest',
    RELEASE_URL: 'https://example.com/draft',
    PROMOTION_URL: 'https://example.com/pull/42',
  });
  assert.ok(stable.includes('https://example.com/draft'));
  assert.ok(stable.includes('https://example.com/pull/42'));
  assert.doesNotMatch(beta + stable, /npm accepted|\/v\/1/);

  const published = summary(t, '1.0.0', {
    GITHUB_REF_NAME: 'production',
    DIST_TAG: 'latest',
    PUBLISH_NEEDED: 'true',
  });
  assert.ok(published.includes('https://www.npmjs.com/package/homey/v/1.0.0'));
  assert.match(published, /npm accepted/);
});
