# Release tracks

A build whose `app.json` (apart from its version and `compatibility`, the minimum Homey version) or store page differs from the Live build waits days for Athom's manual review. Fixes keep shipping during that wait from a release branch.

- **`main`** holds everything. Every PR targets it, including the changes that need Athom review.
- **`release/X.Y`** exists only while a build from `main` waits for review. It starts at the Live release and gets the fixes picked from `main`. Its patch releases go Live at once.

## Rules

- A fix merges to `main` first. To ship it before the review build, backport it to the release branch (`npm run release -- backport <pr>`). Backports cherry-pick with `-x`.
- While `release/X.Y` exists, minor X.Y releases only from it, and `main` cuts the next minor.
- `main`'s `.homeychangelog.json` lists every release in the order it went out. `finish` for a release-branch release opens a PR that appends that version's entry to `main`'s, so a 3.57.10 entry can follow 3.58.0's.
- Draft `main`'s next changelog from `npm run release -- unreleased`. It leaves out the commits a release branch already shipped.

## Commands

All run from the primary checkout, as for a normal release.

| Command | What it does |
| --- | --- |
| `branch [vX.Y.Z]` | Opens `release/X.Y` at main's last release tag, or at the tag given. |
| `backport <pr> [--branch release/X.Y]` | Cherry-picks a PR merged into `main` onto the release branch and opens a PR into it with auto-merge. Stops on a conflict. |
| `start patch <changelog-file> --branch release/X.Y` | Cuts a patch from the release branch. Without `--branch`, `start` cuts from `main`. |
| `finish` | Pushes the tag once the bump merged. For a release-branch release it also opens the changelog PR into `main`. |
| `publish` | Uploads the base branch of the checked-out version: `main`, or `release/X.Y` while that branch exists. |
| `unreleased` | Lists `main`'s commits since its last release, leaving out backports. |
| `builds` | Lists the newest builds: `id version state`. |
| `retract <build-id>` | Retracts a build's certification request. |
| `submit <build-id> [--auto-release]` | Requests certification. With `--auto-release` the build goes Live once approved. |

## Sending a build to review

1. `branch`, so fixes have somewhere to go.
2. `start minor <changelog-file>` from `main`, `finish`, `publish`.
3. `builds`, then `submit <build-id>`.

## Releasing fixes while a build waits

The Live build cannot change while another build waits for certification, and a waiting build cannot pick up a fix. Each fix release during review therefore restarts the review wait. The waiting build keeps its place until both new builds are uploaded, so a cut that fails on the way costs no review time.

1. `backport <pr>` for each fix, and let the backport PRs merge.
2. `start patch <changelog-file> --branch release/X.Y`, `finish`, then `git switch --detach origin/release/X.Y` and `publish`.
3. From `main`: `start patch <changelog-file>`, `finish`, `publish`. The fixes are already on `main`, so this build replaces the old review build with one that has them.
4. With both builds uploaded and in draft, `retract <waiting build id>`.
5. Promote the release-branch build to Live.
6. `submit <new main build id>`.

## After approval

Promote the review build to Live if it was not submitted with `--auto-release`, then delete `release/X.Y`.
