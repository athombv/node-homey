#!/usr/bin/env node

import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(process.env.HOME, 'fake-claude.json'), 'utf8'));
const transcript = join(process.env.HOME, 'claude.jsonl');
const overrides = Object.keys(process.env).filter((key) => {
  return /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_)/.test(key);
});
const startup = {
  args,
  cwd: process.cwd(),
  pid: process.pid,
  overrides,
  files: readdirSync('.'),
  configDir: process.env.CLAUDE_CONFIG_DIR,
  disableFallback: process.env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK,
};

function send(event) {
  console.log(JSON.stringify(event));
}

function controlResponse(subtype) {
  const { preflight = {} } = config;
  if (subtype === 'initialize') {
    return {
      current_permission_mode: preflight.mode ?? 'dontAsk',
      account: { apiProvider: 'firstParty', subscriptionType: 'Claude Team', ...preflight.account },
    };
  }
  if (subtype === 'mcp_status') return { mcpServers: preflight.servers ?? [] };
  if (subtype !== 'list_permission_rules') throw new Error('Unsupported request');

  const rules = [];
  if (!preflight.allowMcp) rules.push({ behavior: 'deny', source: 'cliArg', rule: 'mcp__*' });
  const tools = [
    'Agent',
    'Bash',
    'PowerShell',
    'Read',
    'Edit',
    'Write',
    'NotebookEdit',
    'Glob',
    'Grep',
    'WebFetch',
    'WebSearch',
    'Skill',
  ];
  for (const rule of tools) {
    if (rule === preflight.enabledTool) continue;
    rules.push({ behavior: 'deny', source: 'toolsNarrowing', rule });
  }
  return { state: { rules } };
}

async function readInput() {
  const controls = join(process.env.HOME, 'claude-preflight.jsonl');
  for await (const line of createInterface({ input: process.stdin })) {
    const event = JSON.parse(line);
    if (event.type !== 'control_request') return event;

    appendFileSync(controls, line + '\n');
    const { subtype } = event.request;
    send({ type: 'system', subtype: 'ui_invalidate' });
    const request_id = event.request_id;
    if (config.preflight?.unsupported) {
      send({
        type: 'control_response',
        response: { request_id, subtype: 'error', error: 'private-output' },
      });
      continue;
    }
    send({
      type: 'control_response',
      response: { request_id, subtype: 'success', response: controlResponse(subtype) },
    });
  }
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
  const input = await readInput();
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
