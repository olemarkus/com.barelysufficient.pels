# Release tracks

A build whose `app.json` (apart from its version) or store page differs from the Live build waits days for Athom's manual review. PELS keeps two branches so fixes keep shipping while such a build waits.

- **`main`** holds everything that releases at once. Patch releases come from here.
- **`next`** is `main` plus the changes that need Athom review: new Flow cards, routes, manifest settings and store-page edits. It exists only while such a release is being prepared or reviewed. When there is no `next`, review changes wait for the owner's go before merging to `main`.

## Rules

- A fix lands once, on `main`. `next` gets it by being rebased onto `main` (`npm run release -- sync-next`), never by a second PR.
- A PR that `npm run athom:review` flags targets `next`. The `athom-review` check accepts a PR whose base is `next` without the label.
- `next` never changes the version. A next release tags a bump commit off `next` and does not merge it back, so rebases never conflict on version files.
- While `next` exists, `main` releases patches only. Next releases use the minor above `main`'s.
- `next` is linear: it is rebased, not merged, so it can later land on `main` by rebase-merge.

## Commands

All run from the primary checkout, as for a normal release.

| Command | What it does |
| --- | --- |
| `sync-next` | Rebases `origin/next` onto `origin/main` in a temporary worktree and force-pushes it. Stops on a conflict. |
| `start-next <level> <changelog-file> [--dry-run]` | Requires `next` to contain `main` and its Test run to have passed, bumps past the highest release tag, tags the bump commit, pushes the tag and leaves it checked out. |
| `publish` | Uploads `origin/main`, or the checked-out next tag while it still sits on `origin/next`. |
| `builds` | Lists the newest builds: `id version state`. |
| `retract <build-id>` | Retracts a build's certification request. |
| `submit <build-id> [--auto-release]` | Requests certification. With `--auto-release` the build goes Live once approved. |
| `land-next` | After approval and once `next` has merged into `main`: checks that `main` matches the tree the newest tag was cut from, then lands the tag's bump commit through a bump PR. |

## Releasing a review build

1. `sync-next`, then wait for `next`'s Test run.
2. `start-next minor <changelog-file>`, then `publish`.
3. `builds`, then `submit <build-id>`.

## Releasing a fix while a next build waits

The Live build cannot change while another build waits for certification, and a waiting build cannot pick up a fix. Each fix release during review therefore restarts the review wait.

1. `retract <waiting build id>`.
2. Release the fix from `main` as usual (`start patch`, `finish`, `publish`) and promote it to Live.
3. `sync-next`, then wait for `next`'s Test run.
4. `start-next patch <changelog-file>`, then `publish`. This gives 3.Y.1 after 3.Y.0. The old next build lacks the fix and must not go Live.
5. `submit <new build id>`.

## Landing an approved next build

1. Rebase-merge `next` into `main` (a PR from `next`). Merge nothing else to `main` before step 2, or `land-next` refuses and a new next release is needed.
2. `land-next`. `main` now carries the approved version and tree.
3. Promote the build to Live if it was not submitted with `--auto-release`.
4. Delete `next`, or reset it to `main` for the next cycle.
