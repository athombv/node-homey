import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

function jobs(name) {
  const file = new URL(`../.github/workflows/${name}.yml`, import.meta.url);
  return parse(readFileSync(file, 'utf8')).jobs;
}

const release = jobs('publish-package-npm');
const manual = jobs('release-slack');

function enabled(job, context) {
  return runInNewContext(job.if.replace(/^\$\{\{|\}\}$/g, ''), {
    cancelled: () => {
      return false;
    },
    ...context,
  });
}

function assertDispatch(job, operation, releaseTag) {
  assert.equal(job.uses, './.github/workflows/platform-notify.yml');
  assert.deepEqual(job.permissions, {});
  assert.deepEqual(job.with, { operation, release_tag: releaseTag });
  assert.deepEqual(job.secrets, {
    HOMEY_GITHUB_ACTIONS_BOT_PERSONAL_ACCESS_TOKEN:
      '${{ secrets.HOMEY_GITHUB_ACTIONS_BOT_PERSONAL_ACCESS_TOKEN }}',
  });
}

test('eligible stable releases require successful validation before publishing', () => {
  const { validation, publish } = release;
  assertDispatch(validation, 'validate', 'v${{ needs.eligibility.outputs.version }}');
  assert.equal(validation.needs, 'eligibility');
  assert.deepEqual(publish.needs, ['eligibility', 'validation']);
  for (const [branch, dist_tag, result, validate, upload] of [
    ['production', 'latest', 'success', true, true],
    ['production', 'latest', 'failure', true, false],
    ['production', 'latest', 'cancelled', true, false],
    ['production', 'latest', 'skipped', true, false],
    ['production', '', 'skipped', false, false],
    ['testing', 'beta', 'skipped', false, true],
    ['testing', '', 'skipped', false, false],
  ]) {
    const outputs = { dist_tag, publish: String(Boolean(dist_tag)) };
    const context = {
      github: { event_name: 'push', ref: `refs/heads/${branch}` },
      needs: {
        eligibility: { result: 'success', outputs },
        validation: { result },
      },
    };
    assert.equal(enabled(validation, context), validate);
    assert.equal(enabled(publish, context), upload);
  }
});

test('one platform run announces only a verified production release', () => {
  const { community } = release;
  assertDispatch(community, 'release', 'v${{ needs.availability.outputs.version }}');
  assert.deepEqual(community.needs, ['availability', 'publish']);
  assert.equal(release.discord, undefined);
  for (const [branch, dist_tag, result, expected] of [
    ['production', 'latest', 'success', true],
    ['production', 'latest', 'failure', false],
    ['production', 'latest', 'skipped', false],
    ['production', 'beta', 'success', false],
    ['testing', 'latest', 'success', false],
    ['develop', 'alpha', 'success', false],
  ]) {
    assert.equal(
      enabled(community, {
        github: { ref: `refs/heads/${branch}` },
        needs: { availability: { result }, publish: { outputs: { dist_tag } } },
      }),
      expected,
    );
  }
});

test('manual previews cannot dispatch release delivery or intercept internal Slack', () => {
  assertDispatch(manual.community, '${{ inputs.operation }}', '${{ inputs.release_tag }}');
  const previews = ['preview', 'community-preview', 'discord-preview', 'forum-preview'];
  for (const operation of [...previews, 'slack-preview', 'slack-resend', 'release', 'validate']) {
    const context = { github: { ref: 'refs/heads/develop' }, inputs: { operation } };
    assert.equal(enabled(manual.community, context), previews.includes(operation));
    assert.equal(enabled(manual.notify, context), operation.startsWith('slack-'));
  }
});

test('a partial delivery links to the platform run and shows both outcomes', (t) => {
  const { env, run } = release.report.steps[0];
  assert.equal(env.COMMUNITY_RUN, '${{ needs.community.outputs.run_id }}');
  assert.equal(env.SLACK, '${{ needs.community.outputs.slack || needs.community.result }}');
  assert.equal(env.DISCORD, '${{ needs.community.outputs.discord || needs.community.result }}');
  const directory = mkdtempSync(join(tmpdir(), 'notification-report-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const summary = join(directory, 'summary');
  execFileSync('bash', ['-ec', run], {
    env: {
      GITHUB_STEP_SUMMARY: summary,
      COMMUNITY_RUN: '987',
      COMMUNITY: 'failure',
      SLACK: '#release-test success',
      DISCORD: '#release-test failure',
    },
  });
  const report = readFileSync(summary, 'utf8');
  assert.ok(
    report.includes(
      '[failure](https://github.com/athombv/homey-developer-platform/actions/runs/987)',
    ),
  );
  assert.ok(report.includes('| Homey Community Slack | #release-test success |'));
  assert.ok(report.includes('| Homey Community Discord | #release-test failure |'));
});
