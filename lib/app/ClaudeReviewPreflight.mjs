export const CLAUDE_LOGIN_HINT =
  'Run "claude auth login" and sign in with your Claude plan before using --auth claude.';
export const CLAUDE_STARTUP_HINT =
  'Check your Claude Code version and managed policies, including managed MCP configuration.';
export const CLAUDE_PERMISSIONS_HINT = `Unexpected Claude Code tools or permissions. ${CLAUDE_STARTUP_HINT}`;

// Claude emits system/init only after it receives user input. Use the same
// process's control channel to verify its configuration before writing any app data.
export async function checkClaudeSession(stdin, events) {
  const session = await request(stdin, events, 'initialize');
  const account = session.account;
  const usesPlan =
    account?.apiProvider === 'firstParty' &&
    account.apiKeySource == null &&
    typeof account.subscriptionType === 'string' &&
    account.subscriptionType.trim().length > 0;

  if (!usesPlan) throw new Error(CLAUDE_LOGIN_HINT);
  if (session.current_permission_mode !== 'dontAsk') throw new Error(CLAUDE_PERMISSIONS_HINT);

  const permissions = await request(stdin, events, 'list_permission_rules');
  const rules = permissions.state?.rules;
  if (!Array.isArray(rules)) throw new Error(CLAUDE_PERMISSIONS_HINT);

  // Check that --tools "" took effect for workspace, execution and network tools.
  // The exact enabled tool list is also checked on the turn's system/init event.
  const disabled = new Set();
  for (const rule of rules) {
    if (rule?.behavior === 'deny' && rule.source === 'toolsNarrowing') {
      disabled.add(rule.rule);
    }
  }

  for (const tool of [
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
  ]) {
    if (!disabled.has(tool)) throw new Error(CLAUDE_PERMISSIONS_HINT);
  }

  const deniesMcp = rules.some((rule) => {
    return rule?.behavior === 'deny' && rule.rule === 'mcp__*';
  });
  if (!deniesMcp) throw new Error(CLAUDE_PERMISSIONS_HINT);

  const { mcpServers } = await request(stdin, events, 'mcp_status');
  if (!Array.isArray(mcpServers) || mcpServers.length) throw new Error(CLAUDE_PERMISSIONS_HINT);
}

async function request(stdin, events, subtype) {
  const message = { type: 'control_request', request_id: subtype, request: { subtype } };
  stdin.write(JSON.stringify(message) + '\n');

  while (true) {
    const { value: event, done } = await events.next();
    if (done) throw new Error(CLAUDE_STARTUP_HINT);
    if (event?.type === 'system' && event.subtype !== 'init') continue;

    const reply = event?.response;
    if (
      event?.type !== 'control_response' ||
      reply?.request_id !== subtype ||
      reply.subtype !== 'success' ||
      !reply.response
    ) {
      throw new Error(CLAUDE_STARTUP_HINT);
    }

    return reply.response;
  }
}
