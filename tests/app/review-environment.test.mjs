import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { it } from 'node:test';

import { reviewEnvironment } from '../../lib/app/reviewEnvironment.mjs';

const claude = { configHome: 'CLAUDE_CONFIG_DIR', certificates: ['NODE_EXTRA_CA_CERTS'] };
const codex = { configHome: 'CODEX_HOME', certificates: ['CODEX_CA_CERTIFICATE'] };

it('resolves each CLI profile relative to the caller before entering a temporary directory', (t) => {
  t.mock.property(process, 'env', {
    CLAUDE_CONFIG_DIR: '../profiles/claude',
    CODEX_HOME: './profiles/codex',
    NODE_EXTRA_CA_CERTS: 'claude.pem',
    CODEX_CA_CERTIFICATE: 'codex.pem',
  });

  assert.deepEqual(reviewEnvironment(claude), {
    CLAUDE_CONFIG_DIR: resolve('../profiles/claude'),
    NODE_EXTRA_CA_CERTS: resolve('claude.pem'),
  });
  assert.deepEqual(reviewEnvironment(codex), {
    CODEX_HOME: resolve('./profiles/codex'),
    CODEX_CA_CERTIFICATE: resolve('codex.pem'),
  });
});

it('passes only the explicit model access fallback opt-out to Claude Code', (t) => {
  t.mock.property(process, 'env', {
    CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'test',
  });

  assert.deepEqual(reviewEnvironment(claude), { CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1' });
  assert.deepEqual(reviewEnvironment(codex), {});

  process.env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK = '0';
  assert.deepEqual(reviewEnvironment(claude), {});
});
