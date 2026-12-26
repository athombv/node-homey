import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { withJsonOutput } from '../../lib/CliOutput.mjs';
import Log from '../../lib/Log.js';

describe('withJsonOutput', () => {
  it('routes progress to stderr and prints null for a successful void command', async (t) => {
    const stdout = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(console, 'error', () => {});
    const handler = withJsonOutput(async () => {
      Log('Building');
    });

    await handler({ json: true });
    Log('Outside the command');

    assert.deepEqual(stderr.mock.calls[0].arguments, ['Building']);
    assert.deepEqual(stdout.mock.calls[0].arguments, ['null']);
    assert.deepEqual(stdout.mock.calls[1].arguments, ['Outside the command']);
  });

  it('preserves a nonzero exit status alongside a completed report', async (t) => {
    const original = process.exitCode;
    t.after(() => {
      process.exitCode = original;
    });
    const stdout = t.mock.method(console, 'log', () => {});
    const handler = withJsonOutput(async () => {
      process.exitCode = 1;
      return { verdict: 'reject' };
    });

    await handler({ json: true });

    assert.equal(process.exitCode, 1);
    assert.deepEqual(JSON.parse(stdout.mock.calls[0].arguments[0]), { verdict: 'reject' });
  });
});
