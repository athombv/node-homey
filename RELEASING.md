# Releasing Homey CLI

Open **Actions → 📦 Release - Create Version**, select `develop`, and choose a channel.
Leave **Validate and pack without publishing or changing Git** enabled for a dry run.
Review the selected version and source commit before disabling it. Normal development
merges never publish. A dry run does not reserve a version or test publishing authentication.

| Channel  | Result when dry run is off                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `alpha`  | Publish `X.Y.Z-alpha.N` to npm `alpha` and tag an isolated version commit. Leave `develop` unchanged.                                                  |
| `beta`   | Commit and tag `X.Y.Z-beta.N` on `develop` and create an editable prerelease draft. Promote the tagged contents to `testing` to publish to npm `beta`. |
| `stable` | Tag `X.Y.Z` on `develop` and open a PR from `release/vX.Y.Z` to `master`. Promote to `production` for npm `latest`.                                    |

## Choosing a version

- `auto` continues the current prerelease core, or selects the next free patch after
  a stable version. Stable finalizes a prerelease by dropping its suffix.
- `patch`, `minor` and `major` bump the corresponding component of the version core.
  Patch skips occupied stable versions. Prerelease numbers begin at zero and advance
  past existing versions for the selected channel and core.
- `exact` requires `target_version`. Enter a stable core (`X.Y.Z`) or the full
  matching prerelease (`X.Y.Z-alpha.N` or `X.Y.Z-beta.N`). Leave this input blank
  for other version actions. After a dry run, choose the full version to keep the number.

For example, the legacy CLI beta occupied `4.6.5`. With `develop` at `4.6.4`, the next
available patch beta is `4.6.6-beta.0`, which can later become stable `4.6.6`.

To preview a beta from the command line, run

```sh
gh workflow run publish-package-npm.yml --ref develop -f channel=beta -f version=auto -f dry_run=true
```

## Branch builds

Run **🛠️ Development - Build Branch** on the branch under test. Download the
`branch-<commit>` artifact, extract the archive and install the included tarball
with `npm install --global ./homey-X.Y.Z-branch.RUN.ATTEMPT.tgz` using its actual filename.
This workflow uses a runner-only version. It creates no Git refs or public npm versions.

## Alpha releases

A live alpha run publishes the checked tarball from `develop` and pushes an annotated
tag on a version commit whose parent is the chosen source commit. The version commit
updates both manifests without disturbing a beta already on `develop`.
No promotion PR or GitHub Release is created. Slack reports alpha availability.

## Edit release notes

**📦 Release - Create Version** creates a GitHub draft with generated notes for
beta and stable versions. Edit the Markdown directly. Both options default to off.

- **Generate a developer changelog with AI** asks Copilot to replace the initial
  notes with a short changelog. Wait for the proposal before editing. If it fails,
  the GitHub draft remains available for manual review.
- **Announce this beta in Slack** records the selection on the annotated tag.
  Publish the reviewed draft as a prerelease with nonempty notes before promoting
  to `testing`. Otherwise publication stops. Unselected betas can keep their
  drafts private and do not block stable releases.

New tags record the production baseline. A subsequent beta compares with the
previous beta of the same version. A first beta and a stable release compare
with production. Historical tags without a recorded baseline use Git history.

Version dry runs skip drafts, Copilot, promotions and notifications. To preview
AI notes for an existing tag, run **📦 Release - Generate Changelog** on `develop`
with **dry-run** enabled. This writes the proposal to the Actions summary only.
Disable dry-run only to replace the notes on an existing draft. The workflow
checks the draft and tag again before saving and refuses published releases.

The generator uses `COPILOT_GITHUB_TOKEN`. After editing the instructions in
`.github/workflows/generate-changelog.md`, run `gh aw compile generate-changelog`
and commit the generated lock file alongside them.

## Beta releases

After version creation on `develop`, review and promote the tagged contents to `testing`.
Check that the resulting tree exactly matches the release tag. The first promotion from
the legacy `4.6.5` testing branch may require resolving manifest conflicts in favor of the
new tagged contents. Avoid pushing workflow-only changes to the old testing branch.

The updated publisher skips any push without a matching `vX.Y.Z-beta.N` tag and tree.
A merge commit with identical contents is fine. If more code is needed, create a new beta.
When ready for stable, select `stable` and `auto` on `develop`.

## Stable releases

1. Run **📦 Release - Create Version** on `develop` with channel `stable`.
2. Review the draft GitHub Release and the pull request from `release/vX.Y.Z` to `master`.
   The workflow pushes the version commit to `develop`, the annotated tag and the release
   branch atomically. Later changes on `develop` stay out of the pull request.
3. Merge the pull request into `master`. Merge commits, squash merges, and rebase merges are all
   supported, provided the resulting repository contents match the tagged release.
4. Edit the release notes as needed and publish the GitHub Release. The published notes must contain text.
5. Publishing the release and merging into `master` jointly cause a `master` to `production` pull
   request to be opened. Either action may happen first.
6. Review and merge the production pull request. The production workflow verifies the published
   release again before publishing the matching version to npm with the `latest` dist-tag. After a
   successful stable publish, it posts the GitHub Release changelog to the Developer Platform testing channel.

CI checks the release branch still points to the tagged commit. For both promotion PRs,
the source and the resulting merge must match the tagged contents. Avoid using **Update
branch** on the release PR because it would move the branch off the tagged commit.

Finish each stable promotion before creating another beta or stable version. The
workflow checks pending stable tags merged into `develop`, stable draft GitHub Releases and
open promotion PRs, including older PRs from `develop` to `master`. The production
baseline must match a published stable GitHub Release, its tagged contents and npm
`latest`. This lets `develop` carry a newer beta.

## Release summaries

Check the Actions run summary for the selected version, source commit, Git tag,
npm channel and exact install or launch command. A dry run shows the proposed
tag and links to the package page. After publication the link opens the exact
version. Beta preparation identifies the next promotion step. Stable
preparation links to GitHub Releases and the promotion PR.

After a new upload, **Verify the npm tag and download** waits up to ten minutes
for the selected npm tag to point to the uploaded version. It checks the registry
metadata, downloads the tarball and compares its SHA-512 digest with the file
that was uploaded. Only then do notifications and the dashboard refresh start.
**Summarize release delivery** records the upload, verification time, notifications
and dashboard result, including skipped or failed jobs.

Keep the matching `release-contract.test.mjs` tests in Homey CLI and Homey API
aligned. Homey MCP shares the alpha checks and has its own delivery workflow.

## Developer Platform dashboard

Each verified npm upload requests an update in the Homey Developer Platform
repository. It reads current registry tags and maintains the Slack topic and
one pinned message. A skipped upload or dry run sends no request. Dashboard
delivery runs independently of the release announcement.

To refresh without publishing or posting a release, run **💬 Slack - Refresh
Developer Platform Dashboard** on `develop`. This dispatches the central
workflow on `master`. The dispatch job uses the existing organization bot
credential and does not check out code. It links to the exact dashboard run in
the Actions summary and waits up to 30 minutes for that run to succeed.

## Slack and Discord notifications

### Internal Slack

Each verified new npm upload sends a one-line deployment notice to
`#development-notifications`. Dry runs, branch builds and retries that skip
the upload send nothing. The deployment notice and testing announcement
run independently. Retry only the failed notification job after checking
the destination for a previous delivery.

In `#testing-homey-developer-platform`, stable uploads get the GitHub Release
notes and alphas get a short npm link. Selected betas use the published GitHub
prerelease text. The message includes install instructions and links.
A beta preview needs the tag and a GitHub draft or published prerelease.
A resend needs published notes and the current npm version.

To send a message manually, open **Actions → 📦 Release - Notifications** on
`develop`. For internal messages, leave `release_tag` blank for the current production release. Enter
`vX.Y.Z-alpha.N` or `vX.Y.Z-beta.N` to select a prerelease. This workflow never
publishes a package or changes Git.

| Operation                 | Destination and checks                                                                                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slack-preview` (default) | Posts a labeled preview to `#development-slack-test`. Stable and beta previews can use a draft. Alpha previews need a matching Git tag.                                                              |
| `slack-resend`            | Posts to `#testing-homey-developer-platform`. The version must match its Git tag and the current npm channel. Stable resends also require the production tree and a published stable GitHub Release. |

Use `slack-resend` to recover a missing stable notification or deliberately
announce a published prerelease. Check for an existing message first because
each dispatch sends a new one. The legacy `4.6.5` beta lacks a `-beta.N` suffix
and cannot be announced as a prerelease.

Internal Slack messages use the `SLACK_HOMEY_GITHUB_APP` secret and the channel IDs in
`SLACK_DEVELOPMENT_SLACK_TEST_CHANNEL_ID`, `SLACK_DEVELOPMENT_NOTIFICATIONS_CHANNEL_ID`
and `SLACK_TESTING_HOMEY_DEVELOPER_PLATFORM_CHANNEL_ID`.

### Homey Community

In **Actions → 📦 Release - Notifications** on `develop`, set `release_tag` to
a published stable tag or leave it blank for the latest eligible
GitHub Release. Choose the preview operation for the intended destination.

| Operation           | Result                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `preview`           | Labeled messages in both private `#release-test` channels                                              |
| `community-preview` | Slack `#release-test` only                                                                             |
| `discord-preview`   | Discord `#release-test` only                                                                           |
| `forum-preview`     | Draft in the private platform run summary and a downloadable `forum.md` for seven days. Sends nothing. |

This repository calls [Developer Platform](https://github.com/athombv/homey-developer-platform/actions/workflows/dashboard.yml)
(`dashboard.yml`) with the package name `homey`, operation and tag.
The organization bot dispatches the request and waits for the private platform
run. The release summary links to that run and reports Slack and Discord
separately. A platform failure or timeout fails the requesting job. If it times
out, inspect the linked run before retrying.

Only pushes to `production` can request `validate` and `release` from this
repository. Both run on the platform's `master` branch. Previews default to
`master` and can use `HOMEY_PLATFORM_PREVIEW_REF` to test a platform branch.

1. Before publishing a stable version from `production`, `validate` checks the
   published GitHub Release without sending messages. If the notes contain only
   headings or private links, add a description and rerun the failed job.
   Publication requires a successful check.
2. After a new upload passes **Verify the npm tag and download**, `release`
   includes the production run ID. The platform verifies the source run, tagged
   contents, npm `latest` and tarball integrity before its independent Slack
   and Discord jobs send the notes and install command. Alphas, betas and dry
   runs skip these community steps.

Community messages include GitHub links only for repositories confirmed public.
The platform checks each linked repository separately. Public delivery defaults
to off. Each platform uses private `#release-test` unless its central variable
(`SLACK_PUBLIC_PACKAGES` or `DISCORD_PUBLIC_PACKAGES`) lists `homey` among
the comma-separated packages enabled for `#developers`. Manual previews always
stay private.

Internal Slack keeps its original notes and links. The `dashboard` operation
refreshes the topic and pinned message independently.

#### Recover a partial delivery

Open the linked platform run from the release summary. Check the result and
destination for each channel. If Slack succeeded and Discord failed, check
Discord for the message before retrying. An unconfirmed receipt blocks another
send until a maintainer [reconciles the receipt](https://github.com/athombv/homey-developer-platform/blob/master/docs/community-notifications.md).
Mark it delivered if the message exists, or failed only after confirming it
was never posted.

Use **Re-run failed jobs** on the original platform run while its announcement
artifact is available (up to 14 days). **Re-run all jobs** restores the original
announcement and destinations from the private platform check. Both paths skip
confirmed deliveries and stop if a verified release tag has moved.
No npm upload is needed. The original product run keeps its recorded result.

Retrying this repository's notification job starts a new platform run and
recalculates destinations. Check the current routing first. Automatic delivery
skips channels already confirmed for the same package and tag. For previews,
duplicate protection applies only within the original platform run. Starting
a new preview deliberately sends again.

### Preview locally without posting

The Slack publish workflow and local previews use the same [message layout](.github/slack/release.mjs).
With Node.js 24 and GitHub CLI signed in to an account with access to
[athombv/gh-athom](https://github.com/athombv/gh-athom), install the extension once and try a
bundled example from this checkout.

```sh
gh extension install athombv/gh-athom
gh athom slack preview --fixture standard --json
gh athom slack preview --fixture beta --json
```

Use `--fixture alpha`, `--fixture long` or `--fixture empty` for other examples. Omit the fixture to
use the latest GitHub Release, or select a tag with `--release v4.6.4`. Both `--json` and
`--builder` work without a Slack token and skip sending a message.

### Post a live preview

For live previews, follow the [extension setup](https://github.com/athombv/gh-athom#setup)
to configure the bot token outside the repository. Run `gh athom slack preview --watch` and
edit `.github/slack/release.mjs`. Saving changes updates one labeled message in
`#development-slack-test`. Stop with Ctrl+C.

## Recovering from failures

All public channels compare the packed tarball's SHA-512 integrity with npm. Rerunning
a publish skips an identical package and leaves the npm tags untouched. Conflicting
contents and registry errors stop the workflow. Allow time for npm to process an upload.

If a community message failed, [recover the affected channel](#recover-a-partial-delivery).
For verification or internal delivery failures, retry the failed job on the
original run. Retrying verification also runs its dependent jobs.
This leaves the upload untouched. For a timeout, first confirm that the npm tag
has caught up. For a digest mismatch, investigate the package before retrying.
Check internal Slack before retrying a notification. To retry just the dashboard,
use the manual dashboard refresh above.

For an interrupted alpha publication, **Re-run all jobs** on the original run to
reuse the version and source commit. If publication succeeded and tagging failed,
this can repair the tag. A missing selection cache stops retries. If necessary,
inspect npm and Git before recovering a missing tag manually. A fresh alpha run
never claims a previously published version.

For beta and stable, the workflow pushes `chore(release): vVERSION` and its annotated
`vVERSION` tag together. Stable also creates `release/vVERSION` in the same push. If
draft creation fails after this push, create the missing draft from the existing tag.
If PR creation fails, open `Release vVERSION` from `release/vVERSION` to `master`
and link the draft. If the branch was deleted, recreate it from the tagged commit.
Keep the tag unchanged and avoid running another bump.

The promotion workflow is safe to rerun manually. It opens a pull request only after both the
published GitHub Release and matching tagged contents on `master` exist, and it does nothing if a
promotion pull request is already open or production already has the release version.
