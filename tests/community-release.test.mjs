import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

function jobs(file) {
  const path = new URL(`../.github/workflows/${file}.yml`, import.meta.url);
  return parse(readFileSync(path, 'utf8')).jobs;
}

const { announce } = jobs('community-release');

test('only verified production uploads on latest can reach the public webhook', () => {
  const { community, report } = jobs('publish-package-npm');
  assert.deepEqual(community.needs, ['availability', 'publish']);
  assert.match(community.if, /github.ref == 'refs\/heads\/production'/);
  assert.match(community.if, /needs.availability.result == 'success'/);
  assert.match(community.if, /needs.publish.outputs.dist_tag == 'latest'/);
  assert.equal(community.with.release_tag, 'v${{ needs.availability.outputs.version }}');
  assert.equal(
    community.secrets.public_webhook,
    '${{ secrets.SLACK_HOMEY_COMMUNITY_DEVELOPERS_WEBHOOK_URL }}',
  );
  assert.ok(report.needs.includes('community'));

  const { community: preview, notify } = jobs('release-slack');
  assert.equal(preview.uses, community.uses);
  assert.equal(preview.if, "inputs.operation == 'community-preview'");
  assert.match(notify.if, /inputs.operation != 'community-preview'/);
  assert.deepEqual(preview.secrets, {
    preview_webhook: '${{ secrets.SLACK_HOMEY_COMMUNITY_HOMEY_CLI_RELEASE_TEST_WEBHOOK_URL }}',
  });
  assert.equal(community.secrets.preview_webhook, preview.secrets.preview_webhook);
  assert.match(announce.env.SLACK_IS_PREVIEW, /vars.SLACK_HOMEY_COMMUNITY_PUBLIC != 'true'/);
  const send = announce.steps.at(-1);
  assert.equal(send.with['webhook-type'], 'incoming-webhook');
  assert.match(send.with.webhook, /== 'false' && 'public_webhook' \|\| 'preview_webhook'/);
});

test('community messages use published stable notes and inherit the webhook identity', (t) => {
  if (
    !process.env.CI &&
    ['bash', 'jq'].some((bin) => {
      return spawnSync(bin, ['--version']).status !== 0;
    })
  ) {
    t.skip('Requires bash and jq');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'homey-community-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const fixture = new URL('../.github/slack/fixtures/standard.json', import.meta.url);
  const { tagName, body, url } = JSON.parse(readFileSync(fixture, 'utf8'));
  const release = {
    tag_name: tagName,
    body,
    html_url: url,
    draft: false,
    prerelease: false,
    published_at: '2026-10-01',
  };
  const gh = join(dir, 'gh');
  writeFileSync(gh, '#!/bin/sh\ncat "$RUNNER_TEMP/releases.json"\n', { mode: 0o755 });
  const render = announce.steps.find((step) => {
    return step.run?.includes('announcement.mjs published');
  });

  function prepare(tag, preview) {
    writeFileSync(join(dir, 'releases.json'), JSON.stringify([[release]]));
    execFileSync('bash', ['-ec', render.run], {
      cwd: new URL('../', import.meta.url),
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: 'athombv/node-homey',
        GITHUB_EVENT_NAME: 'push',
        RELEASE_TAG: tag,
        SLACK_IS_PREVIEW: String(preview),
      },
      stdio: 'pipe',
    });
    return JSON.parse(readFileSync(join(dir, 'community.json'), 'utf8'));
  }

  const message = prepare(tagName, false);
  assert.equal(message.unfurl_links, false);
  assert.equal(message.unfurl_media, false);
  assert.equal(message.channel, undefined);
  assert.equal(message.username, undefined);
  assert.equal(message.icon_url, undefined);
  assert.match(message.blocks[0].text.text, /Homey CLI v4\.6\.2 released/);
  assert.match(prepare(tagName, true).text, /\[TEST\]/);
  for (const tag of ['', 'v4.6.2-alpha.1', 'v4.6.2-beta.1']) {
    assert.throws(() => {
      prepare(tag, true);
    }, /require a stable/);
  }
  release.draft = true;
  assert.throws(() => {
    prepare(tagName, false);
  }, /Expected a published stable/);
});
