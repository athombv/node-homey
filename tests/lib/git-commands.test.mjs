import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const GitCommands = require('../../lib/GitCommands.js');

const SHELL_PAYLOADS = (marker) => [
  `Notes $(touch ${marker})`,
  `Notes \`touch ${marker}\``,
  `Notes "; touch ${marker}; echo "`,
];

describe('GitCommands', () => {
  let repoDir;
  let marker;

  const git = (...args) => spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homey-git-commands-'));
    marker = path.join(repoDir, 'command-ran');
    assert.equal(git('init', '-q').status, 0);
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'tag.gpgsign', 'false');
    fs.writeFileSync(path.join(repoDir, 'app.json'), '{"version":"1.0.0"}\n');
    assert.equal(git('add', '-A').status, 0);
    assert.equal(git('commit', '-qm', 'initial').status, 0);
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('createTag keeps shell syntax in the message literal', async () => {
    const gitCommands = new GitCommands(repoDir);
    for (const [index, message] of SHELL_PAYLOADS(marker).entries()) {
      const version = `1.0.${index + 1}`;
      await gitCommands.createTag({ version, message });
      assert.equal(fs.existsSync(marker), false, `command ran for message: ${message}`);
      const tag = git('tag', '-l', '--format=%(contents:subject)', `v${version}`);
      assert.equal(tag.stdout.trim(), message);
    }
  });

  it('commitFiles keeps shell syntax in the message and description literal', async () => {
    const gitCommands = new GitCommands(repoDir);
    for (const [index, description] of SHELL_PAYLOADS(marker).entries()) {
      fs.writeFileSync(path.join(repoDir, 'app.json'), `{"version":"1.0.${index + 1}"}\n`);
      await gitCommands.commitFiles({
        files: [path.join(repoDir, 'app.json')],
        message: `Bump $(touch ${marker})`,
        description,
      });
      assert.equal(fs.existsSync(marker), false, `command ran for description: ${description}`);
      const log = git('log', '-1', '--format=%B');
      assert.equal(log.stdout.trim(), `Bump $(touch ${marker})\n\n${description}`);
    }
  });
});
