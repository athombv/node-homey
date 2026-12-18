'use strict';

const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, realpath, rename, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const lockfile = require('proper-lockfile');

class Settings {
  getSettingsDirectory() {
    if (process.env.HOMEY_HOME) {
      return process.env.HOMEY_HOME;
    }

    const platform = os.platform();

    if (platform === 'win32') {
      return path.join(process.env.APPDATA, 'athom-cli');
    }

    return path.join(process.env.HOME, '.athom-cli');
  }

  getSettingsPath() {
    return path.join(this.getSettingsDirectory(), 'settings.json');
  }

  async resolveSettingsPath() {
    const file = this.getSettingsPath();
    try {
      await lstat(file);
    } catch (err) {
      if (err.code === 'ENOENT') return file;
      throw err;
    }

    // Keep a dangling link intact. Only a genuinely missing file can be created.
    return await realpath(file);
  }

  async #read(file, { resetMalformed = false } = {}) {
    try {
      const data = await readFile(file, 'utf8');
      const settings = JSON.parse(data);
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new SyntaxError('Expected a settings object');
      }
      return settings;
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      if (!(err instanceof SyntaxError)) throw err;
      if (resetMalformed) {
        console.warn('Resetting malformed Homey CLI settings.');
        return {};
      }
      throw new Error(
        'Malformed Homey CLI settings. Run `homey logout` to reset settings, then `homey login`.',
        { cause: err },
      );
    }
  }

  // proper-lockfile retries all errors. Wait for contention only so a
  // read-only cache can immediately fall back to a normal lookup.
  async lock(file, { timeoutMs = 12_000, onCompromised } = {}) {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const deadline = performance.now() + timeoutMs;
    let wait = 10;
    for (;;) {
      try {
        return await lockfile.lock(file, {
          realpath: false,
          ...(onCompromised ? { onCompromised } : {}),
        });
      } catch (err) {
        if (err.code !== 'ELOCKED' || performance.now() >= deadline) throw err;
        await delay(wait);
        wait = Math.min(wait * 2, 100);
      }
    }
  }

  async get(key) {
    const settings = await this.#read(this.getSettingsPath());
    return settings[key] ?? null;
  }

  async set(key, value) {
    return await this.update(key, () => {
      return value;
    });
  }

  // Read the latest settings under the same lock as the write. A command
  // updating an unrelated key must never put an older OAuth grant back.
  async update(key, change, { resetMalformed = false, unsetKeys = [] } = {}) {
    // Lock and replace the target in its own directory, preserving settings.json links.
    const file = await this.resolveSettingsPath();
    const release = await this.lock(file);
    try {
      const settings = await this.#read(file, { resetMalformed });
      const value = change(settings[key]);
      settings[key] = value;
      for (const otherKey of unsetKeys) {
        settings[otherKey] = null;
      }

      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, JSON.stringify(settings, null, 4), { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
      return value;
    } finally {
      await release();
    }
  }

  async unset(key) {
    return await this.set(key, null);
  }
}

module.exports = Settings;
