#!/usr/bin/env node
// Cuts a PELS release without shell quoting: every git, gh and homey call
// gets its arguments as an array, and the changelog comes from a file.
//
//   npm run release -- start <patch|minor|major> <changelog-file> [--branch release/X.Y] [--dry-run]
//   npm run release -- finish
//   npm run release -- publish
//
// Release branches and Athom certification (see notes/release-tracks.md):
//
//   npm run release -- branch [vX.Y.Z]
//   npm run release -- backport <pr-number> [--branch release/X.Y]
//   npm run release -- unreleased
//   npm run release -- builds | retract <build-id> | submit <build-id> [--auto-release]
//
// `start` branches `bump-X.Y.Z` off origin/main (or the release branch named
// with --branch), bumps the version and changelog, validates, commits, tags
// locally, pushes the branch and opens the PR with rebase auto-merge (protected
// branches reject direct pushes). `--dry-run` stops before pushing and removes
// the branch and tag again.
// `finish` waits for that PR to merge, checks the base branch's app.json carries
// the version, and only then pushes the tag, so a tag never outlives a bump
// that did not land. It fast-forwards local main when that is checked out. For
// a release-branch release it then opens a PR that appends the version's
// changelog entry to main's, so main's changelog lists every release in the
// order they went out.
// `publish` builds the settings UI and widgets, then runs `homey app publish`
// headless (no version prompt, so no second bump) from a clean checkout of
// the release's base branch whose version has its tag. The upload lands as a
// draft build in the Homey developer dashboard, where it is promoted to Test
// and Live. Athom processes the upload after the CLI reports success and can
// still fail it (build 251: `processing_failed`, "Bad Gateway"), so `publish`
// then waits for the build to leave processing and fails unless it reached
// draft.
//
// While a build that changes app.json or the store page waits for Athom
// review, main moves on to the next minor and fixes ship from `release/X.Y`.
// `branch` opens that branch at main's last release tag (or the tag given). `backport` cherry-picks
// a merged main PR onto it (with -x, so `unreleased` can leave it out of main's
// next changelog) and opens a PR into it. `builds`, `retract` and `submit` read
// builds and retract or request Athom certification through the same apps API
// the CLI logs into.
//
// `homey app version --commit` is not used: it builds its git commit through a
// shell without escaping, so a straight double quote in the changelog breaks it.
//
// The commit and pushes skip git hooks. The bump touches only the version
// files, `start` validates the app itself, and the bump PR's CI checks the
// rest; the hooks would only re-run checks origin/main has already passed.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const LEVELS = ["patch", "minor", "major"];
const BUMP_FILES = ["app.json", ".homeycompose/app.json", ".homeychangelog.json"];
const MERGE_POLL_MS = 30_000;
const MERGE_TIMEOUT_MS = 90 * 60_000;
const APP_ID = "com.barelysufficient.pels";
const BUILD_POLL_MS = 10_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;

const fail = (message) => {
  console.error(`release: ${message}`);
  process.exit(1);
};

const run = (cmd, args, options = {}) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: "inherit", ...options });
};

const read = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const succeeds = (cmd, args) => {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// The bundled Fri Nettleie file map ships with the build: a grid company it
// maps wrongly, or a file the Homey cannot read, would reach every user. Shows
// the check's output and answers whether it passed.
const gridTariffsCheckPasses = () => {
  console.log("$ npm run check:grid-tariffs");
  try {
    execFileSync("npm", ["run", "--silent", "check:grid-tariffs"], { stdio: "inherit" });
    return true;
  } catch {
    return false;
  }
};
const GRID_TARIFFS_FIX = "fix what npm run check:grid-tariffs lists (usually npm run build:fri-nettleie-files) and land that first";

const versionAt = (ref) => JSON.parse(read("git", ["show", `${ref}:app.json`])).version;

const increment = (version, level) => {
  const [major, minor, patch] = version.split(".").map(Number);
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
};

const compareVersions = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
};

const releaseTags = () => read("git", ["tag", "--list", "v*"])
  .split("\n")
  .map((tag) => tag.slice(1))
  .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
  .sort(compareVersions);

const remoteHasTag = (tag) => read("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]) !== "";

const requireCleanTree = () => {
  if (read("git", ["status", "--porcelain"]) !== "") fail("the working tree has changes; commit or stash them first");
};

const RELEASE_BRANCH = /^release\/(\d+\.\d+)$/;

// Only release branches are pruned: pruning with --tags would delete the local
// tag `start` made before `finish` pushes it.
const fetchOrigin = () => {
  run("git", ["fetch", "origin", "main", "--tags"]);
  run("git", ["fetch", "--prune", "origin", "+refs/heads/release/*:refs/remotes/origin/release/*"]);
};

// Release branches on origin, as `release/X.Y`.
const releaseBranches = () => read("git", ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/release/"])
  .split("\n")
  .filter(Boolean)
  .map((ref) => ref.replace(/^origin\//, ""))
  .filter((branch) => RELEASE_BRANCH.test(branch));

// A minor that has a release branch releases only from it.
const baseBranchFor = (version) => {
  const branch = `release/${minorOf(version)}`;
  return releaseBranches().includes(branch) ? branch : "main";
};

// Minors with a release branch. Their newer tags come from that branch: a
// rebase merge rewrites the bump commit, so a tag is never on its branch's
// history and cannot be told apart by ancestry.
const branchMinors = () => new Set(releaseBranches().map((branch) => branch.slice("release/".length)));

const revParse = (ref) => read("git", ["rev-parse", ref]);

const minorOf = (version) => version.split(".").slice(0, 2).join(".");

const readChangelog = (changelogFile) => {
  if (!changelogFile) fail("pass the changelog as a file: <level> <changelog-file>");
  const changelog = readFileSync(changelogFile, "utf8").trim();
  if (changelog.length < 20) fail(`${changelogFile} holds no changelog text`);
  return changelog;
};

const requireFreshTag = (tag, branch) => {
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]) || remoteHasTag(tag)) {
    fail(`tag ${tag} already exists`);
  }
  if (branch !== undefined && succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) fail(`branch ${branch} already exists`);
};

// Bumps the checked-out tree to `version`, validates, commits and tags it.
const bumpAndTag = (version, changelog) => {
  const tag = `v${version}`;
  run("homey", ["app", "version", version, "--changelog", changelog]);
  run("homey", ["app", "validate"]);
  const changed = [
    ...read("git", ["diff", "--name-only"]).split("\n"),
    ...read("git", ["ls-files", "--others", "--exclude-standard"]).split("\n"),
  ].filter(Boolean);
  const unexpected = changed.filter((file) => !BUMP_FILES.includes(file));
  if (unexpected.length > 0) fail(`the bump changed more than the version files: ${unexpected.join(", ")}`);
  run("git", ["add", ...BUMP_FILES]);
  withTempFile(`Bump version to ${tag}\n\nChangelog: ${changelog}\n`, (file) => run("git", ["commit", "--no-verify", "-F", file]));
  withTempFile(`${changelog}\n`, (file) => run("git", ["tag", "-a", tag, "-F", file]));
};

const withTempFile = (text, use) => {
  const dir = mkdtempSync(join(tmpdir(), "pels-release-"));
  const file = join(dir, "message.txt");
  writeFileSync(file, text);
  try {
    return use(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const start = (level, changelogFile, { base, dryRun }) => {
  if (!LEVELS.includes(level)) fail(`level must be one of ${LEVELS.join(", ")}`);
  const changelog = readChangelog(changelogFile);
  const onBranch = base !== "main";
  if (onBranch && !RELEASE_BRANCH.test(base)) fail(`--branch takes a release branch such as release/3.57, not ${base}`);
  if (onBranch && level !== "patch") fail(`${base} releases patches only`);

  requireCleanTree();
  fetchOrigin();
  if (onBranch && !releaseBranches().includes(base)) fail(`origin has no ${base}; open it with: npm run release -- branch`);
  const baseRef = `origin/${base}`;
  const current = versionAt(baseRef);
  if (!onBranch && level === "patch" && baseBranchFor(current) !== "main") {
    fail(`${minorOf(current)} releases from ${baseBranchFor(current)}: pass --branch ${baseBranchFor(current)}, or cut minor from main`);
  }
  // A pushed tag ahead of the base means an earlier bump never landed; cutting
  // from here would reuse its version over a published release. A release
  // branch's tags are not main's.
  const minors = branchMinors();
  const latestTag = releaseTags()
    .filter((version) => (onBranch ? minorOf(version) === minorOf(current) : !minors.has(minorOf(version))))
    .at(-1);
  if (latestTag && compareVersions(latestTag, current) > 0) {
    fail(`tag v${latestTag} is ahead of ${baseRef}'s app.json (${current}); land that bump first`);
  }
  const next = increment(current, level);
  const tag = `v${next}`;
  const branch = `bump-${next}`;
  requireFreshTag(tag, branch);

  const startBranch = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const startRef = startBranch === "HEAD" ? revParse("HEAD") : startBranch;
  const goBack = () => run("git", ["switch", ...(startBranch === "HEAD" ? ["--detach"] : []), startRef]);
  const leaveBranch = () => {
    goBack();
    run("git", ["branch", "-D", branch]);
  };
  run("git", ["switch", "-c", branch, baseRef]);
  // Checked here, before the bump, and again by `publish` on the tree it ships.
  if (!gridTariffsCheckPasses()) {
    leaveBranch();
    fail(`check:grid-tariffs fails on ${baseRef}: ${GRID_TARIFFS_FIX}`);
  }
  bumpAndTag(next, changelog);

  if (dryRun) {
    console.log(`\nDry run: ${branch} and ${tag} were built locally; removing them.`);
    run("git", ["tag", "-d", tag]);
    leaveBranch();
    return;
  }

  run("git", ["push", "--no-verify", "-u", "origin", branch]);
  run("gh", ["pr", "create", "--base", base, "--head", branch, "--title", `Bump version to ${tag}`, "--body", `Release ${tag}.\n\n${changelog}`]);
  run("gh", ["pr", "merge", branch, "--rebase", "--auto", "--delete-branch"]);
  goBack();
  console.log(`\nThe ${tag} bump PR merges once CI passes. Then run: npm run release -- finish`);
};

const pendingTag = () => {
  const local = releaseTags();
  const unpushed = local.filter((version) => !remoteHasTag(`v${version}`));
  if (unpushed.length !== 1) {
    fail(unpushed.length === 0
      ? "no local release tag is waiting to be pushed; run start first"
      : `several unpushed release tags: ${unpushed.map((v) => `v${v}`).join(", ")}`);
  }
  return unpushed[0];
};

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const waitForMerge = async (branch) => {
  const deadline = Date.now() + MERGE_TIMEOUT_MS;
  for (;;) {
    const state = read("gh", ["pr", "view", branch, "--json", "state", "--jq", ".state"]);
    if (state === "MERGED") return;
    if (state === "CLOSED") fail(`the ${branch} PR was closed without merging`);
    if (Date.now() > deadline) fail(`the ${branch} PR has not merged after ${MERGE_TIMEOUT_MS / 60_000} minutes`);
    console.log(`${new Date().toLocaleTimeString()} ${branch} is ${state}; checking again in ${MERGE_POLL_MS / 1000} s`);
    await sleep(MERGE_POLL_MS);
  }
};

// Appends a release-branch version's changelog entry to main's through a PR,
// so main's changelog lists every release in the order it went out.
const landChangelogOnMain = (version) => {
  const tag = `v${version}`;
  const entry = JSON.parse(read("git", ["show", `${tag}:.homeychangelog.json`]))[version];
  const changelog = JSON.parse(read("git", ["show", "origin/main:.homeychangelog.json"]));
  if (changelog[version]) {
    console.log(`main's changelog already has ${version}.`);
    return;
  }
  changelog[version] = entry;
  const branch = `changelog-${version}`;
  const dir = mkdtempSync(join(tmpdir(), "pels-changelog-"));
  run("git", ["worktree", "add", "-b", branch, dir, "origin/main"]);
  try {
    writeFileSync(join(dir, ".homeychangelog.json"), `${JSON.stringify(changelog, null, 2)}\n`);
    const inWorktree = { cwd: dir };
    run("git", ["add", ".homeychangelog.json"], inWorktree);
    withTempFile(`Add the ${tag} changelog entry\n\n${tag} shipped from ${baseBranchFor(version)}.\n`,
      (file) => run("git", ["commit", "--no-verify", "-F", file], inWorktree));
    run("git", ["push", "--no-verify", "-u", "origin", branch], inWorktree);
  } finally {
    run("git", ["worktree", "remove", "--force", dir]);
  }
  run("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", `Add the ${tag} changelog entry`,
    "--body", `${tag} shipped from ${baseBranchFor(version)}. This appends its changelog entry to main's, in release order.`]);
  run("gh", ["pr", "merge", branch, "--rebase", "--auto", "--delete-branch"]);
  run("git", ["branch", "-D", branch]);
};

const finish = async () => {
  const version = pendingTag();
  const tag = `v${version}`;
  const branch = `bump-${version}`;
  await waitForMerge(branch);
  fetchOrigin();
  const base = baseBranchFor(version);
  const landed = versionAt(`origin/${base}`);
  if (landed !== version) fail(`origin/${base}'s app.json reads ${landed}, not ${version}; the tag stays local`);
  run("git", ["push", "--no-verify", "origin", tag]);
  const current = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current === "main" && read("git", ["status", "--porcelain"]) === "") run("git", ["merge", "--ff-only", "origin/main"]);
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) run("git", ["branch", "-D", branch]);
  if (base !== "main") landChangelogOnMain(version);
  const checkout = base === "main" ? "origin/main" : `git switch --detach origin/${base}`;
  console.log(`\n${tag} is on origin/${base} and its tag is pushed. To publish from ${checkout}: npm run release -- publish`);
};

const publish = async () => {
  requireCleanTree();
  fetchOrigin();
  const version = versionAt("HEAD");
  const base = baseBranchFor(version);
  if (!succeeds("git", ["diff", "--quiet", "HEAD", `origin/${base}`])) {
    fail(`check out origin/${base} (or fast-forward ${base}) before publishing ${version}`);
  }
  if (!remoteHasTag(`v${version}`)) fail(`v${version} has no pushed tag; run finish first`);
  // main may have moved since `start` checked it; this is the tree that ships.
  if (!gridTariffsCheckPasses()) fail(`check:grid-tariffs fails on the tree to publish: ${GRID_TARIFFS_FIX}`);
  // `homey app publish` copies the app into .homeybuild before it runs
  // `npm run build`, so settings/ and the widget bundles must already be built
  // from this checkout; otherwise an older page ships (as `install-app` does).
  run("npm", ["run", "build:settings"]);
  run("npm", ["run", "build:widgets"]);
  // Headless skips the version prompt (its default would bump again) and
  // fails rather than asking if the changelog entry is missing.
  const uploadedAfterMs = Date.now();
  run("homey", ["app", "publish"], { env: { ...process.env, HOMEY_HEADLESS: "1" } });
  await awaitBuildProcessed(version, uploadedAfterMs);
};

// The Homey CLI package, for its own login: Volta shims the binary, and the
// package lives in Volta's image or beside the binary.
const homeyCliDir = () => {
  const bin = realpathSync(read("which", ["homey"]));
  const candidates = [
    join(homedir(), ".volta/tools/image/packages/homey/lib/node_modules/homey"),
    resolve(dirname(bin), "..", "lib", "node_modules", "homey"),
    resolve(dirname(bin), ".."),
  ];
  const found = candidates.find((dir) => existsSync(join(dir, "lib", "AthomApi.js")));
  if (!found) fail(`the upload went through, but the Homey CLI package was not found from ${bin} to check its build`);
  return found;
};

// Athom's apps API with the Homey CLI's login. Each call takes a fresh token.
const athomApps = () => {
  const cli = homeyCliDir();
  const require = createRequire(join(cli, "package.json"));
  const AthomApi = require(join(cli, "lib", "AthomApi.js"));
  const { AthomAppsAPI } = require("homey-api");
  const athom = typeof AthomApi === "function" ? new AthomApi() : AthomApi;
  const apps = new AthomAppsAPI();
  return {
    apps,
    token: () => athom.createDelegationToken({ audience: "apps" }),
  };
};

// Waits for Athom to finish processing the build this publish uploaded (the
// newest build of `version` created after the upload began) and fails unless
// it reached draft.
const awaitBuildProcessed = async (version, uploadedAfterMs) => {
  const { apps, token } = athomApps();
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  for (;;) {
    const $token = await token();
    const build = (await apps.getBuilds({ $token, appId: APP_ID }))
      .filter((entry) => entry.version === version && Date.parse(entry.createdAt) >= uploadedAfterMs - 60_000)
      .sort((a, b) => b.id - a.id)[0];
    if (build && build.state !== "processing") {
      if (build.state === "draft") {
        console.log(`Build ${build.id} (${version}) processed and waits as a draft. Promote it at `
          + `https://tools.developer.homey.app/apps/app/${APP_ID}/build/${build.id}`);
        return;
      }
      fail(`build ${build.id} (${version}) ended ${build.state}${build.stateMeta ? ` (${build.stateMeta})` : ""}; `
        + "run publish again to upload a new build");
    }
    if (Date.now() > deadline) {
      fail(`build ${build ? build.id : "for " + version} is still ${build ? build.state : "not listed"} after `
        + `${BUILD_TIMEOUT_MS / 60_000} min; check the developer dashboard`);
    }
    console.log(`${build ? `build ${build.id} is ${build.state}` : `no ${version} build listed yet`}; `
      + `checking again in ${BUILD_POLL_MS / 1000} s`);
    await sleep(BUILD_POLL_MS);
  }
};

const listBuilds = async () => {
  const { apps, token } = athomApps();
  const builds = (await apps.getBuilds({ $token: await token(), appId: APP_ID }))
    .sort((a, b) => b.id - a.id)
    .slice(0, 6);
  for (const build of builds) console.log(`${build.id} ${build.version} ${build.state}`);
};

const buildIdArg = (arg) => {
  if (!/^\d+$/.test(arg ?? "")) fail("pass the build id (npm run release -- builds lists them)");
  return arg;
};

const retract = async (buildId) => {
  const { apps, token } = athomApps();
  await apps.retractSubmission({ $token: await token(), appId: APP_ID, buildId });
  console.log(`Retracted the certification request of build ${buildId}.`);
};

const submit = async (buildId, autoRelease) => {
  const { apps, token } = athomApps();
  await apps.createSubmission({ $token: await token(), appId: APP_ID, buildId, autoRelease });
  console.log(`Requested certification of build ${buildId}${autoRelease ? "; it goes Live once approved" : ""}.`);
};

// Opens release/X.Y at a release tag, by default main's last release, for
// fixes while main moves on.
const openBranch = (tagArg) => {
  fetchOrigin();
  if (tagArg && !/^v\d+\.\d+\.\d+$/.test(tagArg)) fail(`pass a release tag such as v3.57.9, not ${tagArg}`);
  const version = tagArg ? tagArg.slice(1) : versionAt("origin/main");
  const branch = `release/${minorOf(version)}`;
  if (releaseBranches().includes(branch)) fail(`origin already has ${branch}`);
  const tag = `v${version}`;
  if (!remoteHasTag(tag)) fail(`${tag} is not pushed; finish that release first`);
  run("git", ["push", "--no-verify", "origin", `${tag}^{commit}:refs/heads/${branch}`]);
  console.log(`\n${branch} starts at ${tag}. Backport fixes with: npm run release -- backport <pr>`);
};

const onlyReleaseBranch = (named) => {
  if (named) return named;
  const branches = releaseBranches();
  if (branches.length !== 1) fail(branches.length === 0 ? "origin has no release branch" : `pass --branch: ${branches.join(", ")}`);
  return branches[0];
};

// Cherry-picks a PR that rebase-merged into main onto a release branch and
// opens a PR into that branch.
const backport = (pr, named) => {
  if (!/^\d+$/.test(pr ?? "")) fail("pass the PR number: backport <pr-number>");
  fetchOrigin();
  const target = onlyReleaseBranch(named);
  if (!releaseBranches().includes(target)) fail(`origin has no ${target}`);
  const info = JSON.parse(read("gh", ["pr", "view", pr, "--json", "state,baseRefName,mergeCommit,commits,title"]));
  if (info.state !== "MERGED" || info.baseRefName !== "main") fail(`#${pr} has not merged into main`);
  // A rebase merge puts the PR's commits on main in order, ending at mergeCommit.
  const count = info.commits.length;
  const head = info.mergeCommit.oid;
  const subjects = read("git", ["log", "--reverse", "--format=%s", `${head}~${count}..${head}`]).split("\n");
  const expected = info.commits.map((commit) => commit.messageHeadline);
  if (subjects.join("\n") !== expected.join("\n")) fail(`cannot find #${pr}'s ${count} commits on main ending at ${head.slice(0, 9)}`);
  const branch = `backport-${pr}-to-${target.slice("release/".length)}`;
  const dir = mkdtempSync(join(tmpdir(), "pels-backport-"));
  run("git", ["worktree", "add", "-b", branch, dir, `origin/${target}`]);
  const inWorktree = { cwd: dir };
  try {
    try {
      run("git", ["-c", "core.hooksPath=/dev/null", "cherry-pick", "-x", `${head}~${count}..${head}`], inWorktree);
    } catch {
      run("git", ["cherry-pick", "--abort"], inWorktree);
      fail(`#${pr} does not apply cleanly to ${target}; cherry-pick it by hand with -x`);
    }
    run("git", ["push", "--no-verify", "-u", "origin", branch], inWorktree);
  } finally {
    run("git", ["worktree", "remove", "--force", dir]);
  }
  run("gh", ["pr", "create", "--base", target, "--head", branch, "--title", `Backport #${pr} to ${target}: ${info.title}`,
    "--body", `Cherry-picks #${pr} onto ${target}.`]);
  run("gh", ["pr", "merge", branch, "--rebase", "--auto", "--delete-branch"]);
  run("git", ["branch", "-D", branch]);
};

const RELEASE_COMMIT = /^(Bump version to|Add the) v\d+\.\d+\.\d+( changelog entry)?$/;

// Lists main's commits since its last release that no release branch has
// already shipped, for drafting the next changelog from main.
const listUnreleased = () => {
  fetchOrigin();
  // main's last release was cut from where its tag branches off main.
  const tag = `v${versionAt("origin/main")}`;
  const since = read("git", ["merge-base", tag, "origin/main"]);
  const backported = new Set(releaseBranches().flatMap((branch) => read("git", ["log", "--format=%b", `${since}..origin/${branch}`])
    .split("\n")
    .map((line) => /^\(cherry picked from commit ([0-9a-f]{40})\)$/.exec(line.trim())?.[1])
    .filter(Boolean)));
  console.log(`Commits on main since ${tag}, leaving out ${backported.size} already shipped from a release branch:`);
  for (const line of read("git", ["log", "--reverse", "--format=%H %s", `${since}..origin/main`]).split("\n").filter(Boolean)) {
    if (backported.has(line.slice(0, 40)) || RELEASE_COMMIT.test(line.slice(41))) continue;
    console.log(`${line.slice(0, 9)} ${line.slice(41)}`);
  }
};

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
};
const positional = rest.filter((arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--branch");
if (command === "start") {
  start(positional[0], positional[1], { base: flag("--branch") ?? "main", dryRun: rest.includes("--dry-run") });
} else if (command === "finish") {
  await finish();
} else if (command === "publish") {
  await publish();
} else if (command === "branch") {
  openBranch(positional[0]);
} else if (command === "backport") {
  backport(positional[0], flag("--branch"));
} else if (command === "unreleased") {
  listUnreleased();
} else if (command === "builds") {
  await listBuilds();
} else if (command === "retract") {
  await retract(buildIdArg(positional[0]));
} else if (command === "submit") {
  await submit(buildIdArg(positional[0]), rest.includes("--auto-release"));
} else {
  fail("usage: npm run release -- start <patch|minor|major> <changelog-file> [--branch release/X.Y] [--dry-run]"
    + " | finish | publish | branch [vX.Y.Z] | backport <pr-number> [--branch release/X.Y] | unreleased"
    + " | builds | retract <build-id> | submit <build-id> [--auto-release]");
}
