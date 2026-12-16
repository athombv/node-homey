'use strict';

const os = require('os');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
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

  async #read() {
    try {
      const data = await readFile(this.getSettingsPath(), 'utf8');
      return JSON.parse(data);
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }

  async get(key) {
    const settings = await this.#read();
    return settings[key] ?? null;
  }

  async set(key, value) {
    return await this.update(key, () => {
      return value;
    });
  }

  // Read the latest settings under the same lock as the write. A command
  // updating an unrelated key must never put an older OAuth grant back.
  async update(key, change) {
    const file = this.getSettingsPath();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(file, {
      realpath: false,
      retries: { retries: 120, minTimeout: 10, maxTimeout: 100, randomize: true },
    });

    try {
      const settings = await this.#read();
      const value = change(settings[key]);
      settings[key] = value;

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
