# Homey CLI

Create, test and publish Homey apps, or use the Homey API from your terminal.

## Getting started

Install [Node.js](https://nodejs.org/) 24 or later, then install the CLI.

```sh
npm install --global homey
```

Run `homey app create` to start a new app. The CLI includes an `AGENTS.md` file
for coding agents by default. Pass `--no-agents` to skip it.

Enter the app directory. Install dependencies before validating an existing
TypeScript project. Python apps may need Docker to prepare dependencies.

Use the guide to find the editable manifest, then validate your changes.

```sh
homey app guide
homey app validate --level debug
```

To test locally, start Docker, sign in and select your Homey.

```sh
homey login
homey select
homey app run
```

Use `homey app run --remote` to run the app directly on Homey Pro, Homey Pro mini
or Homey Self-Hosted Server.

Use `homey app run --usb` to enable USB discovery. If a Homey is missing from
the list, try `homey list --refresh`.

## Developing an app

Use `homey app driver create` to add a device driver. Run `homey app --help`
to explore other commands or see the [Homey Apps SDK documentation](https://apps.developer.homey.app/).

### App manifests

Run `homey app manifest --json` to inspect the assembled manifest without building
or writing files. For example, list the driver IDs with
`homey app manifest --json | jq -r '.drivers[]?.id'`.

When `.homeycompose/app.json` exists, the CLI reads it to select the runtime.
`homey app build`, `homey app validate` and `homey app run` generate the root
`app.json` from Compose sources, even if the previous output is missing or invalid.
Node.js apps using `--skip-build` still need a previously built app.

Without `.homeycompose/app.json`, the root `app.json` remains the source manifest.

### Reusing a Node.js build

After `homey app build`, use `homey app run --skip-build` or
`homey app install --skip-build` to reuse the last build. Rebuild after source
changes. Validation, review and translation preserve the previous build.
Python apps always rebuild.

Restart a local Docker run to pick up a new build. Only local Docker runs serve
widget files live from `widgets/<id>/public/`. Remote runs and installs use the
built files. Both run and install read the current `env.json`.

## Reviewing an app

AI reviews send selected source files, images and instructions to OpenAI or Anthropic.
API charges, plan limits and usage credits may apply. Preview the selection first.
The dry run skips the model call and intentionally exits with code 1.

```sh
HOMEY_AI_REVIEW_DRY_RUN=1 homey app review --verbose
```

Use `homey app review` for a first submission or `homey app review --type update`
for a published app. See [review setup and data handling](https://github.com/athombv/node-homey/blob/develop/docs/app-review.md)
to choose a provider and check which files the reviewer includes.

## Publishing from CI

Save your personal access token from [Homey Developer Tools](https://tools.developer.homey.app/me)
as a CI secret and pass it to the CLI as `HOMEY_DEVELOPER_TOKEN`. Existing
workflows can still use `HOMEY_PAT` as a fallback.

This example increments the patch version and adds an English changelog entry.

```sh
homey app version patch --changelog "Improve pairing" --json
```

The result includes `id`, `previousVersion` and `version`. With `--commit`, the CLI
commits the editable manifest, the generated root manifest if tracked and any
changelog update, then creates a Git tag.

**Check the version and Git state before retrying a failed bump.** The version
can change even if the changelog update, commit or tag fails.

For an unattended upload, set `HOMEY_HEADLESS=1` and provide an English changelog
entry for the current version. `--json` alone still allows prompts.

```sh
HOMEY_HEADLESS=1 homey app publish --json
```

Both commands write JSON to stdout and progress to stderr. Check the exit status
before parsing stdout. Command failures return `{"error":"…"}`, but argument
errors can leave stdout empty and print usage to stderr.

A successful upload returns `id`, `version`, `buildId` and a Developer Tools `url`.
You decide when to release the uploaded build.

## Homey API

List devices on the selected Homey or inspect the schema for that operation.

```sh
homey api devices get-devices --json
homey api schema --manager devices --operation get-devices --json
```

Use `homey api --help` to explore managers and `homey api raw --help` for direct
HTTP requests. The `--jq` option requires [jq](https://jqlang.org/) on your PATH.

## Shell completion

Run the command for your shell **once in your terminal**, then restart the shell.

- Bash — `SHELL=/bin/bash homey completion >> ~/.bashrc`
- Zsh — `SHELL=/bin/zsh homey completion >> ~/.zshrc`

## Contributing

See the [contributor guide](https://github.com/athombv/node-homey/blob/develop/CONTRIBUTING.md)
for local development and tests, or the [release guide](https://github.com/athombv/node-homey/blob/develop/RELEASING.md)
for publishing the CLI.
