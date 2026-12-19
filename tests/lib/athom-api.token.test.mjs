import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AthomCloudAPI } from 'homey-api';

import AthomApi from '../../lib/AthomApi.js';
import Settings from '../../services/Settings.js';

describe('AthomApi developer token selection', () => {
  const cases = [
    ['uses HOMEY_DEVELOPER_TOKEN', { HOMEY_DEVELOPER_TOKEN: 'preferred' }, 'preferred'],
    [
      'prefers HOMEY_DEVELOPER_TOKEN when both tokens are set',
      { HOMEY_DEVELOPER_TOKEN: 'preferred', HOMEY_PAT: 'legacy' },
      'preferred',
    ],
    ['keeps supporting HOMEY_PAT alone', { HOMEY_PAT: 'legacy' }, 'legacy'],
    [
      'falls back to HOMEY_PAT when HOMEY_DEVELOPER_TOKEN is empty',
      { HOMEY_DEVELOPER_TOKEN: '', HOMEY_PAT: 'legacy' },
      'legacy',
    ],
    ['uses the stored login when neither variable is set', {}, 'stored'],
  ];

  for (const [name, env, expected] of cases) {
    it(name, async (t) => {
      const originalEnv = process.env;
      process.env = env;
      t.after(() => {
        process.env = originalEnv;
      });

      t.mock.method(Settings, 'get', async (key) => {
        if (key === 'homeyApi') return { token: { access_token: 'stored' } };
        return null;
      });
      const execute = t.mock.method(AthomCloudAPI.prototype, 'onCallRequestExecute', async () => {
        return Response.json('delegated');
      });

      const api = new AthomApi();
      await api.createDelegationToken({ audience: 'apps' });

      const { request } = execute.mock.calls[0].arguments[0];
      assert.equal(request.headers.Authorization, `Bearer ${expected}`);
    });
  }
});
