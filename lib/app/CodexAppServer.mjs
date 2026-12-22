import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 10 * 60 * 1000;
const INSTALL_HINT = 'Install Codex CLI 0.179.0 or newer and make sure codex is on PATH.';

// Codex owns sign-in. Do not forward provider keys or endpoint overrides from Homey.
function codexEnvironment() {
  const env = {};
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'CODEX_HOME',
    'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'SystemRoot',
    'LOCALAPPDATA',
    'APPDATA',
    'TEMP',
    'TMP',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** One private stdio connection per review, with one request in flight at a time. */
export class CodexAppServer {
  #child;
  #directory;
  #messages;

  async start() {
    const { version } = createRequire(import.meta.url)('../../package.json');

    // Keep project-local configuration out of the server's startup directory.
    this.#directory = await mkdtemp(join(tmpdir(), 'homey-review-'));
    this.#child = spawn('codex', ['app-server', '--stdio'], {
      cwd: this.#directory,
      env: codexEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });

    // A server that exits during a large upload can also close stdin mid-write.
    this.#child.stdin.on('error', () => {
      this.#child.kill();
    });

    try {
      await once(this.#child, 'spawn');
    } catch (cause) {
      throw new Error('Could not start Codex. ' + INSTALL_HINT, { cause });
    }

    const lines = createInterface({ input: this.#child.stdout });
    this.#messages = lines[Symbol.asyncIterator]();

    await this.request('initialize', {
      clientInfo: { name: 'homey_cli', version },
      capabilities: { experimentalApi: true },
    });
    this.#send({ method: 'initialized' });
  }

  async close() {
    this.#child?.stdin.end();
    this.#child?.kill();
    if (this.#directory) {
      await rm(this.#directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  #send(message) {
    this.#child.stdin.write(JSON.stringify(message) + '\n');
  }

  async receive() {
    const { value, done } = await this.#messages.next();
    if (done) {
      if (this.#child.killed) throw new Error('Codex review timed out or was interrupted.');
      throw new Error('Codex stopped before completing the review. ' + INSTALL_HINT);
    }

    let message;
    try {
      message = JSON.parse(value);
    } catch (cause) {
      throw new Error('Invalid response from the Codex app server.', { cause });
    }

    // Isolated reviews never need approvals, credentials or tools from the host.
    if (message.method && message.id != null) {
      throw new Error('Codex unexpectedly requested host interaction. Review cancelled.');
    }

    return message;
  }

  async request(method, params) {
    this.#send({ id: method, method, params });
    while (true) {
      const message = await this.receive();
      if (message.id !== method) continue;
      if (message.error) {
        const hint = method === 'thread/start' ? INSTALL_HINT : 'Check your Codex login and model.';
        throw new Error('Codex rejected ' + method + '. ' + hint);
      }

      return message.result;
    }
  }
}
