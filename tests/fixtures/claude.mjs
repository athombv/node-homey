#!/usr/bin/env node

import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(process.env.HOME, 'fake-claude.json'), 'utf8'));
const transcript = join(process.env.HOME, 'claude.jsonl');
const overrides = Object.keys(process.env).filter((key) => {
  return /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_)/.test(key);
});
const startup = { args, cwd: process.cwd(), pid: process.pid, overrides, files: readdirSync('.') };

function send(event) {
  console.log(JSON.stringify(event));
}

console.error('private-output');
if (args.includes('auth')) {
  appendFileSync(transcript, JSON.stringify(startup) + '\n');
  send({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    subscriptionType: 'team',
    email: 'private-output',
    ...config.auth,
  });
  process.exitCode = config.authExit ?? 0;
} else {
  const prompt = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  const input = JSON.parse(await text(process.stdin));
  appendFileSync(transcript, JSON.stringify({ ...startup, prompt, input }) + '\n');
  const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'claude-default';
  send({
    type: 'system',
    subtype: 'init',
    apiKeySource: 'none',
    tools: ['StructuredOutput'],
    mcp_servers: [],
    permissionMode: 'dontAsk',
    model,
    ...config.session,
  });
  if (config.hold) setInterval(() => {}, 1000);
  else if (config.malformed) console.log('private-output');
  else {
    send({
      type: 'assistant',
      message: {
        model: config.actualModel ?? model,
        content: [{ type: 'text', text: 'private-output' }],
      },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'test-session',
      result: 'private-output',
      structured_output: { verdict: 'approve', findings: [] },
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
      },
      ...config.result,
    });
    process.exitCode = config.exit ?? 0;
  }
}
