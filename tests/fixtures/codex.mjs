#!/usr/bin/env node

import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const transcript = path.join(process.env.HOME, 'codex.jsonl');
const config = JSON.parse(readFileSync(path.join(process.env.HOME, 'fake-codex.json'), 'utf8'));
const apiKeys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY'].filter((key) => {
  return process.env[key] !== undefined;
});

const providerOverrides = ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'].filter((key) => {
  return process.env[key] !== undefined;
});
const environmentMatches = Object.entries(config.expectedEnv ?? {}).every(([key, value]) => {
  return process.env[key] === value;
});

record({
  args: process.argv.slice(2),
  apiKeys,
  cwd: process.cwd(),
  pid: process.pid,
  environmentMatches,
  providerOverrides,
});

const threadId = 'thread-1';
const turnId = 'turn-1';
const input = createInterface({ input: process.stdin });

for await (const line of input) {
  const request = JSON.parse(line);
  record(request);

  const { id, method, params } = request;

  if (method === 'initialize') {
    send({ id, result: { userAgent: 'codex-test' } });
  } else if (method === 'initialized') {
    continue;
  } else if (method === 'account/read') {
    send({ id, result: { account: { type: config.account ?? 'chatgpt' } } });
  } else if (method === 'thread/start') {
    send({
      id,
      result: {
        thread: { id: threadId, ephemeral: true, environments: [] },
        isolatedDynamicTools: config.isolated ?? true,
        modelProvider: config.provider ?? 'openai',
        model: params.model ?? 'codex-default',
      },
    });
  } else if (method === 'turn/start') {
    if (config.turnError) {
      send({ id, error: config.turnError });
      continue;
    }

    send({ id, result: { turn: { id: turnId } } });
    if (config.holdTurn) continue;

    const text = config.text ?? JSON.stringify({ findings: [], verdict: 'approve' });
    const item = { type: 'agentMessage', id: 'item-1', phase: 'final_answer', text };
    const turn = { id: turnId, status: config.status ?? 'completed', items: [item] };
    if (turn.status === 'failed') {
      turn.error = { codexErrorInfo: 'usageLimitExceeded', message: 'private-output' };
    }

    const total = {
      inputTokens: 50,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 2,
      outputTokens: 8,
    };
    send({
      method: 'thread/tokenUsage/updated',
      params: { threadId, turnId, tokenUsage: { total } },
    });
    send({ method: 'item/completed', params: { threadId, turnId, item } });
    send({ method: 'turn/completed', params: { threadId, turn } });
  } else {
    throw new Error(`Unexpected Codex method ${method}`);
  }
}

function record(message) {
  appendFileSync(transcript, `${JSON.stringify(message)}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
