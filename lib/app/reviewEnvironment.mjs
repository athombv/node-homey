import { resolve } from 'node:path';

// The local CLI owns sign-in. Never inherit provider credentials or endpoint overrides.
export function reviewEnvironment({ configHome, certificates }) {
  const env = {};
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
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
    configHome,
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }

  // Resolve CA bundles before switching to the temporary review directory.
  for (const key of ['SSL_CERT_FILE', ...certificates]) {
    const bundle = process.env[key];
    if (bundle) env[key] = resolve(bundle);
  }

  return env;
}
