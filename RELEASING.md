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
   release again before publishing the matching version to npm with the `latest` dist-tag.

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
npm channel and exact install command. A dry run shows the proposed
tag and links to the package page. After publication the link opens the exact
version. Beta preparation identifies the next promotion step. Stable
preparation links to GitHub Releases and the promotion PR.

After a new upload, **Verify the npm tag and download** waits up to ten minutes
for the selected npm tag to point to the uploaded version. It checks the registry
metadata, downloads the tarball and compares its SHA-512 digest with the file
that was uploaded. Only then do notifications and the dashboard refresh start.
**Summarize release delivery** records the upload, verification time, notifications
and dashboard result, including skipped or failed jobs.

## Developer Platform dashboard

Each verified upload requests a dashboard refresh independently of release
announcements. To refresh without posting another announcement, run
**💬 Slack - Refresh Developer Platform Dashboard** on `develop`.

## Release notifications

Developer Platform sends an internal deployment notice for each verified npm
upload. It also sends a short alpha link, reviewed notes for selected betas
or the stable release announcement. Dry runs, branch builds and skipped uploads
send nothing.

For alpha uploads the verification job includes the exact version in its name,
for example **Verify the npm tag and download (v1.2.3-alpha.4)**. Developer
Platform uses this to identify the verified upload even if the Git tag push
fails. Repairing the tag on a retry does not repeat the upload or notifications.

Before stable publication, the platform validates the published GitHub Release.
Include a description that makes sense without private links. Review generated
text and links before publishing. After a verified stable upload, the platform
sends community announcements to the configured destinations. Manual
community previews stay private.

Open **Actions → 📦 Release - Notifications** on `develop`. This workflow
does not publish a package. All operations except `forum-preview` send messages.

| Operation                 | Effect                                                     |
| ------------------------- | ---------------------------------------------------------- |
| `slack-preview` (default) | Post a labeled internal Slack test                         |
| `slack-resend`            | Send a new internal announcement for the published version |
| `preview`                 | Test community Slack and Discord                           |
| `community-preview`       | Test community Slack only                                  |
| `discord-preview`         | Test Discord only                                          |
| `forum-preview`           | Save a forum draft in the linked platform run              |

Use the full Git tag, including `v`, for `release_tag`.
Internal Slack defaults to the current production version. To preview a
beta or stable draft, specify its tag. Alpha and beta previews require
matching tagged package metadata. Resends require the current npm channel
and matching tag. Beta and stable resends also require published GitHub
notes, and stable resends must match production.
The legacy `4.6.5` beta lacks the `-beta.N` suffix and cannot be announced as a prerelease.

For community previews, choose a published stable tag or leave
the field blank for the latest eligible GitHub Release.

### Recover a partial delivery

Open the linked platform run and check the affected destination before
retrying, especially after a timeout. Use **Re-run failed jobs** on the
original platform run to skip confirmed deliveries and preserve community
announcements. Ask a platform maintainer to reconcile any uncertain delivery.
A new preview or internal resend can send the message again. No additional
npm upload is needed.

## Recovering from failures

All public channels compare the packed tarball's SHA-512 integrity with npm. Rerunning
a publish skips an identical package and leaves the npm tags untouched. Conflicting
contents and registry errors stop the workflow. Allow time for npm to process an upload.

If a community message failed, [recover the affected channel](#recover-a-partial-delivery).
For verification failures, retry the failed job on the original npm run.
Retrying verification also runs its dependent jobs.
This leaves the upload untouched. For a timeout, first confirm that the npm tag
has caught up. For a digest mismatch, investigate the package before retrying.
Check internal Slack before retrying a failed platform delivery. To retry just the dashboard,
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
