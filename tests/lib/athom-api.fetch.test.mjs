import assert from 'node:assert';
import os from 'node:os';
import { afterEach, describe, it, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import AthomApi from '../../lib/AthomApi.js';

function mockProfile(athomApi, homeys) {
  mock.method(athomApi, 'getProfile', async () => {
    return {
      getHomeys() {
        return homeys;
      },
    };
  });
}

afterEach(() => {
  mock.restoreAll();
});

describe('AthomApi local discovery fetch behavior', () => {
  it('skips interface enumeration and ignores stale USB addresses by default', async () => {
    const athomApi = new AthomApi();
    mockProfile(athomApi, [{ id: 'homey-1', usb: '10.0.0.1' }]);
    const interfaces = mock.method(os, 'networkInterfaces', () => {
      return {};
    });

    const [homey] = await athomApi.getHomeys();
    assert.strictEqual(interfaces.mock.callCount(), 0);
    assert.strictEqual(homey.usb, undefined);
  });

  it('sets usb address when local ping returns a matching Homey id', async () => {
    const athomApi = new AthomApi();
    const homeys = [{ id: 'homey-1', name: 'Homey One' }];

    athomApi.usbDiscovery = true;
    mockProfile(athomApi, homeys);
    mock.method(os, 'networkInterfaces', () => ({
      en0: [{ address: '10.0.0.55' }],
      lo: [{ address: '127.0.0.1' }],
    }));
    mock.method(global, 'fetch', async (url, options) => {
      assert.strictEqual(url, 'http://10.0.0.1/api/manager/system/ping');
      assert.strictEqual(options.redirect, 'error');
      assert.ok(options.signal, 'Expected fetch timeout signal to be set');
      return {
        ok: true,
        headers: {
          get: (name) => (name === 'x-homey-id' ? 'homey-1' : null),
        },
      };
    });

    const result = await athomApi.getHomeys({ cache: false });

    assert.strictEqual(result[0].usb, '10.0.0.1');
  });

  it('ignores unmatched Homey ids from local ping responses', async () => {
    const athomApi = new AthomApi();
    const homeys = [{ id: 'homey-1', name: 'Homey One' }];

    athomApi.usbDiscovery = true;
    mockProfile(athomApi, homeys);
    mock.method(os, 'networkInterfaces', () => ({
      en0: [{ address: '10.0.0.55' }],
    }));
    mock.method(global, 'fetch', async () => ({
      ok: true,
      headers: {
        get: (name) => (name === 'x-homey-id' ? 'unknown-homey' : null),
      },
    }));

    const result = await athomApi.getHomeys({ cache: false });

    assert.strictEqual(result[0].usb, undefined);
  });

  it('ignores a failed USB probe even if the Homey ID matches', async () => {
    const athomApi = new AthomApi();
    athomApi.usbDiscovery = true;
    mockProfile(athomApi, [{ id: 'homey-1', name: 'Homey One' }]);
    mock.method(os, 'networkInterfaces', () => {
      return { usb: [{ address: '10.0.0.2' }] };
    });
    mock.method(global, 'fetch', async () => {
      return new Response(null, { status: 503, headers: { 'X-Homey-ID': 'homey-1' } });
    });
    const [homey] = await athomApi.getHomeys();
    assert.strictEqual(homey.usb, undefined);
  });

  it('probes one address per subnet, all at the same time', async () => {
    const athomApi = new AthomApi();
    const homeys = [{ id: 'homey-1', name: 'Homey One' }];

    athomApi.usbDiscovery = true;
    mockProfile(athomApi, homeys);
    mock.method(os, 'networkInterfaces', () => ({
      en0: [{ address: '10.211.55.2' }, { address: 'fe80::1' }],
      vnic1: [{ address: '10.211.55.3' }],
      vnic2: [{ address: '10.37.129.2' }],
      lo: [{ address: '127.0.0.1' }],
    }));

    // Hold every probe open so a sequential implementation cannot reach the second one.
    const inflight = [];
    mock.method(
      global,
      'fetch',
      (url) => new Promise((resolve) => inflight.push({ url, resolve })),
    );

    const pending = athomApi.getHomeys({ cache: false });
    await setImmediate();

    try {
      assert.deepStrictEqual(inflight.map(({ url }) => url).sort(), [
        'http://10.211.55.1/api/manager/system/ping',
        'http://10.37.129.1/api/manager/system/ping',
      ]);
    } finally {
      for (const { resolve } of inflight) {
        resolve({ ok: true, headers: { get: () => null } });
      }
    }

    await pending;
    assert.strictEqual(inflight.length, 2);
  });

  it('continues when local ping fetch fails', async () => {
    const athomApi = new AthomApi();
    const homeys = [{ id: 'homey-1', name: 'Homey One' }];

    athomApi.usbDiscovery = true;
    mockProfile(athomApi, homeys);
    mock.method(os, 'networkInterfaces', () => ({
      en0: [{ address: '10.0.0.55' }],
    }));
    mock.method(global, 'fetch', async () => {
      throw new Error('timeout');
    });

    const result = await athomApi.getHomeys({ cache: false });

    assert.deepStrictEqual(result, homeys);
    assert.strictEqual(result[0].usb, undefined);
  });
});
