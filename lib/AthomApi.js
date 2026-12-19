'use strict';

const path = require('path');
const os = require('os');

const inquirer = require('inquirer');
const colors = require('colors');
const express = require('express');
const open = require('open');
const semver = require('semver');
const { AthomCloudAPI, APIErrorHomeyOffline, HomeyAPI } = require('homey-api');
const AthomCloudAPIToken = require('homey-api/lib/AthomCloudAPI/Token');

const AthomApiStorage = require('./AthomApiStorage');
const Log = require('./Log');
const Settings = require('../services/Settings');
const { ATHOM_API_CLIENT_ID, ATHOM_API_CLIENT_SECRET, ATHOM_API_LOGIN_URL } = require('../config');

function getPreferredActiveHomeyStrategy(homey, { remote } = {}) {
  if (homey.platform === HomeyAPI.PLATFORMS.CLOUD) {
    return [HomeyAPI.DISCOVERY_STRATEGIES.CLOUD];
  }

  const discoveryStrategies = [
    HomeyAPI.DISCOVERY_STRATEGIES.LOCAL_SECURE,
    HomeyAPI.DISCOVERY_STRATEGIES.LOCAL,
    HomeyAPI.DISCOVERY_STRATEGIES.REMOTE_FORWARDED,
  ];

  const homeySoftwareVersionBase = homey.softwareVersion.split('-')[0];
  if (
    remote !== true &&
    homey.remoteUrl &&
    homey.platformVersion >= 2 &&
    semver.satisfies(homeySoftwareVersionBase, '>=13.5.2')
  ) {
    discoveryStrategies.push(HomeyAPI.DISCOVERY_STRATEGIES.CLOUD);
  }

  return discoveryStrategies;
}

class AthomApi {
  constructor() {
    this._api = null;
    this._user = null;
    this._homeys = null;
    this._activeHomey = null;
    this.discoveryStrategies = undefined;
  }

  _createApi() {
    const developerToken = process.env.HOMEY_DEVELOPER_TOKEN || process.env.HOMEY_PAT;

    this._store = new AthomApiStorage();
    this._api = new AthomCloudAPI({
      clientId: ATHOM_API_CLIENT_ID,
      clientSecret: ATHOM_API_CLIENT_SECRET,
      store: this._store,

      ...(developerToken
        ? {
            autoRefreshTokens: false,
            token: new AthomCloudAPIToken({
              access_token: developerToken,
            }),
          }
        : {}),

      onInvalidRefreshToken: this._onInvalidRefreshToken.bind(this),
    });
  }

  async _initApi() {
    if (this._api) return this._api;

    this._createApi();

    // Migration from node-athom-api to node-homey-api
    const athomApiState = await Settings.get('_athom_api_state');
    if (athomApiState && athomApiState.athomCloudToken) {
      await Settings.set('homeyApi', {
        token: {
          token_type: 'bearer',
          access_token: athomApiState.athomCloudToken.access_token,
          refresh_token: athomApiState.athomCloudToken.refresh_token,
          expires_in: 3660,
          grant_type: 'authorization_code',
        },
      });
      await Settings.unset('_athom_api_state');
    }

    // Ensure the user is logged in, but keep this command non-interactive and
    // return with an error.
    if (!(await this._api.isLoggedIn())) {
      throw new Error('Please log in with `homey login`.');
    }

    return this._api;
  }

  async login() {
    Log.success('Logging in...');
    let listener;

    this._createApi();

    const app = express();
    const port = await new Promise((resolve) => {
      listener = app.listen(() => {
        resolve(listener.address().port);
      });
    });

    const url = `${ATHOM_API_LOGIN_URL}?port=${port}&clientId=${ATHOM_API_CLIENT_ID}`;
    Log(colors.bold('To log in with your Athom Account, please visit', colors.underline.cyan(url)));
    open(url).catch((err) => {});

    const code = await Promise.race([
      // Input code automatically by webserver
      Promise.resolve().then(async () => {
        const codePromise = new Promise((resolve) => {
          app.get('/auth', (req, res) => {
            res.sendFile(path.join(__dirname, '..', 'assets', '1px.png'));
            if (req.query.code) {
              Log(req.query.code);
              resolve(req.query.code);
            }
          });
        });
        return codePromise;
      }),

      // Input code manually
      inquirer
        .prompt([
          {
            type: 'text',
            name: 'receivedCode',
            message: 'Paste the code:',
          },
        ])
        .then(({ receivedCode }) => {
          if (!receivedCode) {
            throw new Error('Invalid code!');
          }
          return receivedCode;
        }),

      new Promise((resolve, reject) => {
        setTimeout(
          () => {
            Log('');
            reject(new Error('Timeout getting authorization code!'));
          },
          1000 * 60 * 5,
        ); // 5 minutes
      }),
    ]);

    listener.close();

    await this._api.authenticateWithAuthorizationCode({ code });

    try {
      const profile = await this.getProfile();

      Log.success(
        `You are now logged in as ${profile.firstname} ${profile.lastname} <${profile.email}>`,
      );
    } catch (err) {
      Log.error(`Invalid Account Token, please try again:${err.stack}`);
    }
  }

  async logout() {
    Log.success('You are now logged out.');
    await this._logout();
  }

  async _onInvalidRefreshToken() {
    await this._logout();
    throw new Error('Session expired. Please log in again with `homey login`.');
  }

  async _logout() {
    await this._createApi();
    await this._api.logout();
    await this.unsetActiveHomey();
  }

  async getProfile() {
    await this._initApi();
    return this._api.getAuthenticatedUser();
  }

  async getHomey(homeyId) {
    const homeys = await this.getHomeys();
    for (let i = 0; i < homeys.length; i++) {
      const homey = homeys[i];
      if (homey.id === homeyId) return homey;
    }
    throw new Error(`Homey Not Found: ${homeyId}`);
  }

  async getHomeys({ cache = true, local = true } = {}) {
    if (cache && this._homeys) return this._homeys;

    await this._initApi();

    this._user = this._user || (await this.getProfile());
    this._homeys = await this._user.getHomeys();

    // find USB connected Homeys
    if (local) {
      const ifaces = os.networkInterfaces();
      const candidateIps = new Set();

      for (const adapters of Object.values(ifaces)) {
        for (const adapter of Object.values(adapters)) {
          const octets = adapter.address?.split('.') ?? [];
          if (octets.length !== 4 || octets[0] !== '10') continue;
          octets[3] = '1';
          candidateIps.add(octets.join('.'));
        }
      }

      // Probe concurrently: every candidate that is not a Homey costs the full timeout.
      await Promise.all(
        [...candidateIps].map(async (ip) => {
          try {
            const res = await fetch(`http://${ip}/api/manager/webserver/ping`, {
              signal: AbortSignal.timeout(1000),
            });

            const homeyId = res.headers.get('x-homey-id');
            if (!homeyId) return;

            const homey = this._homeys.find((candidate) => candidate.id === homeyId);
            if (homey) {
              homey.usb = ip;
            }
          } catch (err) {}
        }),
      );
    }

    return this._homeys;
  }

  async getActiveHomey({ remote = false } = {}) {
    if (!this._activeHomey) {
      let activeHomey = await Settings.get('activeHomey');
      if (activeHomey === null) {
        activeHomey = await this.selectActiveHomey();
      }

      const homey = await this.getHomey(activeHomey.id);
      const strategy =
        this.discoveryStrategies ?? getPreferredActiveHomeyStrategy(homey, { remote });
      const homeyApi = await homey.authenticate({ strategy }).catch((err) => {
        if (err instanceof APIErrorHomeyOffline) {
          throw new Error(
            `${homey.name} (${homey.id}) seems to be offline. Are you sure you're in the same local network?`,
          );
        }
        throw err;
      });

      if (homey.usb && !this.discoveryStrategies) {
        homeyApi.__baseUrlPromise = Promise.resolve(`http://${homey.usb}:80`);
      }

      // Required when creating SDK client in App.js
      homeyApi.model = homey.model;

      this._activeHomey = homeyApi;
    }

    return this._activeHomey;
  }

  async setActiveHomey({ id, name, platform }) {
    return Settings.set('activeHomey', { id, name, platform });
  }

  async getSelectedHomey() {
    return Settings.get('activeHomey');
  }

  async unsetActiveHomey() {
    return Settings.unset('activeHomey');
  }

  async selectActiveHomey({
    id,
    name,
    filter = {
      online: true,
      local: true,
    },
  } = {}) {
    const homeys = await this.getHomeys();
    let activeHomey;

    if (typeof id === 'string') {
      activeHomey = homeys.find((homey) => homey._id === id);
    } else if (typeof name === 'string') {
      activeHomey = homeys.find((homey) => homey.name === name);
    } else {
      const answers = await inquirer.prompt([
        {
          type: 'list',
          name: 'homey',
          message: 'Choose an active Homey:',
          choices: homeys
            .filter((homey) => {
              if (filter.online && homey.state && homey.state.indexOf('online') !== 0) return false;
              return true;
            })
            .map((homey) => ({
              value: {
                name: homey.name,
                id: homey.id,
                platform: homey.platform,
              },
              name: homey.name,
            })),
        },
      ]);

      activeHomey = answers.homey;
    }

    if (!activeHomey) {
      throw new Error('No Homey found');
    }

    const result = await this.setActiveHomey(activeHomey);

    Log(`You have selected \`${activeHomey.name}\` as your active Homey.`);

    return result;
  }

  async unselectActiveHomey() {
    await this.unsetActiveHomey();
    Log('You have unselected your active Homey.');
  }

  async createDelegationToken(opts) {
    await this._initApi();
    return this._api.createDelegationToken(opts);
  }
}

module.exports = AthomApi;
