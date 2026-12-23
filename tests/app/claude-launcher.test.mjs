import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findClaudeWindowsExecutable } from '../../lib/app/ClaudeLauncher.mjs';

describe('Claude Code launcher on Windows', () => {
  const nativeDir = 'C:\\Program Files\\Claude';
  const globalPrefix = 'C:\\Users\\alice\\AppData\\Roaming\\npm';
  const localModules = 'D:\\app\\node_modules';
  const binary = '@anthropic-ai\\claude-code\\bin\\claude.exe';
  const files = new Set([
    `${nativeDir}\\claude.exe`,
    `${globalPrefix}\\claude.cmd`,
    `${globalPrefix}\\node_modules\\${binary}`,
    `${localModules}\\.bin\\claude.cmd`,
    `${localModules}\\${binary}`,
    'C:\\broken\\claude.cmd',
  ]);
  const exists = (file) => {
    return files.has(file);
  };

  it('respects PATH order between quoted native and global npm installations', () => {
    assert.equal(
      findClaudeWindowsExecutable(`"${nativeDir}";${globalPrefix}`, exists),
      `${nativeDir}\\claude.exe`,
    );
    assert.equal(
      findClaudeWindowsExecutable(`${globalPrefix};"${nativeDir}"`, exists),
      `${globalPrefix}\\node_modules\\${binary}`,
    );
  });

  it('resolves a local npm shim to the package executable', () => {
    assert.equal(
      findClaudeWindowsExecutable(`${localModules}\\.bin;${globalPrefix}`, exists),
      `${localModules}\\${binary}`,
    );
  });

  it('skips orphaned shims and never returns a command script', () => {
    assert.equal(findClaudeWindowsExecutable('C:\\broken', exists), null);
    assert.equal(
      findClaudeWindowsExecutable(`C:\\broken;${nativeDir}`, exists),
      `${nativeDir}\\claude.exe`,
    );
    assert.equal(findClaudeWindowsExecutable(undefined, exists), null);
  });
});
