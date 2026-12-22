import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { selectAlphaVersion } from '../scripts/alpha-release.mjs';

// Keep this contract identical across Homey API, CLI and MCP.
const root = new URL('../', import.meta.url);
const { name } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const alphaOnly = name === '@homey/mcp';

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
const alpha = alphaOnly ? release.jobs.publish : release.jobs.alpha;

test('manual release defaults to an automatic alpha dry run', () => {
  const { inputs } = release.on.workflow_dispatch;
  assert.equal(release.name, '📦 Release - Create Version');
  assert.equal(inputs.channel.default, 'alpha');
  assert.deepEqual(inputs.channel.options, alphaOnly ? ['alpha'] : ['alpha', 'beta', 'stable']);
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
  if (alphaOnly) {
    assert.deepEqual(Object.keys(release.on), ['workflow_dispatch']);
    return;
  }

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
  assert.equal(record.env.UPDATE_DEVELOP, String(alphaOnly));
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

test('Slack defaults to a preview and passes channel routing separately from selection', () => {
  const slack = workflow('release-slack');
  assert.deepEqual(Object.keys(slack.on), ['workflow_dispatch']);
  const { operation } = slack.on.workflow_dispatch.inputs;
  assert.equal(operation.default, 'slack-preview');
  assert.deepEqual(operation.options, ['slack-preview', 'slack-resend']);

  const { steps } = slack.jobs.notify;
  const select = step(steps, 'node .github/slack/announcement.mjs');
  const render = step(steps, 'node .github/slack/release.mjs');
  assert.equal(select.env.OPERATION, '${{ inputs.operation }}');
  assert.equal(select.env.RELEASE_TAG, '${{ inputs.release_tag }}');
  assert.equal(render.env.OPERATION, select.env.OPERATION);
  assert.equal(
    render.env.SLACK_TEST_CHANNEL_ID,
    '${{ vars.SLACK_DEVELOPMENT_SLACK_TEST_CHANNEL_ID }}',
  );
  assert.equal(
    render.env.SLACK_PRODUCTION_CHANNEL_ID,
    '${{ vars.SLACK_TESTING_HOMEY_DEVELOPER_PLATFORM_CHANNEL_ID }}',
  );
});

test('CI covers pull requests and both maintained branches with consistent action versions', () => {
  const ci = alphaOnly ? ['ci'] : ['test', 'lint'];
  for (const file of ci) {
    const { on } = workflow(file);
    assert.ok('pull_request' in on);
    assert.deepEqual(on.push.branches.toSorted(), ['develop', 'master']);
  }

  const files = [...ci, 'build-branch', 'release-slack', 'publish-package-npm'];
  if (!alphaOnly) files.push('npm-version', 'promote-release');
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

test('Slack trims the selected channel and rejects invalid destinations before delivery', (t) => {
  if (
    !process.env.CI &&
    (spawnSync('jq', ['--version']).status !== 0 || spawnSync('bash', ['--version']).status !== 0)
  ) {
    t.skip('Requires the workflow runner tools bash and jq');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'homey-slack-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const fixture = new URL('.github/slack/fixtures/alpha.json', root);
  copyFileSync(fixture, join(dir, 'announcement.json'));

  // Run only the local rendering step, without credentials or a Slack client.
  const { steps } = workflow('release-slack').jobs.notify;
  const render = step(steps, 'node .github/slack/release.mjs');
  function payload(operation, previewId, announcementId) {
    execFileSync('bash', ['-ec', render.run], {
      cwd: root,
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        OPERATION: operation,
        SLACK_TEST_CHANNEL_ID: previewId,
        SLACK_PRODUCTION_CHANNEL_ID: announcementId,
      },
    });
    return JSON.parse(readFileSync(join(dir, 'slack-release-notification.json'), 'utf8'));
  }

  const preview = payload('slack-preview', ' CTEST123 ', 'CPROD123');
  assert.equal(preview.channel, 'CTEST123');
  assert.match(preview.text, /^\[TEST\]/);
  const resend = payload('slack-resend', 'CTEST123', ' CPROD123\t');
  assert.equal(resend.channel, 'CPROD123');
  assert.doesNotMatch(resend.text, /^\[TEST\]/);
  assert.throws(() => {
    payload('slack-preview', '   ', 'CPROD123');
  });
  assert.throws(() => {
    payload('slack-resend', 'CTEST123', 'CONE CTWO');
  });
});

test('only successful npm uploads expose a version for the Slack jobs', () => {
  const { deployment, announcement, publish } = release.jobs;
  const jobs = alphaOnly ? [alpha] : [alpha, publish];
  for (const job of jobs) {
    const uploads = job.steps.filter(({ run }) => {
      return run?.startsWith('npm publish ') && !run.includes('--dry-run');
    });
    assert.ok(uploads.length > 0);
    for (const upload of uploads) {
      assert.match(upload.if, /steps.package_status.outputs.publish == 'true'/);
      assert.ok(job.outputs.published_version.includes(`steps.${upload.id}.outcome == 'success'`));
    }
    assert.doesNotMatch(JSON.stringify(job), /SLACK_HOMEY_GITHUB_APP/);
  }

  const expectedNeeds = alphaOnly ? 'publish' : ['alpha', 'publish'];
  assert.deepEqual(deployment.needs, expectedNeeds);
  assert.deepEqual(announcement.needs, expectedNeeds);
  assert.equal(
    deployment.steps[0].env.CHANNEL,
    '${{ vars.SLACK_DEVELOPMENT_NOTIFICATIONS_CHANNEL_ID }}',
  );
  assert.ok(deployment.steps[1].with.payload.includes('steps.destination.outputs.channel'));
  assert.doesNotMatch(deployment.steps[1].with.payload, /changelog|release.body/i);

  const prepare = step(announcement.steps, 'node .github/slack/release.mjs');
  assert.equal(
    prepare.env.CHANNEL,
    '${{ vars.SLACK_TESTING_HOMEY_DEVELOPER_PLATFORM_CHANNEL_ID }}',
  );
  for (const job of [deployment, announcement]) {
    assert.ok(job.if.includes("needs.publish.outputs.published_version != ''"));
    if (!alphaOnly) assert.ok(job.if.includes("needs.alpha.outputs.published_version != ''"));
  }
  if (!alphaOnly) {
    assert.match(
      announcement.if,
      /needs.publish.outputs.announce == 'true' && needs.publish.outputs/,
    );
    assert.doesNotMatch(deployment.if, /github.ref/);
  }
});

test('the automatic alpha uses the short message and the new testing channel', (t) => {
  if (
    !process.env.CI &&
    (spawnSync('jq', ['--version']).status !== 0 || spawnSync('bash', ['--version']).status !== 0)
  ) {
    t.skip('Requires the workflow runner tools bash and jq');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'homey-alpha-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const output = join(dir, 'deployment-output');
  const normalize = release.jobs.deployment.steps[0];
  execFileSync('bash', ['-ec', normalize.run], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, CHANNEL: 'CDEPLOY ' },
  });
  assert.equal(readFileSync(output, 'utf8'), 'channel=CDEPLOY\n');
  const prepare = step(release.jobs.announcement.steps, 'node .github/slack/release.mjs');
  execFileSync('bash', ['-ec', prepare.run], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: dir,
      VERSION: '1.2.3-alpha.4',
      CHANNEL: 'CPLATFORM',
    },
  });
  const payload = JSON.parse(readFileSync(join(dir, 'slack-release-notification.json'), 'utf8'));
  assert.equal(payload.channel, 'CPLATFORM');
  assert.equal(payload.username, 'Homey Developer Platform');
  assert.match(payload.icon_url, /^https:\/\/raw\.githubusercontent\.com\/athombv\/node-homey\//);
  assert.equal(payload.blocks.length, 1);
  assert.ok(payload.text.includes(`https://www.npmjs.com/package/${name}/v/1.2.3-alpha.4`));
  assert.doesNotMatch(payload.text, /Preview|changelog/i);
});

test('the dashboard follows npm deployments, including betas, independently of Slack delivery', () => {
  const { dashboard, deployment } = release.jobs;
  assert.equal(dashboard.if, deployment.if);
  assert.deepEqual(dashboard.needs, deployment.needs);
  assert.equal(dashboard.uses, './.github/workflows/platform-refresh.yml');
  assert.ok(dashboard.with.version.includes('needs.publish.outputs.published_version'));
  if (!alphaOnly)
    assert.ok(dashboard.with.version.includes('needs.alpha.outputs.published_version'));

  const { dispatch } = workflow('platform-refresh').jobs;
  assert.equal(dispatch.steps.length, 1);
  const [send] = dispatch.steps;
  assert.equal(send.uses, undefined);
  assert.ok(
    send.run.includes(
      'repos/athombv/homey-developer-platform/actions/workflows/dashboard.yml/dispatches',
    ),
  );
  assert.ok(send.run.includes(`published="${name}@$VERSION"`));
  assert.ok(send.run.includes('-f ref=master'));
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
  const notes = step(publish.steps, 'node .github/slack/announcement.mjs promotion');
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
