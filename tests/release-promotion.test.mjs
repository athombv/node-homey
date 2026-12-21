import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(new URL('../.github/workflows/npm-version.yml', import.meta.url), 'utf8'),
);

function step(name) {
  const block = workflow.jobs.version.steps.find((entry) => {
    return entry.name === name;
  });
  assert.ok(block?.run, `Missing workflow step: ${name}`);
  return block.run;
}

function fixture(t, channel = 'stable') {
  const cwd = mkdtempSync(join(tmpdir(), 'homey-promotion-'));
  t.after(() => {
    rmSync(cwd, { force: true, recursive: true });
  });

  function git(...args) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  }

  function manifest(version) {
    for (const file of ['package.json', 'package-lock.json']) {
      writeFileSync(join(cwd, file), JSON.stringify({ version }));
    }
  }

  git('init', '-b', 'develop');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  manifest('1.0.0');
  git('add', 'package.json', 'package-lock.json');
  git('commit', '-m', 'Source');
  git('init', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(cwd, 'remote.git'));
  git('push', 'origin', 'develop');

  const version = channel === 'stable' ? '1.1.0' : '1.1.0-beta.0';
  const tag = `v${version}`;
  const branch = `release/${tag}`;
  manifest(version);

  function run(name) {
    return spawnSync('bash', ['-c', step(name)], {
      cwd,
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        CHANNEL: channel,
        STABLE_BASE: 'v1.0.0',
        ANNOUNCE_BETA: 'true',
        RELEASE_TAG: tag,
        RELEASE_URL: 'https://example.com/draft',
        GITHUB_OUTPUT: join(cwd, 'outputs'),
      },
      encoding: 'utf8',
    });
  }

  writeFileSync(
    join(cwd, 'gh'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > arguments\necho https://example.com/pull/42\n',
    { mode: 0o755 },
  );
  return { cwd, git, run, tag, branch };
}

test('the promotion PR stays on the tagged commit after develop advances', (t) => {
  const { cwd, git, run, tag, branch } = fixture(t);
  const push = run('Create and push version');
  assert.equal(push.status, 0, push.stderr);
  const release = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'origin/develop'), release);
  assert.equal(git('--git-dir=remote.git', 'rev-parse', `${tag}^{commit}`), release);

  writeFileSync(join(cwd, 'extra.js'), 'later');
  git('add', 'extra.js');
  git('commit', '-m', 'Later development');
  git('push', 'origin', 'develop');
  assert.notEqual(git('rev-parse', 'origin/develop'), release);
  assert.equal(git('--git-dir=remote.git', 'rev-parse', branch), release);

  const pull = run('Open master promotion pull request');
  assert.equal(pull.status, 0, pull.stderr);
  const args = readFileSync(join(cwd, 'arguments'), 'utf8').split('\n');
  assert.deepEqual(args.slice(0, 2), ['pr', 'create']);
  assert.equal(args[args.indexOf('--base') + 1], 'master');
  assert.equal(args[args.indexOf('--head') + 1], branch);
  assert.equal(readFileSync(join(cwd, 'outputs'), 'utf8'), 'url=https://example.com/pull/42\n');
});

test('beta pushes the version and tag without creating a promotion branch', (t) => {
  const { git, run, tag } = fixture(t, 'beta');
  const push = run('Create and push version');
  assert.equal(push.status, 0, push.stderr);
  const message = git('--git-dir=remote.git', 'tag', '--list', tag, '--format=%(contents)');
  assert.match(message, /Stable-Base: v1\.0\.0\nAnnounce-Beta: true/);
  assert.equal(
    git('--git-dir=remote.git', 'rev-parse', `${tag}^{commit}`),
    git('rev-parse', 'origin/develop'),
  );
  assert.equal(git('ls-remote', 'origin', 'refs/heads/release/*'), '');
});

test('an existing promotion branch blocks the complete stable push', (t) => {
  const { git, run, branch } = fixture(t);
  git('push', 'origin', `HEAD:refs/heads/${branch}`);
  const before = git('ls-remote', 'origin');
  const push = run('Create and push version');
  assert.notEqual(push.status, 0);
  assert.equal(git('ls-remote', 'origin'), before);
});
