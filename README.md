# Homey

Command-line interface and type declarations for Homey Apps.

## Installation

```bash
$ npm i -g homey
```

## Getting started

To get started run:

```bash
$ homey --help
```

Or read the [getting started](https://apps.developer.homey.app/the-basics/getting-started) documentation.

## Cloud profiles and connection discovery

The CLI reuses your account profile and Homey list for five minutes across commands. After
adding a Homey, changing your network settings or updating your account, run either command
to refresh both.

```bash
homey list --refresh
homey whoami --refresh
```

If Cloud returns HTTP 429 for the profile, the CLI waits one minute before trying again, even
with `--refresh`. Switching between OAuth and a personal access token preserves each
credential's cooldown, even if the OAuth login expires. During that minute the CLI can use a
profile less than an hour old for the same credential. Without one, it reports the rate limit.
A failed lookup with a different credential preserves the cached profile and connection routes.
If another command holds the cache lock, the CLI waits up to 12 seconds to save a cooldown
or invalidate a rejected profile. If the write fails, the CLI reports the failure and the
original Cloud status. After a failed cooldown write, wait a minute before retrying.

If the OAuth token exchange returns HTTP 429, the CLI stops the request and waits one
minute before retrying that login's refresh. Concurrent commands share this cooldown,
including commands with `--refresh`. If the CLI cannot save this cooldown in settings, it
reports the OAuth 429 and the write failure. Wait a minute before retrying because other
commands cannot see the cooldown. You can still use a personal access token or a new login.

The CLI can reuse a successful HTTPS Cloud ping for 60 seconds for the same Homey and URL.
It verifies local and forwarded addresses with a live ping on each discovery. A recent successful
HTTPS route is checked before starting lower-priority probes. `homey api diagnose` always
probes live. Concurrent commands share a Homey login for the same credential and Homey.
API operations still run every time. The CLI never replays a command after a transport failure.

Account commands verify the Homey ID on discovery pings. With `--token --homey-id`,
the CLI checks the resolved HTTP or HTTPS LAN address with a live ping before sending
the token. If the check fails after an address change, run `homey list --refresh`.
An explicit `--token --address` uses the address you provided directly.

USB discovery is off by default. Pass `--usb` to enable it for one command, for example
`homey list --usb` or `homey app run --usb`. To enable it for a shell session, set
`HOMEY_USB=1`. Use `--no-usb` to override that setting. Enabling discovery keeps the usual
network fallback when no matching USB connection is found.
When a USB probe succeeds, the CLI verifies the Homey ID on that address during
authentication, even with a saved session and an outdated LAN address. Explicit
`--discovery-strategies` take precedence for account authentication.

The CLI stores these entries in `api-cache.json` next to `settings.json`. Login and logout
clear the cache. OAuth and each distinct developer token use separate Homey sessions. The
same token shares its session across `HOMEY_DEVELOPER_TOKEN` and `HOMEY_PAT`. On upgrade,
the CLI renews older Homey sessions whose owner cannot be verified. Concurrent commands
share OAuth refreshes and save Homey sessions under a settings lock. If the cache
cannot be cleared, logout reports the failure. Run `homey logout` again after restoring
write access. If settings contain malformed JSON, `homey logout` resets the
unreadable file. Run `homey login` and select your Homey again afterwards.
If `settings.json` is a symbolic link, the CLI locks and updates the target file.
Links to the same target share one cache and rate-limit cooldown. The cache lives
beside the target. For a custom filename such as `account.json`, the cache is
`account.json.api-cache.json`. If the target is missing, writes fail and the link stays intact.

## API command compatibility

Use `homey api schedules get-schedules` to list schedules and `homey api portal get-state`
to read Portal status. Run `homey api schedules --help` or `homey api portal --help`
for all operations. Availability depends on the Homey's software version.

For `homey api portal create-and-upload-diagnostic-report`, `--timeout` sets the HTTP
request timeout. Use `--report-timeout` to include the optional timeout in the report request.
Required boolean parameters accept only `true` or `false`, including `--value`, `--required`
and `--enabled`. Optional switches accept the same values. For example, `--remove-broken`
means `true`, and both `--no-remove-broken` and `--remove-broken=false` mean `false`.
When you repeat an optional switch, the CLI validates every value and uses the last one.
Numeric parameters reject empty or whitespace-only values. To clear a forwarded port,
pass `--value 0` explicitly.

Use `--firmware-version` for `homey api devices get-device-firmware-details` and
`homey api devices start-device-firmware-update`. The version is required for details
and optional when starting an update. Use `homey --version` to print the CLI version.

For Matter nodes, inspect the available update with
`homey api matter get-node-available-firmware-update --id <NODE_ID>`.
Homey now selects the available firmware. Older scripts using `--software-version`
will stop before sending a request. Run
`homey api matter install-node-available-firmware-update --id <NODE_ID>` only
if you accept the available version. Skip the install if you require an exact version.

Use `homey app run` to upload an app. The generated API commands omit the multipart
Devkit upload. The `--value` option for `homey api geolocation set-option-location`
accepts a JSON object, an `@file` containing JSON, or `null`. For
`homey api energy set-option-solar-top-daily-peaks-w`, pass an array of up to five
entries such as `--value '[{"date":"2026-07-12","watts":1300}]'` or clear it
with `--value null`. For string-valued capabilities, `--value null` preserves the
literal text `null`. Legacy weather and energy commands remain available for
Homeys that support those endpoints.

## Publishing from CI

Save your personal access token from [Homey Developer Tools](https://tools.developer.homey.app/me)
as a CI secret named `HOMEY_DEVELOPER_TOKEN`. Pass it to `homey app publish` as an environment
variable with the same name. This token lets you publish apps through your developer account.
A Homey API key grants access to a specific Homey.

The CLI and newly generated GitHub Actions workflows use `HOMEY_PAT` when `HOMEY_DEVELOPER_TOKEN`
is unset or empty. Both names accept the same token. Existing workflows can keep using
`HOMEY_PAT` until you update their secret references.

## Testing

Run the hermetic test suite without a Homey, account credentials, network access, or Docker:

```bash
npm test
```

Run the same suite with production coverage and the repository coverage thresholds:

```bash
npm run test:coverage
```

The app lifecycle tests copy the example apps in `tests/fixtures/apps` to temporary directories
before building or modifying them.

### Optional Docker smoke test

With a local Docker daemon running, verify the real Docker connection and container lifecycle:

```bash
npm run test:docker
```

The smoke test pulls `alpine:3.20` when it is not available locally, runs a one-shot labeled
container, and removes the container afterward. It is not part of normal tests or CI. Override the
image with `HOMEY_TEST_DOCKER_IMAGE` or the socket with `HOMEY_TEST_DOCKER_SOCKET` when needed.

## Releasing

Maintainers can find the stable and testing release procedures in [RELEASING.md](RELEASING.md).

## Shell completion

### Bash

Add this line to your `~/.bashrc`:

```bash
homey completion >> ~/.bashrc
```

Then restart your shell, or run:

```bash
source ~/.bashrc
```

### Zsh

Add this line to your `~/.zshrc`:

```bash
SHELL=/bin/zsh homey completion >> ~/.zshrc
```

Then restart your shell, or run:

```bash
source ~/.zshrc
```

## Homey API CLI

Use `homey api` for direct Homey API access.

### Raw requests

```bash
homey api raw --path /api/manager/system/
homey api raw --homey-id <HOMEY_ID> --path /api/manager/system/
homey api raw -X POST --path /api/manager/flow/flow --body '{"name":"Test Flow"}'
homey api raw -X POST --path /api/manager/flow/flow --body @payload.json
homey api raw --path /api/manager/system/ --token <TOKEN> --address http://192.168.1.100
homey api raw --path /api/manager/system/ --token <TOKEN> --homey-id <HOMEY_ID>
```

`--body` is only supported for `POST` and `PUT`, matching the `homey-api` call behavior.

### Schema introspection

```bash
homey api schema
homey api schema --manager devices --operation get-devices --json
homey api schema --json --jq '.managers | keys'
```

`--jq` requires the `jq` binary to be installed and available in `PATH`.

## Homey Apps SDK Documentation

Please visit https://homey.app/developer for more information.

## Useful links

### Z-Wave

The `zwave` installs [homey-zwavedriver](https://www.npmjs.com/package/homey-zwavedriver).

### Zigbee

The `zigbee` installs [homey-zigbeedriver](https://www.npmjs.com/package/homey-zigbeedriver).

### RF

The `rf` installs [homey-rfdriver](https://www.npmjs.com/package/homey-rfdriver), and copies pairing templates to `/.homeycompose/`.

### OAuth2

The `oauth2` installs [homey-oauth2app](https://github.com/athombv/node-homey-oauth2app).

### Log

The `log` installs [homey-log](https://www.npmjs.com/package/homey-log). You must still require the module in the app yourself:

```
const Log = require('homey-log');
```

Don't forget to add the `HOMEY_LOG_URL` variable to your `env.json`.
