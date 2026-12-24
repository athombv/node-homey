import { spawnSync } from 'node:child_process';

function repositoryVisibility(repository) {
  const result = spawnSync('gh', ['api', `repos/${repository}`, '--jq', '.visibility'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.status !== 0) {
    console.warn(`Cannot verify visibility for ${repository}. Omitting community links.`);
    return;
  }
  return result.stdout.trim();
}

function stripComments(markdown) {
  // GitHub hides HTML comments in prose. In code examples they are visible text.
  const inline = /\\`|(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\1(?!`)/;
  const block = /^ {0,3}(`{3,}(?!`)(?=[^`\r\n]*$)|~{3,})(.*)/;
  const marker = new RegExp(`${inline.source}|${block.source}|<!--`, 'gm');
  let fence;
  let result = '';
  let start = 0;

  for (let match = marker.exec(markdown); match; match = marker.exec(markdown)) {
    const [token, , delimiter, info] = match;
    if (fence) {
      if (delimiter?.startsWith(fence) && !info.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (delimiter) {
      fence = delimiter;
      continue;
    }
    if (token !== '<!--') {
      continue;
    }

    result += markdown.slice(start, match.index);
    const end = markdown.indexOf('-->', match.index + token.length);
    if (end === -1) {
      return result;
    }
    start = end + 3;
    marker.lastIndex = start;
  }

  return result + markdown.slice(start);
}

export function communityRelease(release, repository, visibility = repositoryVisibility) {
  // Check each linked repository independently, once per announcement.
  const owner = repository.split('/')[0].toLowerCase();
  const repositories = new Map();
  function keepLink(name) {
    const key = name.toLowerCase();
    if (!key.startsWith(`${owner}/`)) {
      return true;
    }

    if (!repositories.has(key)) {
      repositories.set(key, visibility(key) === 'public');
    }
    return repositories.get(key);
  }

  const repoUrl = String.raw`https?://(?:github\.com|raw\.githubusercontent\.com)/([\w-]+/[\w.-]*[\w-])(?:[/?#][^\s)>|\x60]*)?`;
  const markdownLink = new RegExp(
    String.raw`!?\[([^\]\n]*)\]\(<?${repoUrl}>?(?:\s+"[^"]*")?\)`,
    'gi',
  );
  const autoLink = new RegExp(String.raw`<${repoUrl}(?:\|([^>]*))?>`, 'gi');
  const bareLink = new RegExp(String.raw`(?: in | )?${repoUrl}`, 'gi');

  function linkLabel(match, label, name) {
    if (keepLink(name)) {
      return match;
    }
    return /^full changelog$/i.test(label) ? '' : label;
  }

  const body = stripComments(release.body)
    .replace(markdownLink, linkLabel)
    .replace(autoLink, (match, name, label = '') => {
      return linkLabel(match, label, name);
    })
    .replace(bareLink, (link, name) => {
      if (keepLink(name)) {
        return link;
      }
      return link.match(/[.,!?;:]+$/)?.[0] ?? '';
    })
    .replace(/^[ \t]*\*\*Full Changelog\*\*:[ \t]*$/gim, '')
    .trim();

  const hasContent = body.split('\n').some((line) => {
    const text = line.trim();
    return !/^#{1,6}\s/.test(text) && /[\p{L}\p{N}]/u.test(text.replace(/#\d+/g, ''));
  });
  if (!hasContent) {
    throw new Error('Add release notes for the community beyond headings and private links.');
  }

  return {
    tagName: release.tagName,
    body,
    githubUrl: keepLink(repository) ? release.url : undefined,
  };
}
