import { readFileSync } from 'node:fs';

const descriptionLimit = 4096;

function releaseNotes(release) {
  const notes = release.body.trim();
  if (notes.length <= descriptionLimit) {
    return notes;
  }

  const suffix = `\n\n[Read the full release notes on GitHub](${release.url})`;
  const limit = descriptionLimit - suffix.length;
  const lastLine = notes.lastIndexOf('\n', limit);
  const end = lastLine > limit / 2 ? lastLine : limit;

  return notes.slice(0, end).trimEnd() + suffix;
}

export function render(release, { isPreview }) {
  const version = release.tagName.slice(1);
  const title = `Homey CLI ${release.tagName}`;
  const npmUrl = `https://www.npmjs.com/package/homey/v/${version}`;

  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: isPreview ? `🧪 Preview: ${title}` : `🚀 ${title} released`,
        url: release.url,
        color: isPreview ? 0xf0ad32 : 0x0082fa,
        description: releaseNotes(release),
        fields: [
          { name: 'Install', value: `\`\`\`sh\nnpm install --global homey@${version}\n\`\`\`` },
          { name: 'Links', value: `[GitHub Release](${release.url}) · [View on npm](${npmUrl})` },
        ],
      },
    ],
  };
}

export async function send(webhook, payload, request = fetch) {
  if (!/^https:\/\/discord\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w.-]+$/.test(webhook)) {
    throw new Error('Missing or invalid Discord webhook URL.');
  }

  const url = new URL(webhook);
  url.searchParams.set('wait', 'true');
  let response;
  try {
    response = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Network errors may include the webhook URL. Delivery may have succeeded.
    throw new Error('Discord request failed. Check the channel before retrying.');
  }

  if (!response.ok) {
    throw new Error(`Discord rejected the announcement (HTTP ${response.status}).`);
  }

  const message = await response.json();
  if (!message.id || !message.channel_id) {
    throw new Error('Discord did not confirm delivery. Check the channel before retrying.');
  }
  console.log(`Discord confirmed message ${message.id} in channel ${message.channel_id}.`);
}

if (import.meta.main) {
  const release = JSON.parse(readFileSync(0, 'utf8'));
  const payload = render(release, { isPreview: process.env.IS_PREVIEW !== 'false' });
  await send(process.env.DISCORD_WEBHOOK_URL, payload);
}
