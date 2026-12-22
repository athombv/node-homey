import assert from 'node:assert/strict';
import { it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { ReviewProgress } from '../../lib/app/ReviewProgress.mjs';

it('animates one line, keeps elapsed time across stages and stops redrawing', (t) => {
  t.mock.property(process, 'env', { ...process.env, TERM: 'xterm', CI: '' });
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0;
  t.mock.method(performance, 'now', () => {
    return now;
  });

  const writes = [];
  const terminal = {
    isTTY: true,
    columns: 80,
    write(chunk) {
      writes.push(stripVTControlCharacters(chunk).trim());
    },
  };
  const progress = new ReviewProgress(terminal);
  progress.start('Connecting to Codex');
  t.mock.timers.tick(100);
  assert.match(writes[0], /Connecting to Codex… \(0s\)/);
  assert.notEqual(writes[0], writes[1]);
  progress.stop();
  assert.equal(writes.at(-1), '');

  now = 128000;
  progress.start('Reviewing app with openai/gpt-6-luna');
  assert.match(writes.at(-1), /Reviewing app with openai\/gpt-6-luna… \(2m 08s\)/);
  terminal.columns = 26;
  t.mock.timers.tick(100);
  assert.ok(writes.at(-1).length < terminal.columns);
  assert.match(writes.at(-1), /2m 08s/);

  progress.stop();
  const count = writes.length;
  t.mock.timers.tick(1000);
  assert.equal(writes.length, count);
});
