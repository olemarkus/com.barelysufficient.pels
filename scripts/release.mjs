#!/usr/bin/env node
// Cuts a PELS release without shell quoting: every git, gh and homey call
// gets its arguments as an array, and the changelog comes from a file.
//
//   npm run release -- start <patch|minor|major> <changelog-file> [--dry-run]
//   npm run release -- finish
//   npm run release -- publish
//
// The `next` track (see notes/release-tracks.md) adds:
//
//   npm run release -- sync-next
//   npm run release -- start-next <patch|minor|major> <changelog-file> [--dry-run]
//   npm run release -- land-next
//   npm run release -- builds | retract <build-id> | submit <build-id> [--auto-release]
//
// `start` branches `bump-X.Y.Z` off origin/main, bumps the version and
// changelog, validates, commits, tags locally, pushes the branch and opens the
// PR with rebase auto-merge (main rejects direct pushes). `--dry-run` stops
// before pushing and removes the branch and tag again.
// `finish` waits for that PR to merge, checks origin/main's app.json carries
// the version, and only then pushes the tag, so a tag never outlives a bump
// that did not land. It fast-forwards local main when that is checked out.
// `publish` builds the settings UI and widgets, then runs `homey app publish`
// headless (no version prompt, so no second bump) from a clean checkout of
// origin/main whose version has its tag. The upload lands as a draft build in
// the Homey developer dashboard, where it is promoted to Test and Live. Athom
// processes the upload after the CLI reports success and can still fail it
// (build 251: `processing_failed`, "Bad Gateway"), so `publish` then waits for
// the build to leave processing and fails unless it reached draft.
//
// `sync-next` rebases origin/next onto origin/main in a temporary worktree and
// force-pushes it, so next always holds main's fixes; on a conflict it stops.
// `start-next` cuts a release from origin/next: it requires next to contain
// main and its Test run to have passed, bumps past the highest release tag,
// tags that bump commit and pushes only the tag. The bump never merges into
// next, so next keeps main's version and rebases without version conflicts.
// `publish` then uploads from that tag. `land-next` runs once Athom approves a
// next build and next has merged into main: it puts the tag's bump commit on
// main through a bump PR, after checking main holds exactly the tree the tag
// was cut from, so main carries the version that went Live.
// `builds`, `retract` and `submit` read builds and retract or request Athom
// certification through the same apps API the CLI logs into.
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

const remoteBranchExists = (branch) => read("git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]) !== "";

// next is fetched only while it exists, so the main track works without it.
const fetchOrigin = () => {
  const nextOpen = remoteBranchExists("next");
  run("git", ["fetch", "--force", "origin", "main", ...(nextOpen ? ["+refs/heads/next:refs/remotes/origin/next"] : []), "--tags"]);
  return nextOpen;
};

const revParse = (ref) => read("git", ["rev-parse", ref]);

const minorOf = (version) => version.split(".").slice(0, 2).join(".");

const compareMinors = (a, b) => compareVersions(`${minorOf(a)}.0`, `${minorOf(b)}.0`);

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

const start = (level, changelogFile, dryRun) => {
  if (!LEVELS.includes(level)) fail(`level must be one of ${LEVELS.join(", ")}`);
  const changelog = readChangelog(changelogFile);

  requireCleanTree();
  const nextOpen = fetchOrigin();
  const current = versionAt("origin/main");
  // While next is open its releases own the minor above main's, so main cuts
  // patches only and next-track tags do not count as main bumps.
  if (nextOpen && level !== "patch") fail("next is open: main releases patches only; the next minor ships from next");
  const latestTag = releaseTags()
    .filter((version) => !nextOpen || compareMinors(version, current) <= 0)
    .at(-1);
  // A pushed tag ahead of main means an earlier bump never landed; cutting
  // from here would reuse its version over a published release.
  if (latestTag && compareVersions(latestTag, current) > 0) {
    fail(`tag v${latestTag} is ahead of origin/main's app.json (${current}); land that bump first`);
  }
  const next = increment(current, level);
  const tag = `v${next}`;
  const branch = `bump-${next}`;
  requireFreshTag(tag, branch);

  const startBranch = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const leaveBranch = () => {
    run("git", ["switch", startBranch === "HEAD" ? "--detach" : startBranch, ...(startBranch === "HEAD" ? ["origin/main"] : [])]);
    run("git", ["branch", "-D", branch]);
  };
  run("git", ["switch", "-c", branch, "origin/main"]);
  // Checked here, before the bump, and again by `publish` on the tree it ships.
  if (!gridTariffsCheckPasses()) {
    leaveBranch();
    fail(`check:grid-tariffs fails on origin/main: ${GRID_TARIFFS_FIX}`);
  }
  bumpAndTag(next, changelog);

  if (dryRun) {
    console.log(`\nDry run: ${branch} and ${tag} were built locally; removing them.`);
    run("git", ["tag", "-d", tag]);
    leaveBranch();
    return;
  }

  run("git", ["push", "--no-verify", "-u", "origin", branch]);
  run("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", `Bump version to ${tag}`, "--body", `Release ${tag}.\n\n${changelog}`]);
  run("gh", ["pr", "merge", branch, "--rebase", "--auto", "--delete-branch"]);
  if (startBranch !== "HEAD") run("git", ["switch", startBranch]);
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

const finish = async () => {
  const version = pendingTag();
  const tag = `v${version}`;
  const branch = `bump-${version}`;
  await waitForMerge(branch);
  fetchOrigin();
  const landed = versionAt("origin/main");
  if (landed !== version) fail(`origin/main's app.json reads ${landed}, not ${version}; the tag stays local`);
  run("git", ["push", "--no-verify", "origin", tag]);
  const current = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current === "main" && read("git", ["status", "--porcelain"]) === "") run("git", ["merge", "--ff-only", "origin/main"]);
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) run("git", ["branch", "-D", branch]);
  console.log(`\n${tag} is on origin/main and its tag is pushed. To publish: npm run release -- publish`);
};

// A main release ships origin/main's tree; a next release ships its tag, and
// only while that tag still sits on the current origin/next.
const checkPublishedTree = (nextOpen, version) => {
  if (succeeds("git", ["diff", "--quiet", "HEAD", "origin/main"])) return;
  const tag = `v${version}`;
  const onTag = succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`])
    && revParse(`${tag}^{commit}`) === revParse("HEAD");
  if (nextOpen && onTag) {
    if (revParse("HEAD^") === revParse("origin/next")) return;
    fail(`${tag} was cut from an older next; run start-next again for the current next`);
  }
  fail("check out origin/main (or fast-forward main), or the tag start-next made, before publishing");
};

const publish = async () => {
  requireCleanTree();
  const nextOpen = fetchOrigin();
  const version = versionAt("HEAD");
  checkPublishedTree(nextOpen, version);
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

const syncNext = () => {
  requireCleanTree();
  if (!fetchOrigin()) fail("origin has no next branch");
  if (succeeds("git", ["merge-base", "--is-ancestor", "origin/main", "origin/next"])) {
    console.log("origin/next already contains origin/main.");
    return;
  }
  const before = revParse("origin/next");
  const dir = mkdtempSync(join(tmpdir(), "pels-next-"));
  run("git", ["worktree", "add", "--detach", dir, "origin/next"]);
  const inWorktree = { cwd: dir };
  try {
    try {
      run("git", ["rebase", "origin/main"], inWorktree);
    } catch {
      run("git", ["rebase", "--abort"], inWorktree);
      fail("next does not rebase cleanly onto main; rebase it by hand, resolve the conflicts and push with --force-with-lease");
    }
    run("git", ["push", "--no-verify", `--force-with-lease=refs/heads/next:${before}`, "origin", "HEAD:refs/heads/next"], inWorktree);
  } finally {
    run("git", ["worktree", "remove", "--force", dir]);
  }
  console.log("\nnext is rebased onto main. Its Test run must pass before start-next.");
};

// The Test workflow's push run for `sha` must have succeeded.
const requireTestsPassed = (sha) => {
  const conclusions = read("gh", ["run", "list", "--workflow", "test.yml", "--commit", sha, "--event", "push",
    "--json", "status,conclusion", "--jq", ".[] | .status + \" \" + .conclusion"]).split("\n").filter(Boolean);
  if (conclusions.includes("completed success")) return;
  fail(conclusions.length === 0
    ? `no Test run for origin/next (${sha.slice(0, 9)}) yet; wait for it`
    : `the Test run for origin/next (${sha.slice(0, 9)}) has not passed: ${conclusions.join(", ")}`);
};

const startNext = (level, changelogFile, dryRun) => {
  if (!LEVELS.includes(level)) fail(`level must be one of ${LEVELS.join(", ")}`);
  const changelog = readChangelog(changelogFile);

  requireCleanTree();
  if (!fetchOrigin()) fail("origin has no next branch");
  if (!succeeds("git", ["merge-base", "--is-ancestor", "origin/main", "origin/next"])) {
    fail("origin/next does not contain origin/main; run sync-next first");
  }
  const mainVersion = versionAt("origin/main");
  if (versionAt("origin/next") !== mainVersion) fail("origin/next changes the version; next must keep main's version");
  const nextSha = revParse("origin/next");
  if (!dryRun) requireTestsPassed(nextSha);
  const highest = [mainVersion, ...releaseTags()].sort(compareVersions).at(-1);
  const version = increment(highest, level);
  if (compareMinors(version, mainVersion) <= 0) {
    fail(`${version} is in main's minor (${minorOf(mainVersion)}); the first next release is a minor or major`);
  }
  const tag = `v${version}`;
  requireFreshTag(tag);

  const startBranch = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const startRef = startBranch === "HEAD" ? revParse("HEAD") : startBranch;
  const goBack = () => run("git", ["switch", ...(startBranch === "HEAD" ? ["--detach"] : []), startRef]);
  run("git", ["switch", "--detach", nextSha]);
  if (!gridTariffsCheckPasses()) {
    goBack();
    fail(`check:grid-tariffs fails on origin/next: ${GRID_TARIFFS_FIX}`);
  }
  bumpAndTag(version, changelog);

  if (dryRun) {
    console.log(`\nDry run: ${tag} was built locally; removing it.`);
    run("git", ["tag", "-d", tag]);
    goBack();
    return;
  }

  run("git", ["push", "--no-verify", "origin", tag]);
  console.log(`\n${tag} is pushed and checked out. Run: npm run release -- publish`);
};

const landNext = async () => {
  requireCleanTree();
  fetchOrigin();
  const mainVersion = versionAt("origin/main");
  const version = releaseTags().at(-1);
  if (!version || compareVersions(version, mainVersion) <= 0) fail("no release tag is ahead of origin/main");
  const tag = `v${version}`;
  if (!remoteHasTag(tag)) fail(`${tag} is not pushed`);
  // Main must ship exactly what Athom approved: the tree the tag was cut from.
  if (!succeeds("git", ["diff", "--quiet", `${tag}^`, "origin/main"])) {
    fail(`origin/main differs from the tree ${tag} was cut from; merge next into main, and cut a new next release if main has moved past it`);
  }
  const branch = `bump-${version}`;
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) fail(`branch ${branch} already exists`);
  const startBranch = read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  run("git", ["switch", "-c", branch, "origin/main"]);
  run("git", ["-c", "core.hooksPath=/dev/null", "cherry-pick", `${tag}^{commit}`]);
  if (!succeeds("git", ["diff", "--quiet", "HEAD", tag])) fail(`${branch} does not match ${tag}`);
  run("git", ["push", "--no-verify", "-u", "origin", branch]);
  run("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", `Bump version to ${tag}`,
    "--body", `Land ${tag}, the next release Athom approved, on main.`]);
  run("gh", ["pr", "merge", branch, "--rebase", "--auto", "--delete-branch"]);
  run("git", ["switch", ...(startBranch === "HEAD" ? ["--detach", "origin/main"] : [startBranch])]);
  await waitForMerge(branch);
  fetchOrigin();
  if (!succeeds("git", ["diff", "--quiet", tag, "origin/main"])) fail(`origin/main does not match ${tag} after the bump merged`);
  if (read("git", ["rev-parse", "--abbrev-ref", "HEAD"]) === "main" && read("git", ["status", "--porcelain"]) === "") {
    run("git", ["merge", "--ff-only", "origin/main"]);
  }
  if (succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) run("git", ["branch", "-D", branch]);
  console.log(`\nmain carries ${tag}. Delete origin/next, or reset it to main, to start the next cycle.`);
};

const [command, ...rest] = process.argv.slice(2);
if (command === "start") {
  const positional = rest.filter((arg) => arg !== "--dry-run");
  start(positional[0], positional[1], rest.includes("--dry-run"));
} else if (command === "finish") {
  await finish();
} else if (command === "publish") {
  await publish();
} else if (command === "sync-next") {
  syncNext();
} else if (command === "start-next") {
  const positional = rest.filter((arg) => arg !== "--dry-run");
  startNext(positional[0], positional[1], rest.includes("--dry-run"));
} else if (command === "land-next") {
  await landNext();
} else if (command === "builds") {
  await listBuilds();
} else if (command === "retract") {
  await retract(buildIdArg(rest[0]));
} else if (command === "submit") {
  await submit(buildIdArg(rest.find((arg) => arg !== "--auto-release")), rest.includes("--auto-release"));
} else {
  fail("usage: npm run release -- start <patch|minor|major> <changelog-file> [--dry-run] | finish | publish"
    + " | sync-next | start-next <patch|minor|major> <changelog-file> [--dry-run] | land-next"
    + " | builds | retract <build-id> | submit <build-id> [--auto-release]");
}
