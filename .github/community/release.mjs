import { readFileSync } from 'node:fs';

const { name: packageName } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

function releaseNotes({ body: notes, githubUrl }, limit) {
  if (notes.length <= limit) {
    return notes;
  }

  const suffix = githubUrl
    ? `\n\n[Read the full release notes on GitHub](${githubUrl})`
    : '\n\n_Release notes truncated._';
  const end = limit - suffix.length;
  const lastLine = notes.lastIndexOf('\n', end);
  return notes.slice(0, lastLine > end / 2 ? lastLine : end).trimEnd() + suffix;
}

export function render(release, { platform, isPreview }) {
  const { githubUrl } = release;
  const version = release.tagName.slice(1);
  const title = `Homey CLI ${release.tagName}`;
  const heading = isPreview ? `🧪 Preview: ${title}` : `🚀 ${title} released`;
  const npmUrl = `https://www.npmjs.com/package/${packageName}/v/${version}`;
  const command = `npm install --global ${packageName}@${version}`;

  if (platform === 'discord') {
    return {
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: heading,
          url: githubUrl ?? npmUrl,
          color: isPreview ? 0xf0ad32 : 0x0082fa,
          description: releaseNotes(release, 4096),
          fields: [
            { name: 'Install', value: `\`\`\`sh\n${command}\n\`\`\`` },
            githubUrl
              ? {
                  name: 'Links',
                  value: `[GitHub Release](${githubUrl}) · [View on npm](${npmUrl})`,
                }
              : { name: 'Package', value: `[${packageName}@${version} on npm](${npmUrl})` },
          ],
        },
      ],
    };
  }

  if (platform !== 'slack') {
    throw new Error('Expected slack or discord.');
  }
  const buttons = [];
  if (githubUrl) {
    buttons.push({
      type: 'button',
      text: { type: 'plain_text', text: 'GitHub Release' },
      url: githubUrl,
    });
  }
  buttons.push({ type: 'button', text: { type: 'plain_text', text: 'View on npm' }, url: npmUrl });

  return {
    text: `${heading} · ${npmUrl}`,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: heading, emoji: true } },
      { type: 'markdown', text: releaseNotes(release, 11_500) },
      { type: 'divider' },
      {
        type: 'section',
        text: { type: 'mrkdwn', verbatim: true, text: `*Install*\n\`\`\`${command}\`\`\`` },
      },
      { type: 'actions', elements: buttons },
    ],
  };
}

if (import.meta.main) {
  const release = JSON.parse(readFileSync(0, 'utf8'));
  const payload = render(release, {
    platform: process.env.PLATFORM,
    isPreview: process.env.IS_PREVIEW !== 'false',
  });
  process.stdout.write(JSON.stringify(payload));
}
