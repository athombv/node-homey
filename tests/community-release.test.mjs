import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { communityRelease } from '../.github/community/notes.mjs';
import { render } from '../.github/community/release.mjs';

function workflow(file) {
  const path = new URL(`../.github/workflows/${file}.yml`, import.meta.url);
  return parse(readFileSync(path, 'utf8'));
}

const communityWorkflow = workflow('community-release');
const { announce } = communityWorkflow.jobs;
const { community, discord, report } = workflow('publish-package-npm').jobs;

test('the installed community workflow and runtime match their shared source manifest', () => {
  const root = new URL('../', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('.github/community/source.json', root), 'utf8'));
  assert.equal(manifest.source, 'athombv/homey-developer-platform/community');
  assert.equal(Object.keys(manifest.files).length, 5);
  for (const [file, digest] of Object.entries(manifest.files)) {
    const bytes = readFileSync(new URL(file, root));
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      digest,
      `Re-sync ${file} from homey-developer-platform`,
    );
  }
});

test('automated delivery reserves the destination before sending and reports it separately', () => {
  const { forum, community: preview, discord: discordPreview } = workflow('release-slack').jobs;
  assert.equal(forum.if, "inputs.operation == 'forum-preview'");
  assert.equal(forum.with.platform, 'forum');
  assert.equal(forum.uses, community.uses);
  assert.equal(forum.secrets, undefined);
  for (const job of [forum, preview, discordPreview]) {
    assert.deepEqual(job.permissions, { contents: 'read' });
  }
  for (const job of [community, discord]) {
    assert.deepEqual(job.permissions, { contents: 'read', statuses: 'write' });
  }

  assert.match(announce.concurrency.group, /inputs\.release_tag/);
  assert.match(announce.concurrency.group, /inputs\.platform/);
  assert.equal(announce.concurrency['cancel-in-progress'], false);
  const reserve = announce.steps.find((step) => {
    return step.id === 'reserve';
  });
  const confirm = announce.steps.find((step) => {
    return step.id === 'confirm';
  });
  assert.equal(reserve.if, "inputs.platform != 'forum'");
  assert.match(reserve.run, /delivery\.mjs begin/);
  assert.equal(confirm.if, "steps.reserve.outputs.send == 'true'");
  assert.match(confirm.run, /delivery\.mjs finish/);
  assert.equal(confirm.env.DELIVERY_SHA, '${{ steps.reserve.outputs.sha }}');
  assert.equal(confirm.env.DISCORD_MESSAGE_ID, '${{ steps.discord.outputs.message_id }}');
  assert.equal(announce.outputs.destination, '${{ steps.route.outputs.destination }}');
  const summary = report.steps.find((step) => {
    return step.env?.COMMUNITY;
  });
  assert.match(summary.env.COMMUNITY, /needs\.community\.outputs\.destination/);
  assert.match(summary.env.DISCORD, /needs\.discord\.outputs\.destination/);
  assert.match(summary.env.COMMUNITY, /needs\.community\.outputs\.delivery/);
  assert.match(summary.env.DISCORD, /needs\.discord\.outputs\.delivery/);
});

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
  assert.equal(communityWorkflow.on.workflow_call.inputs.public_enabled.default, false);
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
  assert.equal(send.if, "inputs.platform == 'slack' && steps.reserve.outputs.send == 'true'");
  assert.equal(send.with.retries, '0');
  assert.equal(send.with['webhook-type'], 'incoming-webhook');
  assert.match(
    send.with.webhook,
    /env.IS_PREVIEW == 'false' && 'public_webhook' \|\| 'preview_webhook'/,
  );
  const sendDiscord = announce.steps.find((step) => {
    return step.run?.includes('.github/community/discord.mjs');
  });
  assert.equal(
    sendDiscord.if,
    "inputs.platform == 'discord' && steps.reserve.outputs.send == 'true'",
  );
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
  const version = '4.6.2';
  const tagName = `v${version}`;
  const release = {
    tag_name: tagName,
    body: 'Improved documentation.\n\n[Full changelog](https://github.com/athombv/node-homey/compare/v0...v4.6.2)',
    html_url: `https://github.com/athombv/node-homey/releases/tag/${tagName}`,
    draft: false,
    prerelease: false,
    published_at: '2026-10-01',
  };
  writeFileSync(
    join(dir, 'gh'),
    '#!/bin/sh\nif [ "$2" = "repos/$GITHUB_REPOSITORY" ] && [ "$4" = ".visibility" ]; then\n  [ "$VISIBILITY" != unavailable ] || exit 1\n  echo "$VISIBILITY"\nelse\n  cat "$RUNNER_TEMP/releases.json"\nfi\n',
    { mode: 0o755 },
  );
  const load = announce.steps.find((step) => {
    return step.run?.includes('announcement.mjs community');
  });
  const format = announce.steps.find((step) => {
    return step.run?.includes('community/release.mjs');
  });
  assert.equal(announce.env.PLATFORM, '${{ inputs.platform }}');

  function prepare(tag, platform, event = 'push', visibility = 'private') {
    writeFileSync(join(dir, 'releases.json'), JSON.stringify([[release]]));
    execFileSync('bash', ['-ec', [load.run, format.run].join('\n')], {
      cwd: new URL('../', import.meta.url),
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
        GITHUB_REPOSITORY: 'athombv/node-homey',
        GITHUB_EVENT_NAME: event,
        VISIBILITY: visibility,
        RELEASE_TAG: tag,
        PLATFORM: platform,
        IS_PREVIEW: String(event === 'workflow_dispatch'),
      },
      stdio: 'pipe',
    });
    if (platform === 'forum') {
      return readFileSync(join(dir, 'forum.md'), 'utf8');
    }
    return JSON.parse(readFileSync(join(dir, 'community.json'), 'utf8'));
  }

  const slack = prepare(tagName, 'slack');
  assert.equal(slack.unfurl_links, false);
  assert.equal(slack.unfurl_media, false);
  assert.equal(slack.channel, undefined);
  assert.equal(slack.username, undefined);
  assert.equal(slack.icon_url, undefined);
  assert.deepEqual(
    slack.blocks.map((block) => {
      return block.type;
    }),
    ['header', 'markdown', 'divider', 'section', 'actions'],
  );
  const npmButton = slack.blocks[4].elements.at(-1);
  assert.equal(npmButton.text.text, 'View on npm');
  assert.equal(slack.text, `${slack.blocks[0].text.text} · ${npmButton.url}`);
  assert.equal(slack.blocks[3].text.verbatim, true);
  assert.equal(slack.blocks[0].text.text, '🚀 Homey CLI v4.6.2 released');
  assert.equal(slack.blocks[1].text, 'Improved documentation.');
  assert.ok(slack.blocks[3].text.text.includes('npm install --global homey@4.6.2'));
  assert.equal(slack.blocks[4].elements[0].url, 'https://www.npmjs.com/package/homey/v/4.6.2');
  assert.match(prepare(tagName, 'slack', 'workflow_dispatch').text, /Preview/);
  const discord = prepare(tagName, 'discord', 'workflow_dispatch');
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
  assert.equal(discord.username, undefined);
  assert.equal(discord.avatar_url, undefined);
  assert.equal(discord.embeds[0].title, '🧪 Preview: Homey CLI v4.6.2');
  assert.equal(discord.embeds[0].description, slack.blocks[1].text);
  assert.equal(discord.embeds[0].url, slack.blocks[4].elements[0].url);
  assert.ok(discord.embeds[0].fields[0].value.includes('npm install --global homey@4.6.2'));
  const forumDraft = prepare(tagName, 'forum', 'workflow_dispatch');
  assert.ok(forumDraft.includes(npmButton.url));
  assert.ok(forumDraft.includes('Improved documentation.'));
  assert.ok(!forumDraft.includes('github.com/athombv/'));
  assert.ok(prepare(tagName, 'forum', 'workflow_dispatch', 'public').includes(release.html_url));
  const publicSlack = prepare(tagName, 'slack', 'push', 'public');
  assert.equal(publicSlack.blocks[1].text, release.body);
  assert.equal(publicSlack.blocks[4].elements[0].url, release.html_url);
  assert.deepEqual(publicSlack.blocks[4].elements[1], npmButton);
  const publicDiscord = prepare(tagName, 'discord', 'workflow_dispatch', 'public');
  assert.equal(publicDiscord.embeds[0].url, release.html_url);
  assert.equal(publicDiscord.embeds[0].description, release.body);
  assert.ok(publicDiscord.embeds[0].fields[1].value.includes(release.html_url));
  assert.ok(publicDiscord.embeds[0].fields[1].value.includes(npmButton.url));

  for (const visibility of ['internal', 'unavailable']) {
    assert.deepEqual(prepare(tagName, 'slack', 'push', visibility), slack);
  }

  const internal = execFileSync(process.execPath, ['.github/slack/announcement.mjs', 'published'], {
    cwd: new URL('../', import.meta.url),
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      GITHUB_REPOSITORY: 'athombv/node-homey',
      RELEASE_TAG: tagName,
    },
  });
  assert.equal(JSON.parse(internal).body, release.body);
  assert.equal(JSON.parse(internal).url, release.html_url);

  for (const tag of ['', 'v1.0.0-alpha.1', 'v1.0.0-beta.1']) {
    assert.throws(() => {
      prepare(tag, 'discord');
    }, /require a stable/);
  }
  release.draft = true;
  assert.throws(() => {
    prepare(tagName, 'slack', 'workflow_dispatch');
  }, /Expected a published stable/);
});

const release = { tagName: 'v4.6.2', body: 'Improved documentation.' };

test('community notes fit each platform and omit the private compare link', () => {
  const long = { ...release, body: 'A'.repeat(12000) };
  const discord = render(long, { platform: 'discord', isPreview: false });
  assert.ok(discord.embeds[0].description.length <= 4096);
  assert.equal(discord.embeds[0].title, '🚀 Homey CLI v4.6.2 released');
  const slack = render(long, { platform: 'slack', isPreview: true });
  assert.ok(slack.blocks[1].text.length <= 11500);
  const notes =
    'Fixed API usage.\n\n**Full Changelog**: https://github.com/athombv/node-homey/compare/v1...v2';
  assert.equal(
    render(
      communityRelease({ ...release, body: notes }, 'athombv/node-homey', () => {
        return 'private';
      }),
      { platform: 'slack', isPreview: true },
    ).blocks[1].text,
    'Fixed API usage.',
  );
});

test('links follow each repository independently and long notes only link to public releases', () => {
  const repository = 'athombv/node-homey';
  const url = `https://github.com/${repository}/releases/tag/${release.tagName}`;
  const own = `[change](https://github.com/${repository}/pull/42)`;
  const other = '[guide](https://github.com/athombv/another-project/issues/4)';
  const external = '[Node](https://github.com/nodejs/node)';
  const body = `${own} and ${other} and ${external}`;
  for (const status of ['public', 'private']) {
    const lookup = (name) => {
      assert.ok(name.startsWith('athombv/'));
      if (name === repository) {
        return status;
      }
      return status === 'public' ? 'private' : 'public';
    };
    const prepared = communityRelease({ ...release, body, url }, repository, lookup);
    assert.equal(
      prepared.body,
      status === 'public'
        ? `${own} and guide and ${external}`
        : `change and ${other} and ${external}`,
    );
    const long = { ...prepared, body: 'a'.repeat(12000) };
    const slack = render(long, { platform: 'slack' });
    const discord = render(long, { platform: 'discord' });
    for (const payload of [slack, discord]) {
      assert.equal(JSON.stringify(payload).includes(url), status === 'public');
    }
    assert.equal(slack.blocks[1].text.includes(url), status === 'public');
    assert.equal(discord.embeds[0].description.includes(url), status === 'public');
  }
});

test('production requires community notes before publishing to npm', (t) => {
  if (!process.env.CI && spawnSync('sh', ['-c', 'true']).status !== 0) {
    t.skip('Requires sh');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'homey-promotion-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const script = fileURLToPath(new URL('../.github/slack/announcement.mjs', import.meta.url));
  const output = join(dir, 'output');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\ncat releases.json\n', { mode: 0o755 });
  function promote(body) {
    const published = {
      tag_name: 'v1.0.0',
      draft: false,
      prerelease: false,
      published_at: '2026-10-01',
      body,
    };
    writeFileSync(join(dir, 'releases.json'), JSON.stringify([[published]]));
    execFileSync(process.execPath, [script, 'promotion'], {
      cwd: dir,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'athombv/node-homey',
        GITHUB_REF_NAME: 'production',
        GITHUB_OUTPUT: output,
      },
      stdio: 'pipe',
    });
  }

  const compare = 'https://github.com/athombv/node-homey/compare/v0...v1';
  for (const body of [
    `**Full Changelog**: ${compare}`,
    `## What's Changed\n\n[Full changelog](${compare})`,
    '## Fixes',
    '- [#42](https://github.com/athombv/node-homey/pull/42)',
  ]) {
    assert.throws(() => {
      promote(body);
    }, /Add release notes for the community/);
    assert.throws(() => {
      communityRelease({ ...release, body }, 'athombv/node-homey', () => {
        return 'private';
      });
    }, /Add release notes for the community/);
  }
  promote(`Fixed reconnects.\n\n[Full changelog](${compare})`);
  assert.equal(readFileSync(output, 'utf8'), 'announce=true\n');
});
