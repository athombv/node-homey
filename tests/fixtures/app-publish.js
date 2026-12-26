'use strict';

const { AthomAppsAPI } = require('homey-api');
const AthomApi = require('../../services/AthomApi');

// Exercise the CLI through archive upload without an account or a live build.
AthomApi.getProfile = async () => {
  return { roleIds: [] };
};
AthomApi.createDelegationToken = async () => {
  return 'fixture-token';
};
AthomAppsAPI.prototype.call = async () => {
  return {
    url: 'https://upload.example.test/private-upload',
    method: 'PUT',
    headers: {},
    buildId: 'build-123',
  };
};

globalThis.fetch = async (url, options) => {
  if (url !== 'https://upload.example.test/private-upload') {
    throw new Error('Unexpected request');
  }

  for await (const chunk of options.body) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Expected an archive');
  }

  if (process.env.HOMEY_TEST_UPLOAD_FAILURE === '1') {
    return new Response(null, { status: 500, statusText: 'Upload failed' });
  }

  return new Response(null);
};
