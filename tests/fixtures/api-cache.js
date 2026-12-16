'use strict';

const { appendFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Util } = require('homey-api');

// Run the actual CLI and SDK in separate processes, replacing only network I/O.
os.networkInterfaces = () => {
  return {};
};

Util.fetch = async (url) => {
  const { pathname } = new URL(url);
  appendFileSync(path.join(process.env.HOMEY_HOME, 'requests'), pathname + '\n');

  if (pathname.endsWith('/user/me')) {
    return Response.json({
      _id: 'account',
      firstname: 'Ada',
      roleIds: ['app_developer_trusted'],
      devices: [],
      homeys: [
        {
          _id: 'office',
          name: 'Office',
          users: [{ userId: 'owner' }],
          platform: 'cloud',
          apiVersion: 3,
          remoteUrl: 'https://office.invalid',
        },
      ],
    });
  }

  if (pathname === '/api/manager/system/ping') {
    return Response.json(true, { headers: { 'X-Homey-Id': 'office' } });
  }

  if (pathname === '/api/example') return Response.json({ live: true });

  throw new Error('Unexpected request to ' + pathname);
};
