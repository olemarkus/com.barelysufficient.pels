// No new page-specific CSS in the settings UI.
//
// WHY THIS EXISTS: pages kept adding their own classes on top of the design
// system, each a small restyling of something a shared component already does.
// Stylelint cannot see it: such a class can use tokens throughout and still make
// one page look different from the rest.
//
// THE RULE: a class or id used as a selector must be one of
//   1. listed in `scripts/page-css-allowlist.txt` (what existed when the check
//      landed), or
//   2. a `pels-*` class that a shared component in
//      `packages/settings-ui/src/ui/views/components/` renders.
// Use Material Web, a shared component or a shared class. When none fits, extend
// the shared component rather than styling the page.
//
// The allowlist may only shrink: a line whose selector is gone fails too, and is
// deleted in the change that removed the selector. The check sees names, not
// declarations, so more rules on an already listed name are left to review.
//
// Runs in `ci:checks` (the pre-push hook and the CI checks job).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = path.join(rootDir, 'packages/settings-ui');
const cssDir = path.join(uiDir, 'public');
const componentsDir = path.join(uiDir, 'src/ui/views/components');
const allowlistFile = path.join(rootDir, 'scripts/page-css-allowlist.txt');

async function readMatching(dir, pattern) {
  const names = (await fs.readdir(dir)).filter((name) => pattern.test(name));
  return Promise.all(names.map((name) => fs.readFile(path.join(dir, name), 'utf8')));
}

/** Every `.class` and `#id` in a rule's selector; declarations and at-rules are skipped. */
function selectorNames(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"[^"]*"|'[^']*'/g, '""');
  const names = new Set();
  for (const [, prelude] of source.matchAll(/([^{};]*)\{/g)) {
    if (prelude.trim().startsWith('@')) continue;
    for (const [name] of prelude.matchAll(/[.#][a-zA-Z_-][\w-]*/g)) names.add(name);
  }
  return names;
}

const used = new Set((await readMatching(cssDir, /\.css$/)).flatMap((css) => [...selectorNames(css)]));
const componentClasses = new Set((await readMatching(componentsDir, /\.tsx$/))
  .flatMap((source) => source.match(/\bpels-[\w-]+/g) ?? []));
const allowed = new Set((await fs.readFile(allowlistFile, 'utf8'))
  .split('\n').map((line) => line.trim()).filter((line) => /^[.#]\S+$/.test(line)));

const added = [...used].filter((name) => !allowed.has(name)
  && !(name.startsWith('.') && componentClasses.has(name.slice(1)))).sort();
const stale = [...allowed].filter((name) => !used.has(name)).sort();

if (added.length > 0) {
  process.stderr.write(
    'New page-specific CSS (check-page-css):\n'
    + `${added.map((name) => `  ${name}`).join('\n')}\n`
    + 'Use Material Web, a shared component or a shared class. When none fits, extend a\n'
    + 'component in packages/settings-ui/src/ui/views/components/ and style its pels-* class.\n'
    + 'Do not add the name to scripts/page-css-allowlist.txt.\n',
  );
}
if (stale.length > 0) {
  process.stderr.write(
    'Selectors no longer in the CSS; delete them from scripts/page-css-allowlist.txt:\n'
    + `${stale.map((name) => `  ${name}`).join('\n')}\n`,
  );
}
if (added.length > 0 || stale.length > 0) process.exit(1);

process.stdout.write(`css:no-page-styles OK — ${allowed.size} existing selectors left to retire\n`);
