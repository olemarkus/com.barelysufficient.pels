# Testing Taxonomy

The canonical classification for every automated test in this repo. It exists so a new
test lands in the right tier without debate, and so the test commands partition the suite
along one clear seam.

There are exactly three tiers. They are distinguished by **what is real** and **how the
subject is driven and observed** — not by how many lines of production code happen to run.

## The two axes

A test is placed by answering two questions:

1. **Scope / what is real** — one function → one whole layer → the whole app.
2. **I/O surface** — is the subject driven and observed through a *direct call* (a function
   call, an internal return value), or only through a *real external seam* (the Homey SDK,
   the web API, the settings UI)?

Scope and I/O surface usually correlate, but the defining property of e2e is the I/O
surface, not the scope. State that first because it resolves the only genuine ambiguity
(the integration/e2e border).

## The three tiers

### unit — one pure function or method

- **Real:** the function under test only.
- **Driven / observed:** direct call, assert on the return value or a thrown error.
- **Mocks:** none, or trivial stubs. A unit test does **no I/O** — no SDK, no clock, no
  filesystem, no network. That purity is what makes it fast and is why it belongs in the
  fast lane.
- A function that reaches the SDK or the clock is **not** a unit test even if it is a single
  function — it is integration.

### integration — one layer, end to end

- **Real:** everything *inside* the layer (e.g. all of `lib/plan`, or planner + executor +
  reconciliation as one slice).
- **Driven / observed:** a direct call into the layer; assertions may read the layer's own
  outputs/returns.
- **Mocks:** only the layer's *outward seams* (SDK, price source, clock, persistence) — and
  only through the **shared type-safe mock helpers** (`test/mocks/**`, `test/helpers/**`),
  never ad-hoc `as any`. Mocking inside the seam defeats the point: it tests your wiring of
  the mock, not the layer.

### e2e — external seams only

- **Real:** all PELS code. **Nothing internal is mocked.**
- **Driven / observed:** in through a real external seam, out through the same seam plus
  **structured logs**. Two seam-families both count as e2e:
  - **runtime e2e** — drive through the Homey SDK boundary (device temperature/SoC, prices,
    the clock), observe through SDK reads + structured logs. Vitest. Lives in `test/e2e/`.
  - **flow e2e** — drive by invoking a Flow card the real app registered (the Homey Flow seam:
    `mockHomeyInstance.flow._actionCardListeners` / `_conditionCardListeners` /
    `_triggerCardRunListeners`), observe through the card's return value, a fired trigger
    (`_triggerCardTriggers`), or the resulting SDK/settings effect. A flow-card spec
    that spins up the full app (`createApp` + `onInit`/`registerFlowCards`) and asserts only on
    those observable outputs — no `planEngine`/snapshot reads — is e2e, not integration. Vitest,
    `test/e2e/`. (A spec that stubs `planEngine`/calls `planService` directly is integration.)
  - **ui e2e** — drive through the rendered settings UI, observe through the DOM. Playwright,
    in `packages/settings-ui` (`npm run test:e2e:ui`).
- **Mocks:** only the external boundary itself, and it is *simulated*, never mocked-internal.
  Simulating the SDK boundary (or stubbing a backend behind the real UI) is not mocking PELS
  code. See `lib/objectives/deferredObjectives/AGENTS.md` for the canonical runtime-e2e
  harness rules.

## Two hard rules for e2e observation

1. **Structured logs only — never parse prose.** Assert on structured log fields with stable
   names, capability values, or persisted state read back through the SDK. Do not grep human
   sentences out of log text.
2. **If you can't observe it as structured output, that's an observability gap — fix the
   product, don't reach inside.** When an e2e test needs to assert on something that isn't
   exposed as a structured field / capability / persisted value, add the structured output.
   This rule turns the testing constraint into pressure for better structured logging, which
   we want regardless. Reading persisted state back through the SDK counts as the same seam
   and is allowed.

## The border cases (memorize these)

- Spans 2–3 layers but you **call an internal function** to drive it or assert on an internal
  return → **integration**, not e2e.
- Same span but driven purely **SDK-in / SDK + logs-out** → **e2e**.
- One function that touches the **clock or SDK** → **integration**, not unit.
- "Whole app" is a *consequence* of the external-seam rule for e2e, not its definition.

## Reshaping an integration test into e2e: only where there's an observable effect

A common temptation is to treat every `createApp` + `getLatestTargetSnapshotForTests` /
`getLatestPlanSnapshotForTests` spec as "an e2e wearing integration clothes." It usually
isn't. The deciding question is **does the scenario produce an externally observable effect?**

- **Control / effect behaviour** (shed turns a device off, a command is issued, a capability is
  written, a notification fires) → **reshapeable to e2e.** Drive the input through the SDK seam
  (e.g. report total power via the real `getEnergyLiveReport` poll, not by reaching into
  `powerSamplePipeline.recordPowerSample`), and assert on the SDK effect (`api.put(...)`) +
  structured logs. Drop the snapshot/plan reads. See
  `test/e2e/onoffShedControl.e2e.test.ts` (extracted from the on/off integration spec).
- **Classification / estimation internals** (which power source PELS picked, `expectedPowerKw`,
  whether a device is included in the snapshot) where the scenario **takes no action** → **stays
  integration.** There is no SDK effect or distinctive log to observe, so a "pure black-box"
  rewrite would have to *fabricate* observability (add production logs just to test). Don't —
  that's the tail wagging the dog. The on/off integration spec keeps exactly these cases.

So a reshape often **splits** a spec: the effect-producing cases move to `e2e/`; the
classification cases stay in `integration/`. Don't force-convert a whole file.

### Device-suite disposition (worked example)

Surveying the eight device integration suites against this rule:

| Suite | Outcome |
|---|---|
| `onoff`, `heatpump`, `airtreatment` | **Reshaped** — capacity shedding writes an observable capability (`onoff:false` / lowered `target_temperature`). Effect cases → `test/e2e/*ShedControl.e2e.test.ts`. |
| `airconditioning`, `unsupported` | **Stay integration** — classification/estimation only; no scenario takes a commandable action. |
| `vthermo` | **Stays integration** — its one effect case is price-only mode-setpoint application, not capacity shedding. |
| `ev` | **Stays integration** — the charger command log is already device-observable, but the suite's purpose is shed→cooldown→restore *hysteresis*, which it tests by manipulating `planEngine.state.restoreBackoff.lastRecoveryMs` / `planEngine.state.sheddingActive` and asserting `plannedState`. That is intrinsically white-box (the `plan.test.ts` category). |

So even across a whole family, the reshape touched 3 of 8 suites — the count of genuinely
e2e-able specs is "scenarios with an observable effect," which is much smaller than "specs
that spin up the app via the SDK mock."

## Folder layout

```
test/
  unit/          unit-tier vitest specs
  integration/   integration-tier vitest specs
  e2e/           runtime (SDK-boundary) e2e vitest specs
  approved/      runtime e2e specs only the owner may change (see "Approved behaviour")
  mocks/         shared SDK + contract mocks (tier-agnostic)
  helpers/       shared builders/fixtures (tier-agnostic)
  utils/         shared test utilities (tier-agnostic)
  setup.ts       global vitest setup
  tz/            timezone-sensitive specs
```

`mocks/`, `helpers/`, `utils/`, `setup.ts` are **shared infrastructure** and stay at the
`test/` root regardless of tier.

UI e2e is the exception to the folder rule: it lives in `packages/settings-ui` (Playwright),
because it drives the built UI bundle, not the runtime.

### Moving a file into a tier folder bumps its import depth

There are **no path aliases** — test files import production code with relative paths
(`../lib/...`, `../packages/...`, `./mocks/...`). Moving a file from `test/` down into
`test/<tier>/` breaks every relative import. The mechanical fix when relocating a spec:

- `'../X'` → `'../../X'`
- `'./X'` → `'../X'`

The bare `homey` import and other vitest aliases resolve absolutely (config-relative) and are
unaffected.

## Commands and lane configs

Every spec lives under `test/unit/`, `test/integration/`, or `test/e2e/` (plus `test/tz/` for
the timezone harness and `test/approved/` for approved behaviour). Each tier is its own vitest config and uses forks, bounded to at most
four workers, and the test lock lets one worktree run at a time. Runtime e2e
spawns an isolated fork per file. Integration specs share a fork and its loaded modules; see
"Integration specs share modules" below. The unit lane reuses its forks across files and clears the
module registry before each file (`test/utils/freshModuleRegistry.ts`), so source-module
state and `vi.mock()` factories stay per file; externalized `node_modules` packages are
shared. Shared options and aliases live in `vitest.shared.mts`.

| Command | Config | Tier / scope | Engine |
|---|---|---|---|
| `npm run test:unit` | `vitest.config.unit.mts` | `test/unit/` only | vitest (fast, no coverage) |
| `npm run test:integration` | `vitest.config.integration.mts` | `test/integration/` only | vitest (fast, no coverage) |
| `npm run test:e2e:runtime` | `vitest.config.e2e.mts` | `test/e2e/` only (SDK-boundary, 30s timeout) | vitest (fast, no coverage) |
| `npm run test:approved` | `vitest.config.approved.mts` | `test/approved/` only; its own CI job | vitest (no coverage) |
| `npm run test:unit:tz` | `vitest.config.tz.mts` | `test/tz/` + DST price specs, across TZ values | vitest |
| `npm run test:coverage` (alias `test:unit:ci`) | `vitest.config.mts` | **all** runtime tiers in one pass | vitest (80% coverage gate) |
| `npm run test:e2e:ui` (alias of `test:e2e`) | — | settings-UI e2e; locally `chromium-mobile-width` only unless `--project` or `PELS_E2E_ALL_PROJECTS=1` is given, every project in CI | Playwright |

The three tier commands partition the runtime suite cleanly; the coverage lane globs
`test/**/*.test.ts`, except `test/approved/`, so the 80% gate sees every tier at once. PR CI runs that instrumented
coverage pass once plus the timezone lane; the legacy tier check names mirror the consolidated
result until branch protection is migrated. The push hook uses `vitest related` across
the unit, integration and timezone specs; runtime e2e runs in CI, and locally only when a spec is
named. Ordinary commits run lint and typechecks without repeating the test pass.

**Integration specs share modules.** Loading the same few hundred modules again for every file took
most of the lane's time, so files run in a shared worker and a file starts with whatever the last one
left. Put back what a spec changes:

- `test/setup.ts` runs `runFileTeardown` after each file. It restores spies, stubbed globals and
  environment variables, and returns the fake Homey to the state it loaded in, drivers and API routes
  included. A new shared test double with its own state registers its reset with `afterEachSpecFile`
  (`test/utils/fileTeardown.ts`).
- A file that replaces modules (`vi.mock`, `vi.doMock`, `vi.resetModules`) runs in its own process, since
  a replacement cannot reach code that is already loaded. The config finds these files itself.
- A file that tests state the whole process has once, such as the HTTP client, starts with an
  `// @own-process <reason>` comment. Do not use it to hide a missing teardown.

To look for a leak, run the lane in another order:
`npm run test:integration -- --sequence.shuffle.files --sequence.seed=<n>`.

**jsdom widget specs.** A handful of widget-render specs need a DOM. They are unit-tier and
self-declare their environment with a `// @vitest-environment jsdom` pragma on line 1, so they
run in the node-environment unit lane (and the coverage lane) without a separate dom config.

## Approved behaviour

`test/approved/` holds runtime e2e specs for settled behaviour: it is released, and a user has
confirmed it or the owner has ruled on it. The specs exist so a change cannot adapt a test to
faulty behaviour. When one fails, the code is wrong. Fix the code, or stop and report it.

- **Changing the suite needs the owner.** The `approved-behaviour-guard` check fails a PR that
  adds, changes, moves or removes a file in `test/approved/`, its config, its workflows or the
  guard script. The owner accepts the PR by adding the `approved-behaviour-change` label; nobody
  else adds it. The guard script runs from the default branch, so a PR that edits it is still
  judged by the script on `main`.
  Dependabot's action pin updates pass without the label.
- **When a ruling changes approved behaviour**, change the spec in the same PR as the code and
  list each expectation before and after in the PR body.
- **What a spec may assert.** Drive it through the Homey SDK boundary and assert on what PELS
  writes or saves. The shared mocks and helpers are outside the guard, so keep setup that decides
  the outcome (prices, load, device limits) in the spec itself or in a helper in `test/approved/`.
- **Which home a spec runs in.** One that exists: its charger or heater, car, control model, limits
  and price source, with the capabilities those devices have. Prices, load and levels are made up.
- **When it runs.** The `approved-behaviour` job runs it on every PR. No local hook does, and
  `npm run test:approved` does not take the shared validation lock, so the specs may be heavier
  than those in `test/e2e/`. A local run uses one worker.

New behaviour starts in `test/e2e/`. Propose moving a spec here once it is released and confirmed.

## Determinism in SDK-boundary e2e

SDK-boundary e2e specs drive a chain of **detached** promises (the energy-poll interval is
fire-and-forget; executor writes are dispatched with `void Promise.resolve(...)`). The number
of microtask turns between "poll fired" and "`api.put` called" is not fixed, so a single
trailing `process.nextTick` flush is load-sensitive — it flaked as "Number of calls: 0" under
full-suite CPU load. Wait for the observable effect instead: `test/utils/asyncDrain.ts` exposes
`drainUntil(predicate)` / `drainUntilCalledWith(spy, ...args)`, which interleave fake-timer
advancement and microtask draining until the SDK write lands (or throw — a real regression
never satisfies the predicate). Use these rather than a fixed flush + immediate assert.

## The real-Homey suite: from a clean install

`npm run e2e:homey` (`scripts/homey-e2e/`) runs scenarios on a real Homey rather than against
the SDK mock. It installs a fixture app and this checkout of PELS with
`homey app install --clean`, pairs the fixture devices each scenario needs through the
pair-session API, sets PELS up with the settings keys and routes the settings UI uses, and
asserts on what PELS does to the devices and what it serves the UI. It is the place for
behaviour that depends on Homey's own timing and echoes, which the runtime e2e can only
model. CI does not run this suite.

The Homey comes from the environment: `PELS_E2E_HOMEY_HOME` is the Homey CLI home whose
active Homey it is, `PELS_E2E_HOMEY_URL` that Homey's local Web API, and
`PELS_E2E_HOMEY_ID` must name the same Homey or the suite refuses to run. A clean install
deletes every paired mock and all PELS settings on that Homey, so point it only at one set
aside for it. `--scenario <name>` runs one scenario and `--skip-install` reuses the Homey as
the last run left it.

Set `TEST_DEVICES_APP_ID` to the fixture app's manifest ID in either mode. For a clean
install, also set `TEST_DEVICES_DIR` to its source checkout. The drift-breaker
scenario uses the fixture app's `han` and `mill_v2` pairable drivers and its
`mock_set_power_override` Flow action. With `--skip-install`, the configured
fixture app must already be installed.

A new scenario is a module in `scripts/homey-e2e/scenarios/` listed in
`run.mjs`; it pairs its own devices and never assumes any already exist.

## Classifying a spec

When in doubt about a spec's tier, apply the two border-case rules above; if it still isn't
obvious, it is probably an integration test wearing a unit test's clothes. Moving a spec into a
tier folder bumps its import depth (see the rule above) — run `knip` afterward to catch
type-only-import depth errors, which esbuild silently strips so vitest won't.
