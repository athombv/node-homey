# Contributing to Homey CLI

Run these commands from the root of your `node-homey` checkout. To validate a
Homey app instead, run `homey app validate` in the app directory.

## Local development

Use the Node.js version in [.nvmrc](.nvmrc). Install dependencies and run the
CLI from your checkout to try changes without replacing your global installation.

```sh
npm ci
node bin/homey.mjs --help
```

## Checks

```sh
npm run prettier:check
npm run lint
npm test
```

The standard tests run without a Homey, account credentials, network access or
Docker. App lifecycle tests use temporary copies of the projects in
`tests/fixtures/apps/`. Run `npm run test:coverage` for the same suite with the
coverage thresholds used by CI.

## Optional Docker smoke test

With a local Docker daemon running, use `npm run test:docker` to check the Docker
connection and container lifecycle. This test runs separately from CI and the
standard suite.

It pulls `alpine:3.20` if needed, runs a labeled container and removes the
container afterward. Set `HOMEY_TEST_DOCKER_IMAGE` to use another image or
`HOMEY_TEST_DOCKER_SOCKET` to select a different socket.

See [Releasing Homey CLI](RELEASING.md) for branch builds and releases.
