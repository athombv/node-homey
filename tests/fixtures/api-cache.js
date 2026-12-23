'use strict';

const { appendFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Util } = require('homey-api');

// Run the actual CLI and SDK in separate processes, replacing only network I/O.
os.networkInterfaces = () => {
  return { usb: [{ address: '10.0.0.2' }] };
};

globalThis.fetch = async (url) => {
  const { pathname } = new URL(url);
  appendFileSync(path.join(process.env.HOMEY_HOME, 'requests'), pathname + '\n');
  return new Response(null, { headers: { 'X-Homey-Id': 'office' } });
};

Util.fetch = async (url, options, timeout) => {
  const { pathname } = new URL(url);
  appendFileSync(path.join(process.env.HOMEY_HOME, 'requests'), pathname + '\n');

  if (pathname.endsWith('/oauth2/token')) {
    if (new URLSearchParams(options.body).get('refresh_token') === 'limited') {
      return new Response('Too many requests', { status: 429 });
    }
    return Response.json({ access_token: 'renewed', refresh_token: 'rotated' });
  }

  if (pathname.endsWith('/user/me')) {
    if (options.headers.Authorization === 'Bearer expired') {
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }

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

  if (pathname === '/api/manager/schedules/schedule') return Response.json({});
  if (pathname === '/api/manager/portal/state') return Response.json({ paired: false });
  if (pathname === '/api/manager/portal/fixture/settings' && options.method === 'POST') {
    return Response.json(JSON.parse(options.body));
  }
  if (pathname === '/api/manager/matter/node/1/firmware-update' && options.method === 'POST') {
    return Response.json(JSON.parse(options.body));
  }
  if (pathname === '/api/manager/portal/fixture/diagnostic-report' && options.method === 'POST') {
    return Response.json({ body: JSON.parse(options.body), timeout });
  }
  if (pathname === '/api/manager/devices/device/one/firmware/details' && options.method === 'GET') {
    return Response.json({ version: new URL(url).searchParams.get('version') });
  }
  if (pathname === '/api/manager/devices/device/one/firmware/start' && options.method === 'POST') {
    return Response.json(JSON.parse(options.body));
  }
  if (pathname === '/api/manager/matter/node/one/force-update' && options.method === 'POST') {
    return Response.json(JSON.parse(options.body));
  }
  if (pathname === '/api/manager/updates/update' && options.method === 'POST') {
    return Response.json(JSON.parse(options.body));
  }

  if (pathname === '/delegation/token') {
    // Let competing processes observe a cold session before the first login completes.
    await delay(250);
    return Response.json('delegated');
  }
  if (pathname === '/api/manager/users/login') return Response.json('renewed-session');
  if (pathname === '/api/manager/sessions/session/me') return Response.json({ id: 'session' });

  const echoPaths = [
    '/api/manager/schedules/scheduletarget/homey:device:fixture/default-state',
    '/api/manager/backup/option/automaticBackupsEnabled',
    '/api/manager/updates/option/autoupdate',
    '/api/manager/google-assistant/option/enabled',
    '/api/manager/devices/device/one/external-service-pin',
    '/api/manager/ble/debug',
    '/api/manager/system/option/forwardedPort',
    '/api/manager/geolocation/option/location',
    '/api/manager/energy/option/solarTopDailyPeaksW',
    '/api/manager/devices/device/one/capability/note',
  ];
  if (echoPaths.includes(pathname) && options.method === 'PUT') {
    return Response.json(JSON.parse(options.body));
  }

  if (pathname === '/api/example') return Response.json({ live: true });

  throw new Error('Unexpected request to ' + pathname);
};
