import { appendFileSync, readFileSync } from 'node:fs';

export async function send(webhook, payload, request = fetch) {
  if (!/^https:\/\/discord\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w.-]+$/.test(webhook)) {
    throw new Error('Missing or invalid Discord webhook URL.');
  }

  const url = new URL(webhook);
  url.searchParams.set('wait', 'true');
  let response;
  try {
    response = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Network errors may include the webhook URL. Delivery may have succeeded.
    throw new Error('Discord request failed. Check the channel before retrying.');
  }

  if (!response.ok) {
    throw new Error(`Discord rejected the announcement (HTTP ${response.status}).`);
  }

  const message = await response.json();
  if (!/^\d+$/.test(message?.id) || !/^\d+$/.test(message?.channel_id)) {
    throw new Error('Discord did not confirm delivery. Check the channel before retrying.');
  }
  console.log(`Discord confirmed message ${message.id} in channel ${message.channel_id}.`);
  return message.id;
}

if (import.meta.main) {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const messageId = await send(process.env.DISCORD_WEBHOOK_URL, payload);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `message_id=${messageId}\n`);
  }
}
