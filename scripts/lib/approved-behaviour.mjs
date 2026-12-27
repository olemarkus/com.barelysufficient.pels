// The approved-behaviour suite and what enforces it. A PR that changes any of
// these needs the owner's `approved-behaviour-change` label.

const PROTECTED_FILES = Object.freeze([
  /^test\/approved\//,
  /^vitest\.config\.approved\.mts$/,
  /^scripts\/check-approved-behaviour\.mjs$/,
  /^scripts\/lib\/approved-behaviour\.(mjs|d\.mts)$/,
  /^\.github\/workflows\/approved-behaviour(-guard)?\.yml$/,
]);

export const isApprovedBehaviourFile = (file) => PROTECTED_FILES.some((pattern) => pattern.test(file));

// Dependabot moves the pinned action versions in every workflow. That alone is
// no change to the suite or its guard.
const withoutActionPins = (workflow) => workflow.replace(/^(\s*(?:- )?uses: [^@\s]+)@.*$/gm, '$1');

/**
 * The protected files among a PR's changes. `base` and `head` are the file's
 * contents on each side, null where it does not exist.
 */
export const approvedBehaviourChanges = (changes) => changes
  .filter(({ file }) => isApprovedBehaviourFile(file))
  .filter(({ file, base, head }) => !(
    file.endsWith('.yml') && base !== null && head !== null
      && withoutActionPins(base) === withoutActionPins(head)
  ))
  .map(({ file, base, head }) => {
    if (base === null) return `added ${file}`;
    return head === null ? `removed ${file}` : `changed ${file}`;
  })
  .sort();
