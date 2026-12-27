// Fails a PR that changes the approved-behaviour suite or what enforces it,
// unless the owner has accepted that with the `approved-behaviour-change` label.
//
//   node scripts/check-approved-behaviour.mjs [<base> [<head>]]
//
// Base and head default to origin/main and HEAD. APPROVED_CHANGE_ACCEPTED=true
// marks the label as present. The findings are also written to
// $GITHUB_STEP_SUMMARY when set.

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { approvedBehaviourChanges, isApprovedBehaviourFile } from './lib/approved-behaviour.mjs';

const [baseSha = 'origin/main', headSha = 'HEAD'] = process.argv.slice(2);

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const contentAt = (sha, file) => (
  git('ls-tree', '--name-only', '-z', sha, '--', file) === '' ? null : git('show', `${sha}:${file}`)
);

// Compare from where the branch left its base, as check-athom-review.mjs does.
const forkPoint = git('merge-base', baseSha, headSha).trim();
const changes = approvedBehaviourChanges(
  // --no-renames lists a moved spec as removed and added.
  git('diff', '--no-renames', '--name-only', '-z', forkPoint, headSha)
    .split('\0')
    .filter(isApprovedBehaviourFile)
    .map((file) => ({ file, base: contentAt(forkPoint, file), head: contentAt(headSha, file) })),
);
const accepted = process.env.APPROVED_CHANGE_ACCEPTED === 'true';

const report = changes.length === 0
  ? 'No change to the approved-behaviour suite.'
  : [
    accepted
      ? 'Change to approved behaviour accepted with the `approved-behaviour-change` label. This PR:'
      : 'This PR changes approved behaviour. A failing approved spec means the code is wrong: fix the code and restore the spec. Only the owner accepts a change here, by adding the `approved-behaviour-change` label. This PR:',
    ...changes.map((change) => `- ${change}`),
  ].join('\n');

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
if (changes.length > 0 && !accepted) process.exit(1);
