import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

function github(endpoint, { paginate, receipt } = {}) {
  const args = ['api', endpoint];
  if (paginate) args.push('--paginate', '--slurp');
  if (receipt) args.push('--method', 'POST', '--input', '-');

  const result = spawnSync('gh', args, {
    input: JSON.stringify(receipt),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.status !== 0) {
    throw new Error(
      'Cannot access delivery receipts. Check GitHub availability and statuses: write permission.',
    );
  }

  return JSON.parse(result.stdout);
}

export function delivery(command, env, api = github) {
  const { PLATFORM, IS_PREVIEW, RELEASE_TAG, GITHUB_REPOSITORY } = env;

  if (command !== 'begin' && command !== 'finish') {
    throw new Error('Expected begin or finish.');
  }
  if (PLATFORM !== 'slack' && PLATFORM !== 'discord') {
    throw new Error('Expected slack or discord.');
  }
  if (IS_PREVIEW !== 'true' && IS_PREVIEW !== 'false') {
    throw new Error('Missing delivery destination.');
  }

  // Operators can request fresh private previews of the same version.
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && IS_PREVIEW === 'true') {
    return { state: command === 'begin' ? 'sending' : 'sent' };
  }
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/production') {
    throw new Error('Automatic delivery requires a production push.');
  }
  if (!/^v\d+\.\d+\.\d+$/.test(RELEASE_TAG)) {
    throw new Error('Expected a stable release tag.');
  }
  if (!GITHUB_REPOSITORY || !env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT) {
    throw new Error('Missing GitHub run metadata for delivery receipts.');
  }
  if (!env.GH_TOKEN) {
    throw new Error('Missing GitHub token for delivery receipts.');
  }

  // A second production merge for the same tag must see the first delivery.
  // Finish records success on the exact commit reserved before the send.
  const commits = `repos/${GITHUB_REPOSITORY}/commits`;
  const sha = command === 'begin' ? api(`${commits}/${RELEASE_TAG}`).sha : env.DELIVERY_SHA;
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('Missing or invalid release commit for delivery receipts.');
  }

  const channel = IS_PREVIEW === 'true' ? 'release-test' : 'developers';
  const context = `community/${PLATFORM}/${channel}/${RELEASE_TAG}`;
  const target = `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`;
  function record(state, description) {
    const saved = api(`repos/${GITHUB_REPOSITORY}/statuses/${sha}`, {
      receipt: { context, target_url: target, state, description },
    });

    if (saved.context !== context || saved.state !== state) {
      throw new Error(
        `GitHub did not confirm the ${context} receipt. Check the destination before retrying.`,
      );
    }
  }

  if (command === 'finish') {
    const message = env.DISCORD_MESSAGE_ID;
    const includeId = PLATFORM === 'discord' && /^\d+$/.test(message);
    record('success', includeId ? `Delivered message ${message}` : 'Delivered');
    return { state: 'sent', sha };
  }

  // Job concurrency serializes this reservation through finish. GitHub lists newest first.
  const pages = api(`${commits}/${sha}/statuses?per_page=100`, { paginate: true });
  const latest = pages.flat().find((status) => {
    return status.context.toLowerCase() === context;
  });
  if (latest?.state === 'success') {
    return { state: 'duplicate', sha };
  }
  if (latest && latest.state !== 'failure') {
    throw new Error(
      `Unconfirmed delivery for ${context}. Check #${channel} before retrying. ` +
        'Manually mark the receipt success if delivered or failure only after confirming non-delivery.',
    );
  }

  record('pending', 'Check the destination before retrying an unconfirmed delivery');
  return { state: 'sending', sha };
}

if (import.meta.main) {
  const command = process.argv[2];
  const { state, sha } = delivery(command, process.env);
  if (command === 'begin') {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `send=${state === 'sending'}\nstate=${state}\nsha=${sha ?? ''}\n`,
    );
  }
}
