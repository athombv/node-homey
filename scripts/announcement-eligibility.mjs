import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const tagPattern = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

export function announcePromotion(branch, version, cwd = process.cwd()) {
  const match = tagPattern.exec(`v${version}`);
  const beta = match?.[1] !== undefined;

  if (branch === 'production' && match && !beta) {
    return true;
  }
  if (branch !== 'testing' || !beta) {
    throw new Error('Expected a stable production version or testing beta.');
  }

  // A trailer on the commit behind a lightweight tag does not opt a beta in.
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

export function reviewedRelease(release, tagName) {
  const match = tagPattern.exec(tagName);
  if (!match) {
    throw new Error('Expected a stable or beta release tag.');
  }

  const beta = match[1] !== undefined;
  if (
    release.tagName !== tagName ||
    release.isDraft !== false ||
    release.isPrerelease !== beta ||
    !release.publishedAt ||
    !release.body?.trim()
  ) {
    const channel = beta ? 'beta' : 'stable';
    throw new Error(`Expected a published ${channel} GitHub Release with notes for ${tagName}.`);
  }
  return release;
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_REF_NAME, GITHUB_OUTPUT } = process.env;
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const announce = announcePromotion(GITHUB_REF_NAME, version);

  if (announce) {
    const tag = `v${version}`;
    const fields = 'tagName,isDraft,isPrerelease,publishedAt,body';
    const result = execFileSync(
      'gh',
      ['release', 'view', tag, '--repo', GITHUB_REPOSITORY, '--json', fields],
      { encoding: 'utf8' },
    );
    reviewedRelease(JSON.parse(result), tag);
  }

  appendFileSync(GITHUB_OUTPUT, `announce=${announce}\n`);
}
