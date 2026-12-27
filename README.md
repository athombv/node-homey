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

## App development guidance

Run `homey app guide` from an app directory or pass `--path <app-directory>`.
The guide reads the project and explains which files to edit, how to build
and which validation level to use. It reads the editable manifest and leaves
project files untouched. Outside an app directory it prints general guidance.

`homey app create` includes an editable `AGENTS.md` by default for JavaScript,
TypeScript and Python apps. It points coding agents to the installed CLI's guide.
Answer no at the prompt or pass `--no-agents` to skip the file, including with
`--yes` or `HOMEY_HEADLESS=1`. Existing projects can use the guide without this file.

## Connecting to Homey

The CLI caches your profile and Homey list for five minutes. Run `homey list --refresh`
or `homey whoami --refresh` to update both. If you hit a rate limit, wait a minute before retrying.

USB discovery is off by default. Use `--usb` for one command, such as `homey app run --usb`,
or set `HOMEY_USB=1` for your shell session. Use `--no-usb` to override it.

## App manifests

Use `homey app manifest --json` to inspect the assembled manifest from the current
project sources, including drivers, Flow cards and translations. This command
doesn't write files, compile code, copy dependencies or validate the app.
It works without an existing build. For example, list the driver IDs with
`homey app manifest --json | jq -r '.drivers[]?.id'`.

For Compose projects, edit `.homeycompose/app.json`. The CLI writes the assembled
manifest to `.homeybuild/app.json` during a build. Validation uses temporary output.
Building and validating can still update runtime locales and driver views.

### Migrating an existing app

Starting with CLI 4.10.0, new Compose apps have no root `app.json`. If your
project has both `.homeycompose/app.json` and a root `app.json`, builds,
validation and version bumps keep the root copy in sync, even if Git ignores it.
Move any manual edits into the Compose sources before running those commands.

To stop generating the root copy, first check imports, build scripts, tests and
CI. Use CLI 4.10.0 or later everywhere, since older versions can recreate the file.
Delete the root `app.json` and commit the deletion if Git tracks it. To opt back in,
create an empty root `app.json` and run `homey app build`.

Use `homey app manifest --json` for current metadata, `homey app version … --json`
for the updated version and `homey app publish --json` for the uploaded build.
Use `.homeybuild/app.json` only when you want the last built version.

Check TypeScript imports and bundler configuration too. An import of
`./app.json` can fail with `TS2307` on a clean checkout after removal.
For runtime metadata, read the packaged app's
`app.json` when the app starts. For compile-time metadata, use `homey app manifest --json`
or have your build script read the assembled `.homeybuild/app.json` that the
CLI stages before running `npm run build`. Treat that file as read-only. If your
build script changes it, the CLI warns and restores the assembled manifest.
Make changes in the Compose sources before starting the build.

Without `.homeycompose/app.json`, keep the editable root `app.json`. This includes
legacy apps with a `.homeycompose/` directory but no Compose manifest.

## Reusing a Node.js build

Run `homey app build` once. Then `homey app run --skip-build` and
`homey app install --skip-build` validate and reuse the app in `.homeybuild/`.
The CLI prints the app ID and version it will use. Rebuild to pick up source changes.
Runtime settings in `env.json` and live widget previews still come from the project.
Python apps always rebuild.

Commands take an exclusive lock while preparing, validating and packing the build.
If another command is using `.homeybuild/`, retry once it finishes. Publishing
uploads the archive packed during validation, even if you rebuild during the upload.

Each local Docker run takes a private copy of the validated app before releasing
the lock. The CLI uses the system temporary directory or, if that directory is
inside the app, the project's parent directory. Rebuilding the project won't
change a running app. Restart it to pick up a new build. Live widget previews
and modules linked with `--link-modules` still use their original paths.
The CLI removes the copy when the session ends.

The CLI writes `.homeybuild/.homey-build-complete` after preparing production
dependencies, compiling TypeScript when needed and passing validation. On reuse,
it checks for this marker, compares the built app ID with the project's editable
manifest and validates the build again. If you edit or delete files inside
`.homeybuild/`, rebuild to restore them.

Rebuild once after upgrading from a CLI without this marker. `app validate`,
`app review` and `app translate` check the current project and preserve any
existing build. They do not update the files reused by `--skip-build`.

For JavaScript and Python, validation uses a temporary directory outside the app
and leaves `.homeybuild/` in place. If the system temp directory is inside the app,
the CLI uses the app’s parent directory. TypeScript build scripts require `.homeybuild/`, so the
CLI temporarily saves the previous build in `.homeybuild-validation/.homeybuild/`.
If you press Ctrl+C, the CLI waits for the script to stop and restores the build.
After a forced shutdown, check `.homeybuild-validation/` for the saved build and
move that directory aside before retrying.

## Reviewing an app

Run `homey app review` from an app directory. The default uses `OPENAI_API_KEY` with
`openai/gpt-6-luna`. For Anthropic, set `ANTHROPIC_API_KEY` and choose an Anthropic model
with `--model`.

To use your ChatGPT plan, install [Codex CLI](https://developers.openai.com/codex/cli/)
0.179.0 or newer, sign in with ChatGPT, and run the review locally.

```bash
codex login
homey app review --auth codex
```

Codex sends the review prompt, filtered source, app-specific instructions and images
through its OpenAI provider. Your local Codex configuration and managed policies apply.
Reviews count toward Codex usage limits. Codex uses your configured model by default.
Use `--model openai/<model>` to select another model available to your account.

To use your Claude plan, install the unmodified [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
on your PATH and sign in directly with Anthropic. This integration was tested
with Claude Code 2.1.355. On Windows, Homey can launch either the native installation
or the executable installed by npm.

```bash
claude auth login
homey app review --auth claude
```

Homey checks for a first-party Claude plan login and runs the local `claude -p` command.
Use `--model anthropic/sonnet` to select a model or omit `--model` for Claude Code’s
default in restricted mode. Homey resolves a relative `CLAUDE_CONFIG_DIR` from your
current directory and honors `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`.
Homey leaves [authentication](https://code.claude.com/docs/en/legal-and-compliance)
to Claude Code. It does not read login credentials, forward provider keys or fall back
to API authentication. Signed-in reviews
[count toward your plan limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).
If your organization enables [usage credits](https://support.claude.com/en/articles/12005970-manage-usage-credits-for-team-and-seat-based-enterprise-plans),
reviews can incur charges after your included usage runs out.

Claude Code sends the review prompt, filtered source, app-specific instructions and
images to Anthropic. Homey runs it in a temporary directory with safe and restricted
modes, built-in and MCP tools disabled, and session persistence off. Before sending app
content, Homey checks the active process’s plan, permission mode, tool restrictions and
MCP server list. If Claude Code cannot confirm these settings, the review stops.
Claude Code reports the exact tool list only after receiving input. At that point,
Homey stops the review if any tool other than structured output is available.

Admin policies and managed hooks can still apply. An exclusive
[managed MCP configuration](https://code.claude.com/docs/en/managed-mcp) prevents startup.
Check your organization’s policies before submitting code.

During a review, the CLI shows the model and elapsed time. With either local CLI, the model
appears when the session starts. Piped output uses one line per stage and
`--json` keeps progress out of the result. Press Ctrl+C to stop waiting and exit
with code 130. The provider may still process a request it already received.

Place app-specific guidance in `.homeyreview.md` at the root of your app. All authentication
modes apply the same ignore rules, file size limits and redaction as for source files.
The reviewer includes nonblank guidance once and keeps App Store rules in effect.

For apps with a `.homeycompose/` directory, the reviewer uses the validated manifest
as `app.json`. Other apps submit the original file. Both follow the same ignore rules.

The reviewer also applies `.gitignore` and `.homeyignore` to app images. Use `--verbose`
or a dry run to see which app images were selected. Required assets still need to pass
publish validation.

Codex mode requires an isolated, temporary thread with no tools or workspace access.
If sign-in or isolation fails, the review stops without falling back to an API key.
Homey forwards proxy settings and the certificate bundle paths in `CODEX_CA_CERTIFICATE`
and `SSL_CERT_FILE` to Codex. Relative paths resolve from the directory where you run Homey.

To inspect the file list and exclusions before submitting anything, run
`HOMEY_AI_REVIEW_DRY_RUN=1 homey app review --auth codex --verbose`. Replace `codex` with `claude`
to preview a Claude Code review. A dry run intentionally exits with an error before
starting either CLI.

## Publishing from CI

Save your personal access token from [Homey Developer Tools](https://tools.developer.homey.app/me)
as a CI secret named `HOMEY_DEVELOPER_TOKEN`. Pass it to `homey app publish` as an environment
variable with the same name. This token lets you publish apps through your developer account.
A Homey API key grants access to a specific Homey.

The CLI and newly generated GitHub Actions workflows use `HOMEY_PAT` when `HOMEY_DEVELOPER_TOKEN`
is unset or empty. Both names accept the same token. Existing workflows can keep using
`HOMEY_PAT` until you update their secret references.

### JSON results for automation

Use `--json` to get the result of a version change or upload directly. The commands
write one JSON object to stdout and send progress and interactive prompts to stderr.
Check the exit status before using the result. Command failures exit with code 1
and return an object such as `{"error":"Missing changelog for v1.2.4, and running in headless mode."}`.
Argument parsing errors are reported by the CLI on stderr.

```sh
homey app version patch --changelog "Improve pairing" --json
```

```json
{
  "id": "com.example.app",
  "previousVersion": "1.2.3",
  "version": "1.2.4"
}
```

With `--commit`, the CLI also creates a Git commit and tag. It commits the editable
manifest and any requested changelog update. Version changes check Compose
inputs without rebuilding the app or rewriting runtime files.
If you omit the changelog and no English entry
exists, the CLI uses the version bump message for the tag. A failed tag
leaves the commit in place and returns an error. Check the commit before
retrying a version bump. Set `HOMEY_HEADLESS=1` to skip the optional push prompt.

For unattended uploads, set `HOMEY_HEADLESS=1` and provide an English changelog
for the current version. Interactive confirmation still applies with `--json` alone.

```sh
HOMEY_HEADLESS=1 homey app publish --json
```

```json
{
  "id": "com.example.app",
  "version": "1.2.4",
  "buildId": "build-123",
  "url": "https://tools.developer.homey.app/apps/app/com.example.app/build/build-123"
}
```

The URL opens the uploaded build in Developer Tools. Uploading a build leaves
the decision to release it to the developer. If an optional Git step fails after
an interactive upload, the CLI warns on stderr in JSON mode and still returns
the uploaded build ID and URL.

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

Maintainers can find the release and branch build procedures in [RELEASING.md](RELEASING.md).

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
