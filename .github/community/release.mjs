import { readFileSync } from 'node:fs';

function defaultPackageName() {
  const manifest = new URL('../../package.json', import.meta.url);
  return JSON.parse(readFileSync(manifest, 'utf8')).name;
}

function product(packageName) {
  switch (packageName) {
    case 'homey':
      return {
        name: 'Homey CLI',
        action: 'Install',
        command: 'npm install --global',
        question:
          'Which CLI command did you try, and what changed in your app development workflow?',
      };
    case 'homey-api':
      return {
        name: 'Homey API',
        action: 'Install',
        command: 'npm install',
        question: 'Which API call did you try, and did you need to change your integration?',
      };
    case '@homey/mcp':
      return {
        name: 'Homey MCP',
        action: 'Launch',
        command: 'npx --yes',
        question: 'Which MCP tool did you try, and what did you expect it to return?',
      };
    default:
      throw new Error(`Unsupported release package: ${packageName}`);
  }
}

function forumNotes(body) {
  // GitHub authors may have unrelated namesakes on the forum. Keep code examples intact.
  return body.replace(/(`+)[\s\S]*?\1|~~~[\s\S]*?~~~|(?<![\w/])@(?=[\w-])/g, (match) => {
    return match === '@' ? '&#64;' : match;
  });
}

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

export function render(release, { platform, isPreview, packageName = defaultPackageName() }) {
  const { githubUrl } = release;
  const version = release.tagName.slice(1);
  const details = product(packageName);
  const title = `${details.name} ${release.tagName}`;
  const heading = isPreview ? `🧪 Preview: ${title}` : `🚀 ${title} released`;
  const npmUrl = `https://www.npmjs.com/package/${packageName}/v/${version}`;
  const command = `${details.command} ${packageName}@${version}`;

  if (platform === 'forum') {
    const links = [`[View on npm](${npmUrl})`];
    if (githubUrl) {
      links.unshift(`[GitHub Release](${githubUrl})`);
    }

    return (
      [
        `## ${title}`,
        forumNotes(release.body),
        `**${details.action}**\n\n\`\`\`sh\n${command}\n\`\`\``,
        links.join(' · '),
        details.question,
      ].join('\n\n') + '\n'
    );
  }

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
            { name: details.action, value: `\`\`\`sh\n${command}\n\`\`\`` },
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
    throw new Error('Expected slack, discord or forum.');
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
        text: {
          type: 'mrkdwn',
          verbatim: true,
          text: `*${details.action}*\n\`\`\`${command}\`\`\``,
        },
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
  process.stdout.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
}
