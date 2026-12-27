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

test('verification identifies the exact alpha upload even if the Git tag push fails', () => {
  const { alpha, availability } = release;
  assert.equal(
    alpha.outputs.published_version,
    "${{ steps.upload.outcome == 'success' && steps.release.outputs.version || '' }}",
  );
  const base = 'Verify the npm tag and download';
  for (const [alphaVersion, promotedVersion, expectedName] of [
    ['1.2.3-alpha.4', '', base + ' (v1.2.3-alpha.4)'],
    ['1.2.3-alpha.5', '', base + ' (v1.2.3-alpha.5)'],
    ['', '1.2.3-beta.1', base],
    ['', '1.2.3', base],
  ]) {
    const needs = {
      alpha: {
        result: alphaVersion ? 'failure' : 'skipped',
        outputs: { published_version: alphaVersion },
      },
      publish: {
        result: promotedVersion ? 'success' : 'skipped',
        outputs: { published_version: promotedVersion },
      },
    };
    assert.equal(enabled(availability, { needs }), true);
    const name = availability.name.replace(/\$\{\{(.+?)\}\}/g, (_, expression) => {
      return runInNewContext(expression, {
        needs,
        format(pattern, value) {
          return pattern.replace('{0}', value);
        },
      });
    });
    assert.equal(name, expectedName);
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

test('manual previews and resends have separate guards from automatic delivery', () => {
  assertDispatch(manual.community, '${{ inputs.operation }}', '${{ inputs.release_tag }}');
  assertDispatch(manual.notify, '${{ inputs.operation }}', '${{ inputs.release_tag }}');
  const previews = ['preview', 'community-preview', 'discord-preview', 'forum-preview'];
  const internal = ['slack-preview', 'slack-resend'];
  for (const operation of [
    ...previews,
    ...internal,
    'release',
    'validate',
    'deployment',
    'slack-release',
  ]) {
    const context = { github: { ref: 'refs/heads/develop' }, inputs: { operation } };
    assert.equal(enabled(manual.community, context), previews.includes(operation));
    assert.equal(enabled(manual.notify, context), internal.includes(operation));
    context.github.ref = 'refs/heads/production';
    assert.equal(enabled(manual.notify, context), false);
  }
});

test('only verified releases trigger internal notifications and dashboard refreshes', () => {
  const tag = 'v${{ needs.availability.outputs.version }}';
  assertDispatch(release.deployment, 'deployment', tag);
  assertDispatch(release.announcement, 'slack-release', tag);
  assertDispatch(release.dashboard, 'dashboard', tag);
  assertDispatch(jobs('platform-refresh').dispatch, 'dashboard', "${{ inputs.version || '' }}");
  for (const result of ['success', 'failure', 'skipped']) {
    const context = {
      github: { ref: 'refs/heads/testing' },
      needs: { availability: { result }, publish: { outputs: { announce: 'false' } } },
    };
    assert.equal(enabled(release.deployment, context), result === 'success');
    assert.equal(enabled(release.dashboard, context), result === 'success');
    assert.equal(enabled(release.announcement, context), false);
    context.needs.publish.outputs.announce = 'true';
    assert.equal(enabled(release.announcement, context), result === 'success');
  }
});

test('release summary links each dispatch without relying on private job names', (t) => {
  const { env, run } = release.report.steps[0];
  const directory = mkdtempSync(join(tmpdir(), 'notification-report-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const summary = join(directory, 'summary');
  const inputs = { GITHUB_STEP_SUMMARY: summary };
  const links = [];
  for (const job of ['community', 'deployment', 'announcement', 'dashboard']) {
    const key = job.toUpperCase();
    const id = String(987 + links.length);
    assert.equal(env[key + '_RUN'], `\${{ needs.${job}.outputs.run_id }}`);
    inputs[key + '_RUN'] = id;
    inputs[key] = job === 'community' ? 'failure' : 'success';
    links.push(
      `[${inputs[key]}](https://github.com/athombv/homey-developer-platform/actions/runs/${id})`,
    );
  }
  execFileSync('bash', ['-ec', run], { env: inputs });
  const report = readFileSync(summary, 'utf8');
  for (const link of links) {
    assert.ok(report.includes(link), link);
  }
});
