import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 10 * 60 * 1000;
const INSTALL_HINT = 'Install Codex CLI 0.179.0 or newer and make sure codex is on PATH.';

/** One private stdio connection per review, with one request in flight at a time. */
export class CodexAppServer {
  #child;
  #directory;
  #messages;
  #signal;

  constructor({ signal } = {}) {
    this.#signal = signal;
  }

  async start() {
    this.#signal?.throwIfAborted();

    const { version } = createRequire(import.meta.url)('../../package.json');
    const env = CodexAppServer.#environment();
    const { command, args } = CodexAppServer.#launcher(env.PATH);

    // Keep project-local configuration out of the server's startup directory.
    this.#directory = await mkdtemp(join(tmpdir(), 'homey-review-'));
    this.#signal?.throwIfAborted();

    this.#child = spawn(command, args, {
      cwd: this.#directory,
      env,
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

    // Aborting closes the line reader even if Codex is silent during a turn.
    const lines = createInterface({ input: this.#child.stdout, signal: this.#signal });
    this.#messages = lines[Symbol.asyncIterator]();

    await this.request('initialize', {
      clientInfo: { name: 'homey_cli', version },
      capabilities: { experimentalApi: true },
    });
    this.#send({ method: 'initialized' });
  }

  // Codex owns sign-in. Do not forward provider keys or endpoint overrides from Homey.
  static #environment() {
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
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }

    // Resolve CA bundles against the caller's directory before Codex starts in a temporary one.
    for (const key of ['CODEX_CA_CERTIFICATE', 'SSL_CERT_FILE']) {
      const bundle = process.env[key];
      if (bundle) env[key] = resolve(bundle);
    }

    return env;
  }

  static #launcher(searchPath = '') {
    const args = ['app-server', '--stdio'];
    if (process.platform !== 'win32') return { command: 'codex', args };

    // Windows npm shims require a shell. Run their Node entry point directly
    // and preserve PATH order when a standalone binary is also installed.
    for (const entry of searchPath.split(delimiter)) {
      const directory = entry.replace(/^"|"$/g, '');
      if (!isAbsolute(directory)) continue;

      const binary = join(directory, 'codex.exe');
      if (existsSync(binary)) return { command: binary, args };
      if (!existsSync(join(directory, 'codex.cmd'))) continue;

      const modules =
        basename(directory) === '.bin' ? dirname(directory) : join(directory, 'node_modules');
      const script = join(modules, '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(script)) return { command: process.execPath, args: [script, ...args] };
    }

    throw new Error('Could not start Codex. ' + INSTALL_HINT);
  }

  async close() {
    this.#child?.stdin.end();
    this.#child?.kill(this.#signal?.aborted ? 'SIGKILL' : 'SIGTERM');
    if (this.#directory) {
      await rm(this.#directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  #send(message) {
    this.#signal?.throwIfAborted();
    this.#child.stdin.write(JSON.stringify(message) + '\n');
  }

  async receive() {
    const { value, done } = await this.#messages.next();
    this.#signal?.throwIfAborted();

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
      if (message.error) throw CodexAppServer.#requestError(method, message.error);

      return message.result;
    }
  }

  static #requestError(method, { data }) {
    // Raw error messages can include submitted content. Only expose numeric limits.
    if (method === 'turn/start' && data?.input_error_code === 'input_too_large') {
      const { actual_chars: actual, max_chars: limit } = data;
      const hasCounts =
        Number.isSafeInteger(actual) && Number.isSafeInteger(limit) && actual > limit && limit > 0;
      const details = hasCounts ? ` (${actual} characters, limit ${limit})` : '';

      return new Error(
        `Codex review input is too large${details}. Reduce the app content with .homeyignore and try again.`,
      );
    }

    const hint = method === 'thread/start' ? INSTALL_HINT : 'Check your Codex login and model.';
    return new Error('Codex rejected ' + method + '. ' + hint);
  }
}
