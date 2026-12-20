import { readFileSync } from 'node:fs';

const { name: packageName } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

export function render(release, { isPreview = false, actor = 'homey-bot' } = {}) {
  const packageVersion = release.tagName.replace(/^v/, '');
  const npmUrl = `https://www.npmjs.com/package/${packageName}/v/${packageVersion}`;
  const releaseAuthor = release.author?.login || actor;
  const releaseAuthorUrl = `https://github.com/${releaseAuthor}`;
  const repositoryUrl = release.url.split('/releases/tag/')[0];
  const repository = new URL(repositoryUrl).pathname.slice(1);
  const githubNotes = release.body?.trim() || 'No release notes were provided.';
  const slackNotes = githubNotes.replace(/^\*\*Full Changelog\*\*:/m, '**Full diff**:');
  const notes = truncateMarkdown(slackNotes, release.url);
  const heading = isPreview
    ? `🧪 Preview: Homey CLI v${packageVersion} released`
    : `🚀 Homey CLI v${packageVersion} released`;

  return {
    text: isPreview
      ? `[TEST] ${repository}: preview of the ${packageName}@${packageVersion} npm release notification. ${release.url}`
      : `${repository}: ${packageName}@${packageVersion} was published to npm. ${release.url}`,
    blocks: [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: heading,
          emoji: true,
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `<${repositoryUrl}|${repository}>  •  <${npmUrl}|${packageName}@${packageVersion}>  •  Published by <${releaseAuthorUrl}|@${releaseAuthor}>`,
          },
        ],
      },
      { type: 'divider' },
      {
        type: 'markdown',
        text: notes,
      },
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Install*\n\`\`\`npm install --global ${packageName}@${packageVersion}\`\`\``,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'GitHub Release' },
            url: release.url,
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'View on npm' },
            url: npmUrl,
          },
        ],
      },
    ],
  };
}

function truncateMarkdown(markdown, releaseUrl) {
  const maxMarkdownLength = 11_500;
  if (markdown.length <= maxMarkdownLength) {
    return markdown;
  }

  const suffix = `\n\n_[Changelog truncated. View the complete release notes](${releaseUrl})._`;
  const maxContentLength = maxMarkdownLength - suffix.length;
  let splitAt = markdown.lastIndexOf('\n', maxContentLength);
  if (splitAt < maxContentLength / 2) {
    splitAt = maxContentLength;
  }

  return `${markdown.slice(0, splitAt).trimEnd()}${suffix}`;
}

if (import.meta.main) {
  const release = JSON.parse(readFileSync(0, 'utf8'));
  const payload = render(release, {
    isPreview: process.env.SLACK_IS_PREVIEW === 'true',
    actor: process.env.GITHUB_ACTOR,
  });
  process.stdout.write(JSON.stringify(payload));
}
