import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { selectAlphaVersion } from '../scripts/alpha-release.mjs';

const root = new URL('../', import.meta.url);

function workflow(file) {
  const path = new URL(`.github/workflows/${file}.yml`, root);
  return parse(readFileSync(path, 'utf8'));
}

function step(steps, command) {
  const found = steps.find(({ run, uses }) => {
    return uses === command || run?.includes(command);
  });

  assert.ok(found, `Missing workflow step for ${command}`);
  return found;
}

const release = workflow('publish-package-npm');
const alpha = release.jobs.alpha;

test('manual release defaults to an automatic alpha dry run', () => {
  const { inputs } = release.on.workflow_dispatch;
  assert.equal(release.name, '📦 Release - Create Version');
  assert.equal(inputs.channel.default, 'alpha');
  assert.deepEqual(inputs.channel.options, ['alpha', 'beta', 'stable']);
  assert.equal(inputs.dry_run.type, 'boolean');
  assert.equal(inputs.dry_run.default, true);
  assert.equal(inputs.target_version.type, 'string');
  assert.equal(inputs.version.default, 'auto');

  // Test the options actually presented to maintainers against the release script.
  const versions = { '4.6.5': {}, '4.6.6-alpha.3': {} };
  const expected = {
    auto: '4.6.6-alpha.4',
    patch: '4.6.6-alpha.4',
    minor: '4.7.0-alpha.0',
    major: '5.0.0-alpha.0',
    exact: '4.7.0-alpha.9',
  };
  assert.deepEqual(inputs.version.options, Object.keys(expected));
  for (const action of inputs.version.options) {
    const target = action === 'exact' ? expected.exact : '';
    assert.equal(selectAlphaVersion('4.6.4', action, target, versions), expected[action]);
  }
});

test('release pushes are restricted to promoted channels', () => {
  assert.deepEqual(release.on.push, { branches: ['testing', 'production'] });
  const called = workflow('npm-version');
  assert.deepEqual(Object.keys(called.on), ['workflow_call']);
  assert.equal(called.on.workflow_call.inputs.dry_run.default, true);
  assert.equal(release.jobs.version.uses, './.github/workflows/npm-version.yml');
  for (const input of ['channel', 'version', 'target_version', 'dry_run']) {
    assert.equal(release.jobs.version.with[input], '${{ inputs.' + input + ' }}');
  }
  step(called.jobs.version.steps, 'node scripts/release-summary.mjs');
  step(release.jobs.publish.steps, 'node scripts/release-summary.mjs');
});

test('alpha retries restore their version, verify the artifact and push Git only after publishing', () => {
  const { steps } = alpha;
  const restore = step(steps, 'actions/cache/restore@v5');
  const save = step(steps, 'actions/cache/save@v5');
  const prepare = step(steps, 'node scripts/alpha-release.mjs prepare');
  const status = step(steps, 'node scripts/alpha-release.mjs status');
  const record = step(steps, 'node scripts/alpha-release.mjs prepare-git');
  const publish = step(steps, 'npm publish "$PACKAGE_TARBALL" --tag alpha');
  const push = step(steps, 'git push');
  const summary = step(steps, 'node scripts/release-summary.mjs');

  assert.equal(summary.env.DIST_TAG, 'alpha');
  assert.equal(summary.env.DRY_RUN, '${{ inputs.dry_run }}');
  assert.equal(restore.with['fail-on-cache-miss'], true);
  assert.match(restore.with.key, /github\.run_id/);
  assert.equal(save.with.key, restore.with.key);
  assert.equal(restore.with.path, 'release/alpha-version.json');
  assert.equal(save.with.path, restore.with.path);
  assert.equal(record.env.UPDATE_DEVELOP, 'false');
  assert.equal(push.run, 'git push origin "refs/tags/v$VERSION"');

  assert.equal(
    record.if,
    "${{ !inputs.dry_run && steps.release.outputs.already_published == 'false' }}",
  );
  assert.equal(
    publish.if,
    "${{ !inputs.dry_run && steps.package_status.outputs.publish == 'true' }}",
  );
  assert.equal(push.if, "steps.git_release.outputs.push == 'true'");

  const order = [restore, prepare, save, status, record, publish, push, summary];
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      steps.indexOf(order[i - 1]) < steps.indexOf(order[i]),
      `Out of order: ${order[i].name}`,
    );
  }
});

test('branch builds are manual read-only artifacts', () => {
  const build = workflow('build-branch');
  assert.deepEqual(Object.keys(build.on), ['workflow_dispatch']);
  assert.deepEqual(build.permissions, { contents: 'read' });
  const { steps } = build.jobs.build;
  const upload = step(steps, 'actions/upload-artifact@v7');
  assert.equal(step(steps, 'actions/checkout@v7').with['persist-credentials'], false);
  assert.equal(upload.with['if-no-files-found'], 'error');
  for (const { run } of steps) assert.doesNotMatch(run ?? '', /npm publish|git push/);
});

test('CI covers pull requests and both maintained branches with consistent action versions', () => {
  const ci = ['test', 'lint'];
  for (const file of ci) {
    const { on } = workflow(file);
    assert.ok('pull_request' in on);
    assert.deepEqual(on.push.branches.toSorted(), ['develop', 'master']);
  }

  const files = [
    ...ci,
    'build-branch',
    'release-slack',
    'platform-notify',
    'publish-package-npm',
    'npm-version',
    'promote-release',
  ];
  for (const file of files) {
    for (const { steps = [] } of Object.values(workflow(file).jobs)) {
      for (const { uses = '' } of steps) {
        const [action, version] = uses.split('@');
        if (['actions/checkout', 'actions/setup-node'].includes(action)) {
          assert.equal(version, 'v7', `${file} uses ${uses}`);
        }
      }
    }
  }
});

test('only successful npm uploads expose a version for release notifications', () => {
  for (const job of [alpha, release.jobs.publish]) {
    const uploads = job.steps.filter(({ run }) => {
      return run?.startsWith('npm publish ') && !run.includes('--dry-run');
    });
    assert.ok(uploads.length > 0);
    for (const upload of uploads) {
      assert.match(upload.if, /steps.package_status.outputs.publish == 'true'/);
      assert.ok(job.outputs.published_version.includes(`steps.${upload.id}.outcome == 'success'`));
    }
  }
});

test('notifications use the verified version and respect beta opt-in', () => {
  const { deployment, announcement, dashboard, availability } = release.jobs;
  assert.deepEqual(availability.needs, ['alpha', 'publish']);
  assert.equal(deployment.needs, 'availability');
  assert.equal(dashboard.needs, deployment.needs);
  assert.deepEqual(announcement.needs, ['availability', 'publish']);
  assert.equal(deployment.if, "${{ !cancelled() && needs.availability.result == 'success' }}");
  assert.equal(dashboard.if, deployment.if);
  assert.equal(
    announcement.if,
    "${{ !cancelled() && needs.availability.result == 'success' && (github.ref == 'refs/heads/develop' || needs.publish.outputs.announce == 'true') }}",
  );

  for (const [job, operation] of [
    [deployment, 'deployment'],
    [announcement, 'slack-release'],
    [dashboard, 'dashboard'],
  ]) {
    assert.equal(job.uses, './.github/workflows/platform-notify.yml');
    assert.deepEqual(job.with, {
      operation,
      release_tag: 'v${{ needs.availability.outputs.version }}',
    });
  }
});

test('delivery requires a verified download of a newly uploaded package', () => {
  const { publish, availability, report } = release.jobs;

  for (const job of [alpha, publish]) {
    assert.equal(job.outputs.integrity, '${{ steps.package_status.outputs.integrity }}');
  }
  assert.ok(availability.if.includes("needs.publish.outputs.published_version != ''"));
  assert.ok(availability.if.includes("needs.alpha.outputs.published_version != ''"));
  assert.deepEqual(availability.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(availability), /npm publish|git push|secrets\./);

  const verify = step(availability.steps, 'node scripts/npm-availability.mjs');
  assert.equal(verify.env.DIST_TAG, "${{ needs.publish.outputs.dist_tag || 'alpha' }}");
  assert.equal(
    verify.env.PACKAGE_INTEGRITY,
    '${{ needs.alpha.outputs.integrity || needs.publish.outputs.integrity }}',
  );
  assert.equal(
    verify.env.VERSION,
    '${{ needs.alpha.outputs.published_version || needs.publish.outputs.published_version }}',
  );
  assert.equal(availability.outputs.version, '${{ steps.verify.outputs.version }}');
  assert.equal(report.if, availability.if);
  for (const job of ['availability', 'deployment', 'announcement', 'dashboard']) {
    assert.ok(report.needs.includes(job));
  }
});

test('changelog generation and beta announcements are opt-in and skipped on dry runs', () => {
  const { inputs } = release.on.workflow_dispatch;
  assert.equal(inputs.generate_changelog.default, false);
  assert.equal(inputs.announce_beta.default, false);
  assert.equal(release.jobs.version.with.announce_beta, '${{ inputs.announce_beta }}');
  const { changelog, publish } = release.jobs;
  assert.equal(changelog.needs, 'version');
  assert.equal(changelog.if, 'inputs.generate_changelog && !inputs.dry_run');
  assert.deepEqual(Object.keys(changelog.secrets), ['COPILOT_GITHUB_TOKEN']);
  assert.equal(changelog.with['body-hash'], '${{ needs.version.outputs.body_hash }}');
  assert.equal(changelog.with['draft-id'], '${{ needs.version.outputs.draft_id }}');
  assert.equal(
    workflow('generate-changelog.lock').on.workflow_dispatch.inputs['dry-run'].default,
    true,
  );
  const draft = step(
    workflow('npm-version').jobs.version.steps,
    'node scripts/changelog.mjs create',
  );
  assert.equal(draft.if, '${{ !inputs.dry_run }}');
  const notes = step(publish.steps, 'node scripts/announcement-eligibility.mjs');
  assert.equal(notes.id, 'notes');
  assert.equal(notes.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(publish.outputs.announce, '${{ steps.notes.outputs.announce }}');
  assert.ok(
    publish.steps.indexOf(notes) <
      publish.steps.findIndex(({ run }) => {
        return run?.startsWith('npm publish ');
      }),
  );
  assert.equal(
    workflow('promote-release').jobs.promote.if,
    "github.event_name != 'release' || !github.event.release.prerelease",
  );
});
