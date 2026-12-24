import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

function workflow(file) {
  const path = new URL(`../.github/workflows/${file}.yml`, import.meta.url);
  return parse(readFileSync(path, 'utf8'));
}

const communityRelease = workflow('community-release');
const { announce } = communityRelease.jobs;
const { community, discord, report } = workflow('publish-package-npm').jobs;

test('only verified production uploads on latest can reach the public webhook', () => {
  assert.deepEqual(community.needs, ['availability', 'publish']);
  assert.match(community.if, /github.ref == 'refs\/heads\/production'/);
  assert.match(community.if, /needs.availability.result == 'success'/);
  assert.match(community.if, /needs.publish.outputs.dist_tag == 'latest'/);
  assert.equal(community.with.release_tag, 'v${{ needs.availability.outputs.version }}');
  assert.equal(community.with.platform, 'slack');
  assert.equal(community.with.public_enabled, "${{ vars.SLACK_HOMEY_COMMUNITY_PUBLIC == 'true' }}");
  assert.equal(
    community.secrets.public_webhook,
    '${{ secrets.SLACK_HOMEY_COMMUNITY_DEVELOPERS_WEBHOOK_URL }}',
  );
  assert.ok(report.needs.includes('community'));
  assert.deepEqual(discord.needs, community.needs);
  assert.equal(discord.if, community.if);
  assert.equal(discord.uses, community.uses);
  assert.equal(discord.with.release_tag, community.with.release_tag);
  assert.equal(discord.with.platform, 'discord');
  assert.equal(discord.with.public_enabled, "${{ vars.DISCORD_HOMEY_COMMUNITY_PUBLIC == 'true' }}");
  assert.equal(
    discord.secrets.public_webhook,
    '${{ secrets.DISCORD_HOMEY_COMMUNITY_DEVELOPERS_WEBHOOK_URL }}',
  );
  assert.ok(report.needs.includes('discord'));
  assert.equal(communityRelease.on.workflow_call.inputs.public_enabled.default, false);
  assert.match(announce.env.IS_PREVIEW, /github.event_name != 'push'/);
  assert.match(announce.env.IS_PREVIEW, /github.ref != 'refs\/heads\/production'/);
  assert.match(announce.env.IS_PREVIEW, /!inputs.public_enabled/);
});

test('each manual community preview has only its private webhook and skips internal Slack', () => {
  const { community: preview, discord: discordPreview, notify } = workflow('release-slack').jobs;
  assert.equal(preview.uses, community.uses);
  assert.equal(preview.if, "inputs.operation == 'community-preview'");
  assert.equal(preview.with.platform, 'slack');
  assert.equal(
    notify.if,
    "github.ref == 'refs/heads/develop' && (inputs.operation == 'slack-preview' || inputs.operation == 'slack-resend')",
  );
  assert.deepEqual(preview.secrets, {
    preview_webhook: '${{ secrets.SLACK_HOMEY_COMMUNITY_RELEASE_TEST_WEBHOOK_URL }}',
  });
  assert.equal(community.secrets.preview_webhook, preview.secrets.preview_webhook);
  assert.equal(discordPreview.uses, discord.uses);
  assert.equal(discordPreview.if, "inputs.operation == 'discord-preview'");
  assert.deepEqual(discordPreview.with, {
    platform: 'discord',
    release_tag: '${{ inputs.release_tag }}',
  });
  assert.deepEqual(discordPreview.secrets, {
    preview_webhook: '${{ secrets.DISCORD_HOMEY_COMMUNITY_RELEASE_TEST_WEBHOOK_URL }}',
  });
  assert.equal(discord.secrets.preview_webhook, discordPreview.secrets.preview_webhook);
  const send = announce.steps.find((step) => {
    return step.uses?.startsWith('slackapi/');
  });
  assert.equal(send.if, "inputs.platform == 'slack'");
  assert.equal(send.with['webhook-type'], 'incoming-webhook');
  assert.match(
    send.with.webhook,
    /env.IS_PREVIEW == 'false' && 'public_webhook' \|\| 'preview_webhook'/,
  );
  const sendDiscord = announce.steps.find((step) => {
    return step.run?.includes('.github/discord/release.mjs');
  });
  assert.equal(sendDiscord.if, "inputs.platform == 'discord'");
  assert.equal(sendDiscord.env.DISCORD_WEBHOOK_URL, send.with.webhook);
});

test('community messages use published stable notes and inherit the webhook identity', (t) => {
  if (!process.env.CI && spawnSync('bash', ['--version']).status !== 0) {
    t.skip('Requires bash');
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
  const load = announce.steps.find((step) => {
    return step.run?.includes('announcement.mjs published');
  });
  const render = announce.steps.find((step) => {
    return step.run?.includes('slack/release.mjs');
  });
  assert.equal(render.env.SLACK_IS_PREVIEW, '${{ env.IS_PREVIEW }}');

  function prepare(tag, preview) {
    writeFileSync(join(dir, 'releases.json'), JSON.stringify([[release]]));
    execFileSync('bash', ['-ec', [load.run, render.run].join('\n')], {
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
  assert.deepEqual(
    message.blocks.map((block) => {
      return block.type;
    }),
    ['header', 'markdown', 'divider', 'section', 'actions'],
  );
  const npmButton = message.blocks[4].elements.at(-1);
  assert.equal(npmButton.text.text, 'View on npm');
  assert.equal(message.text, `${message.blocks[0].text.text} · ${npmButton.url}`);
  assert.equal(message.blocks[3].text.verbatim, true);
  assert.equal(npmButton.url, 'https://www.npmjs.com/package/homey/v/4.6.2');
  assert.equal(message.blocks[4].elements[0].url, url);
  assert.match(message.blocks[1].text, /Logout on refresh failure/);
  assert.ok(message.blocks[3].text.text.includes('npm install --global homey@4.6.2'));
  assert.equal(prepare(tagName, true).text, `🧪 Preview: Homey CLI v4.6.2 · ${npmButton.url}`);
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
