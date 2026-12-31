# Shared Persisted-Settings State Machine

## Status

Cut as of the 2026-05-31 layering review. Do not build a shared
`PersistedSettingsState<T>` helper from this proposal.

The stores share vocabulary (`dirty`, debounce, flush) but not semantics:
`planHistory.ts` owns objective-run lifecycle finalization, calibration owns its
own data-quality gates, and the active-plan recorder owns commitment/freeze
policy. A generic helper would have to absorb those different policies,
increasing coupling and indirection while removing little. This note remains as
the rationale for not re-raising the refactor.

### Addendum (2026-08-25): first-write recovery and the persist guard

The abandon-grace window alone only *postpones* the destructive reset: nothing
re-read the recoverable value, so the first accepted write after the grace
still overwrote real history with empty-derived state. The calibration store
and the EV car-link store (each per-store, per the ruling above) added the two
mechanisms below. Both stores have since moved to the userdata store and
deleted them (addendum 2026-10-10); they are kept as the record of what a
settings blob that must stay a blob needs.

- **First-write recovery re-read** — while the boot read was suspect (grace
  engaged), the write path re-reads the persisted value before its first
  `settings.set`. A present value is normalised, pruned, and merged *under*
  the in-memory accepted state (in-memory wins per key — per (device, step)
  for calibration; recovered history fills everything else; the EV store
  deliberately does **not** refill `sessions` from the recovered side, since
  in-memory absence cannot distinguish "never seen" from "cleared by an
  observed session end since boot"). Absent value + no marker writes
  immediately (nothing to recover). Absent value + marker present defers the
  write for a bounded window armed by that arm's **own first deferred
  attempt** — not by boot, and not shared with the thrown arm, so a store
  whose first mutation arrives hours later (or whose reads threw for a long
  stretch before healing into an absent read) still gets its full run of
  spaced re-reads — then treats the value as genuinely gone (writing over an
  absent key destroys nothing). A *thrown* re-read defers with **no**
  deadline: every retry re-reads, so a healed SDK recovers the history,
  whereas abandoning on a clock would overwrite it at exactly the moment the
  SDK heals; past its own deferral window the deferral log escalates to
  `warn` so a permanent read stall is triagable. Recovery attempts are throttled to one
  per persist-debounce window (the ordinary debounce never advances before
  the first successful write, so without the throttle the deferral path
  would re-read and log on every 10 s power sample). One honest limit: when
  the grace engaged because the persisted value was *malformed* (not absent),
  the re-read sees the same bytes and recovers only what the lenient
  normaliser already salvaged at boot — unparseable data stays unparseable.
- **Persist guard** — a 65 s interval per store (`powerCalibrationPersistGuard`
  in `setup/appPowerTracker.ts`, `evCarLinkPersistGuard` in
  `setup/appInit/wireDeviceTransport.ts`; slightly above the 60 s debounce so the
  tick after a successful write is not knife-edged out) that retries
  `persist*IfDue` while the store is dirty. Without it, a failed write or a mutation that landed inside
  the debounce sat memory-only until the next mutation or the shutdown flush —
  and production PELS is routinely OOM-killed before `onUninit` runs, so the
  shutdown flush is a bonus, not the mechanism.

### Addendum (2026-09-01): the better answer is one key per subject

Everything below — the grace window, the written-before marker, the plausibility
predicate, the dirty flag, the flush variants — is machinery for making a
**whole-blob read-modify-write** safe against an SDK read that can transiently
fail. None of it is needed when there is no shared document to clobber.

Two stores have now moved to one settings key per subject, and both deleted
their whole guard set rather than improving it:

- `lib/objectives/deferredObjectives/objectiveStore.ts` — `deferred_objective.<deviceId>`
- `lib/observer/externalOffHold.ts` — `external_off_hold.<deviceId>`

What survives the move, and what does not:

| | blob | per key |
| --- | --- | --- |
| a write while the store is unreadable | may wipe every other subject | cannot reach another key |
| deleting a subject | read-modify-write, needs a tombstone if the read failed | idempotent `unset` |
| abandon-grace + written-before marker | required | gone |
| trusting an empty read | needs a plausibility predicate on the value | an empty `getKeys()` is an empty store |
| fail-closed reads | required | still required |

Two rules that do carry over, because they are about the SDK rather than the shape:

- **An empty `getKeys()` is an empty store.** The SDK answers `getKeys()` and
  `get()` from the settings it loaded before `onInit` (`ManagerSettings` in
  `@athombv/homey-apps-sdk-v3`), so neither comes back transiently empty in the
  app: an empty list means nothing was ever written, as on a new install's
  first boot (`classifyInstallAtBoot` in `lib/utils/settingsKeyList.ts`). Only a
  read that throws or answers malformed concludes nothing. Earlier code treated
  an empty list as a flake on no observed evidence; do not bring that back
  without a log or report that shows one.
- **Absence is only trustworthy from the key LIST.** A value that reads back
  malformed on a listed key is a failed read, not an affirmative absence.

And one thing per-key makes newly worth asking: **does the value carry anything
at all?** `external_off_hold.<deviceId>` stores a constant placeholder, because
the hold is set membership and nothing varies per device. A key with no payload
has nothing to validate, nothing to normalise, and nothing to drift — the
external-off store lost its entry type, its normaliser and every value read that
way. Check for a real reader before persisting a field; the blob-era `sinceMs`
had none and had been carried for the life of the feature.

New per-device or per-subject state should start per-key. Reach for the
machinery below only when something genuinely must be written as one document.

### Addendum (2026-10-10): history and learned data leave settings instead

Per-key is the answer for configuration. History, learned data and caches go
to the userdata store (`notes/settings-key-ownership.md` § "Which store a key
lives in"), where the whole class of problem is gone: a read either answers or
throws, nothing transiently reads back absent, and a write costs the bytes
written. The calibration and EV car-link stores moved there and lost the grace
window, the written-before marker, the recovery re-read, the dirty flag, the
debounce, the persist guard and the flush; they write each accepted change
through, one row per device (calibration) or per family (car link).

The userdata repositories do share one primitive, unlike the stores this note
cut: `lib/store/jsonRowTable.ts`, a table of JSON rows under a text key that
reads (deleting rows that do not parse or that the owner refuses) and writes
the diff against what it last read or wrote. That part is mechanism, not
policy: what a row must hold, how rows make the domain state, and the legacy
import stay with each repository. Its one assumption is that a state replaces
a value when it changes; the daily budget and the device diagnostics mutate
theirs in place, so they keep a JSON diff base of their own.

## Historical Proposal

## Why this note exists

Three modules independently reimplement the same persistence state machine:

- `lib/device/devicePowerCalibrationStore.ts` — calibration snapshot
- `lib/objectives/deferredObjectives/planHistory.ts` — deferred-objective plan-history recorder
- `lib/objectives/deferredObjectives/activePlanRecorder.ts` — deferred-objective active-plan recorder

Each carries roughly the same shape:

- a `dirty` flag flipped on every accepted mutation
- a debounce window so `homey.settings.set` is not called per-mutation
- an abandon-grace window so a single transient corrupt SDK read on startup does
  not wipe persisted history (per `docs/architecture.md` § "Clean and trusted interfaces between layers")
- a "load" path that normalises the persisted value into a typed shape
- a "plausibility" check that decides whether the loaded shape is good enough
  to skip the grace window
- one or more "flush" call sites (shutdown, prune, batch boundary) that need
  variants of the same write-then-mark-clean dance

Calibration accumulated all of this from scratch during PR #710 and produced
~10 bot-review findings across four rounds. Every finding was correct. None of
them touched the calibration math itself — they were all about the persistence
wrapper:

| Round | Finding                                                       |
| ----- | ------------------------------------------------------------- |
| 1     | `takeIfDirty` cleared `dirty` before the settings write       |
| 1     | Plausibility predicate too lax (top-level only)               |
| 1     | Freshness gate bypassed when `dataObservedAtMs` was undefined |
| 3     | `loadPowerTracker` reloaded calibration on every tracker write |
| 3     | `onUninit` did not flush the store                            |
| 4     | Plausibility predicate did not recurse into nested records    |
| 4     | `onUninit` flush bypassed the load-grace window               |
| 4     | Boost gate treated warm-up samples as authoritative           |

The deferred-objective recorders almost certainly have the same bugs in some
form. They have not had bot reviewers staring at them as recently, so the bugs
are latent rather than fixed.

## What a shared helper would carry

A single `PersistedSettingsState<T>` (or `RecorderState<T>`) class encapsulating:

1. **In-memory snapshot** of type `T`, mutated via `update(fn)` which both
   applies the change and flips `dirty`.
2. **Dirty tracking that only clears on successful write** — the write callback
   is the gate, not the read. Pattern: `commit(write)` accepts a sync/async
   writer and only flips `dirty=false` when the writer returns true.
3. **Debounce window** so callers can do `if (state.shouldPersistNow(nowMs)) state.commit(...)`
   without hand-rolling timers.
4. **Abandon-grace window** parameterised on load: when the raw read failed the
   plausibility check, the state refuses to persist for `loadGraceMs` so a
   subsequent recovery read can still rebuild from disk. A separate
   "we've-written-before" marker setting distinguishes a true fresh install
   (no marker, raw absent → no grace; first sample persists immediately) from
   a transient SDK miss (marker set, raw absent → grace engages); a malformed
   raw payload always engages grace regardless of marker. The calibration
   wiring uses `power_calibration_initialized` for this; the shared helper
   should accept a marker-key option.
5. **Plausibility predicate** supplied by the consumer (the schema). Generic
   default rejects only `undefined`/`null`/non-object; consumers tighten via a
   `Strict<T>` validator. Crucially, the strict validator must recurse to match
   whatever the normaliser would silently drop — otherwise nested corruption
   sneaks past plausibility into the persist cycle.
6. **Flush variants** — debounced vs gate-bypassing. Both must still honor
   `loadGraceMs` (the protection grace is the whole point; flush should bypass
   debounce only).
7. **Normalisation** is consumer-provided. The state stays generic; the
   consumer hands in `parse(raw): T | null` and `serialize(value): unknown`.

The contract: every mutation goes through `update`; every write goes through
`commit`; the state's invariant is "the `dirty` flag is `true` iff there are
pending changes that haven't reached `homey.settings.set`."

## Migration plan

1. Build `PersistedSettingsState<T>` in `lib/utils/` or a new `lib/persistence/`
   with the seven properties above and full unit-test coverage of the state
   transitions.
2. Migrate `PowerCalibrationStore` first — it is the freshest module, has the
   most behavioural coverage, and is the cleanest test of the API surface. The
   migration should be near-mechanical: extract calibration-specific logic
   (ingest, prune, query) and let `PersistedSettingsState` own the rest.
3. Migrate `DeferredObjectiveActivePlanRecorder` and
   `DeferredObjectivePlanHistoryRecorder`. Expect this migration to surface
   latent bugs (likely the same shapes as the calibration findings) which the
   shared helper now fixes for free.
4. The migration is invasive but mechanical. Each step is a separate PR; the
   first PR (build the helper + migrate calibration) is the test of the API.

## What the consumer keeps

After migration, a recorder file like `devicePowerCalibrationStore.ts` should
hold only:

- the `T` type (or import it)
- `parse(raw): T | null` — normalise unknown
- `isPlausible(raw): boolean` — strict structural validator
- the domain operations (`ingestDeviceSnapshot`, `prune`, queries)
- a thin wrapper that wires the above into `new PersistedSettingsState<T>(...)`

No `dirty` flag, no debounce timer, no grace window, no flush variants, no
`markPersisted`. All of those move into the shared helper.

## Risk

The pattern is currently divergent in subtle ways across the three recorders:

- Calibration's grace defaults to 5 minutes; the deferred-objective recorders
  use different windows.
- The calibration plausibility predicate is now strict; the recorders are
  more lenient.
- Flush semantics differ — calibration's `Flush` respects grace as of PR #710
  round 4; the recorders' equivalents may not.

The shared helper must surface these as explicit options rather than freezing
one of the variants as the new default. The migration PRs should be careful
to preserve each consumer's existing semantics, then converge in a follow-up.

## Why not just leave it

The bug pattern is now well-validated (~10 finds across four rounds in PR
#710). The same review attention has not been applied to the deferred-objective
recorders since they shipped. The most likely outcome of leaving the
duplication is the same bugs re-emerging in those modules when bot reviewers
next examine them. Centralising the pattern locks in PR #710's fixes for all
three sites.
