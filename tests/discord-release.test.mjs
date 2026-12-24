import assert from 'node:assert/strict';
import test from 'node:test';
import { render as renderCommunity } from '../.github/community/release.mjs';
import { send } from '../.github/community/discord.mjs';

function render(release, options) {
  return renderCommunity(release, { platform: 'discord', ...options });
}

const release = {
  tagName: 'v4.7.0',
  githubUrl: 'https://github.com/athombv/node-homey/releases/tag/v4.7.0',
  body: '- Added `homey api portal`.\n- Fixed USB discovery.',
};
const webhook = 'https://discord.com/api/webhooks/123/example';

test('Discord uses the configured Homey identity and labels private previews', () => {
  const preview = render(release, { isPreview: true });
  assert.equal(preview.username, undefined);
  assert.equal(preview.avatar_url, undefined);
  assert.deepEqual(preview.allowed_mentions, { parse: [] });
  assert.equal(preview.embeds.length, 1);
  const [embed] = preview.embeds;
  assert.equal(embed.title, '🧪 Preview: Homey CLI v4.7.0');
  assert.equal(embed.url, release.githubUrl);
  assert.equal(embed.description, release.body);
  assert.match(embed.fields[0].value, /npm install --global homey@4\.7\.0/);
  assert.ok(embed.fields[1].value.includes('https://www.npmjs.com/package/homey/v/4.7.0'));
  const published = render(release, { isPreview: false });
  assert.equal(published.embeds[0].title, '🚀 Homey CLI v4.7.0 released');
});

test('long Discord notes fit one embed and point to the full GitHub release', () => {
  for (const body of ['A'.repeat(4097), '- A change\n'.repeat(500)]) {
    const { embeds } = render({ ...release, body }, { isPreview: true });
    assert.ok(embeds[0].description.length <= 4096);
    assert.ok(embeds[0].description.endsWith(`](${release.githubUrl})`));
  }
});

test('Discord requests delivery confirmation and never follows redirects', async () => {
  const payload = render(release, { isPreview: true });
  const request = test.mock.fn((url, options) => {
    return Response.json({ id: '123', channel_id: '456' });
  });
  await send(webhook, payload, request);
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url.href, webhook + '?wait=true');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(JSON.parse(options.body), payload);
});

test('Discord failures do not expose the webhook or silently retry a post', async () => {
  const payload = render(release, { isPreview: true });
  const request = test.mock.fn(() => {
    throw new Error(webhook);
  });
  await assert.rejects(send('', payload, request), /invalid Discord webhook/);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(send(webhook, payload, request), {
    message: 'Discord request failed. Check the channel before retrying.',
  });
  assert.equal(request.mock.callCount(), 1);
  await assert.rejects(
    send(webhook, payload, () => {
      return new Response(webhook, { status: 429 });
    }),
    /HTTP 429/,
  );
  await assert.rejects(
    send(webhook, payload, () => {
      return Response.json({});
    }),
    /did not confirm/,
  );
});
