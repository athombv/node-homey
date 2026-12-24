import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listReleases } from '../../scripts/changelog.mjs';
import { communityRelease } from '../community/notes.mjs';

const tagPattern =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(alpha|beta)\.(?:0|[1-9]\d*))?$/;
const production = 'refs/remotes/origin/production';

function viewRelease(repository, tagName) {
  const release = listReleases(repository).find((item) => {
    return item.tag_name === tagName;
  });
  if (!release) throw new Error(`No GitHub Release found for ${tagName}.`);

  return {
    tagName: release.tag_name,
    isDraft: release.draft,
    isPrerelease: release.prerelease,
    publishedAt: release.published_at,
    url: release.html_url,
    author: release.author,
    body: release.body,
  };
}

export function reviewedRelease(release, tagName) {
  const match = tagPattern.exec(tagName);
  if (!match || match[0] !== tagName || match[1] === 'alpha') {
    throw new Error('Expected a stable or beta release tag.');
  }
  const beta = match[1] === 'beta';
  const channel = beta ? 'beta' : 'stable';
  if (
    release.tagName !== tagName ||
    release.isDraft !== false ||
    release.isPrerelease !== beta ||
    !release.publishedAt ||
    !release.body?.trim()
  ) {
    throw new Error(`Expected a published ${channel} GitHub Release with notes for ${tagName}.`);
  }
  return release;
}

async function verifyPublication(name, version, channel, fetchRegistry) {
  const response = await fetchRegistry(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`Cannot verify ${name} on npm (HTTP ${response.status}).`);
  }

  const registry = await response.json();
  const published = registry?.versions?.[version];

  if (registry?.name !== name || published?.name !== name || published?.version !== version) {
    throw new Error(`Cannot verify ${name}@${version} on npm.`);
  }

  if (registry['dist-tags']?.[channel] !== version) {
    throw new Error(`${name}@${version} is not the current npm ${channel} version.`);
  }
}

export async function selectAnnouncement(
  env,
  { cwd = process.cwd(), fetchRegistry = fetch, readRelease = viewRelease } = {},
) {
  const { GITHUB_REF, GITHUB_REPOSITORY, OPERATION, RELEASE_TAG } = env;

  if (GITHUB_REF !== 'refs/heads/develop') {
    throw new Error('Run the Slack workflow from develop.');
  }

  if (OPERATION !== 'slack-preview' && OPERATION !== 'slack-resend') {
    throw new Error('Select slack-preview or slack-resend.');
  }

  if (!GITHUB_REPOSITORY) throw new Error('Missing GitHub repository.');

  function git(...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  }

  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const alphaOnly = manifest.name === '@homey/mcp';
  const resend = OPERATION === 'slack-resend';
  let tagName = RELEASE_TAG;

  if (!tagName) {
    if (alphaOnly && resend) throw new Error('Select an explicit MCP alpha tag to resend.');
    const source = alphaOnly ? manifest : JSON.parse(git('show', `${production}:package.json`));
    tagName = `v${source.version}`;
  }

  const match = tagPattern.exec(tagName);

  if (!match || match[0] !== tagName) {
    throw new Error('Expected vX.Y.Z, vX.Y.Z-alpha.N or vX.Y.Z-beta.N.');
  }

  const channel = match[1] ?? 'latest';

  if (!alphaOnly && !RELEASE_TAG && channel !== 'latest') {
    throw new Error('Production must contain a stable release.');
  }

  if (alphaOnly && channel !== 'alpha') throw new Error('MCP only supports alpha announcements.');

  // A draft GitHub Release can be previewed even before its tag exists.
  if (!resend && channel === 'latest') return readRelease(GITHUB_REPOSITORY, tagName);

  const version = tagName.slice(1);
  const tag = `refs/tags/${tagName}^{commit}`;
  const tagged = JSON.parse(git('show', `${tag}:package.json`));

  if (tagged.name !== manifest.name || tagged.version !== version) {
    throw new Error(`${tagName} must contain ${manifest.name}@${version}.`);
  }

  if (resend) await verifyPublication(manifest.name, version, channel, fetchRegistry);

  if (channel === 'alpha') {
    return {
      tagName,
      url: `https://github.com/${GITHUB_REPOSITORY}/tree/${tagName}`,
      body: 'This is an alpha build. Use the exact version below to try it.',
    };
  }

  if (
    resend &&
    channel === 'latest' &&
    git('rev-parse', `${tag}^{tree}`) !== git('rev-parse', `${production}^{tree}`)
  ) {
    throw new Error(`Production contents do not match ${tagName}.`);
  }

  const release = await readRelease(GITHUB_REPOSITORY, tagName);
  if (resend) return reviewedRelease(release, tagName);
  return release;
}

export function announcePromotion(branch, version, cwd = process.cwd()) {
  const match = tagPattern.exec(`v${version}`);
  if (branch === 'production' && match && !match[1]) return true;
  if (branch !== 'testing' || match?.[1] !== 'beta') {
    throw new Error('Expected a stable production version or testing beta.');
  }

  const flag = execFileSync(
    'git',
    [
      'for-each-ref',
      '--format=%(objecttype):%(contents:trailers:key=Announce-Beta,valueonly)',
      `refs/tags/v${version}`,
    ],
    { cwd, encoding: 'utf8' },
  );
  return flag.trim() === 'tag:true';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY, GITHUB_REF_NAME, RELEASE_TAG } = process.env;
  const command = process.argv[2];
  if (command === 'promotion') {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const announce = announcePromotion(GITHUB_REF_NAME, version);
    if (announce) {
      const tag = `v${version}`;
      const release = reviewedRelease(viewRelease(GITHUB_REPOSITORY, tag), tag);
      if (GITHUB_REF_NAME === 'production') {
        communityRelease(release, GITHUB_REPOSITORY);
      }
    }
    appendFileSync(process.env.GITHUB_OUTPUT, `announce=${announce}\n`);
  } else if (command === 'published' || command === 'community') {
    const release = reviewedRelease(viewRelease(GITHUB_REPOSITORY, RELEASE_TAG), RELEASE_TAG);
    const announcement =
      command === 'community' ? communityRelease(release, GITHUB_REPOSITORY) : release;
    process.stdout.write(JSON.stringify(announcement));
  } else {
    process.stdout.write(JSON.stringify(await selectAnnouncement(process.env)));
  }
}
