# Surplus-absorb and starvation safety

> Sibling to [`README.md`](README.md) (Temperature Device Starvation Detection
> v1). The README's model is scoped to PELS **holding a device below its mode
> target**; the solar surplus-absorb feature only ever raises a target, so it
> lives in its own note. This records the starvation-safety rationale that
> otherwise survives only in code comments (`lib/plan/admission/surplusAbsorb.ts`,
> `lib/plan/planSurplusAbsorb.ts`).

## The claim

The solar **surplus-absorb** lift ("Use solar surplus" on a managed temperature
device) is **structurally starvation-safe** — it can neither be flagged as
starvation on the lifted device nor manufacture starvation on any other device.
The safety comes from the **fit-test**, not from any "don't raise while some
device is shed" gate (no such gate exists).

## Why a lifted device is never "starved"

Starvation counts only when PELS's **commanded** effective target sits **below**
the device's intended/mode target (`commandedTargetC < intendedTarget.targetTemperatureC`;
see README § Core Rule). The surplus lift is **raise-only** — it commands the more demanding of the
priced setpoint and the mode target moved toward demand by the lift
(`resolveSurplusRawC`, `lib/thermostat/temperatureSetpoints.ts`), so the
commanded target is at or **above** the mode target while engaged. A device
being lifted for surplus is therefore, by construction, never below its mode
target on that account, so it can never enter a starvation episode because of the
surplus feature.

A **willing-but-not-engaged** device ("awaiting solar surplus" — willing, but the
allocator has reserved it no surplus this cycle) is **starvation-exempt by
design** with respect to the surplus mechanism: when not eligible the delta is
not applied and the device falls back to its **normal** priced/mode target
(the planner commands `keepC`, not `surplusC`, in `lib/plan/planDevices.ts`). The surplus feature
never drops it below its mode target while it waits. (It can, of course, still be
shed below target by ordinary capacity/budget suppression — but that is normal
starvation, not caused by, and not masked by, the surplus feature.)

## Why a lift never starves *other* devices

The concern is the inverse: a lift on device A draws more power, which could push
whole-home draw up and force capacity/budget shedding of lower-priority devices
B, C — starving them. The **fit-test** forecloses this:

- Eligibility gates on the allocated surplus **covering** the device's expected
  draw: `availableSurplus >= expectedDraw + reserve` (the overshoot-fit / "reverse
  admission" guard in `admission/surplusAbsorb.ts`). A raise engages only when
  exported solar already covers what the lifted device will draw, so the home does
  **not tip into import** on account of the lift.
- Net grid import is therefore **unchanged** by an engaged lift (the extra draw is
  soaked from surplus that was otherwise exported). That makes the lift:
  - **structurally sub-cap** — it consumes no capacity headroom, so it cannot push
    the home toward the hard cap and trigger a capacity shed of B/C; and
  - **budget-neutral** — the daily budget is measured on net grid import (an export
    hour is zero energy used), so a lift that stays covered by surplus adds nothing
    to budget consumption and cannot bring forward a budget shed of B/C.
- The priority-greedy allocator (`resolveSurplusEligibility`) reserves each
  engaged device's draw from the shared pool before offering it to the next, so
  two willing devices cannot both claim the same surplus and oscillate; a
  lower-priority device only ever sees surplus the higher-priority ones left.
  A home battery is a consumer in the same order, at its own priority (owner
  ruling, 2026-10-06; last, the default, is devices, then the battery, then
  export). The pool counts the solar a battery stores that PELS can free (its
  own mode's charge less any import, or the charge PELS holds it at) and never
  its discharge. Claimants come from `resolveStorageSurplusClaimants` in
  `lib/plan/battery/storageRelief.ts`; discharge comes from the whole-home
  observation input, including unmanaged batteries. An unavailable battery retains
  its accepted discharge until replaced or removed from the home roster; it cannot
  release a larger held-discharge reservation. No silence-based expiry applies.
  A battery never hides surplus from a device ranked above it and stored
  energy never boosts one. At its turn the battery reserves that charge, as far
  as the consumers above it left it, so a device ranked below it never claims
  the same watts. PELS claims the battery only to cap that charge for a device
  ranked above it that is waiting to start, and its held charge follows what
  the consumers above it leave (`StorageSurplusOffer`), bounded by the
  headroom, so it stays net-neutral on the same terms as a lift. A held
  battery reserves its allocated charge at its own turn, including new
  opportunistic charge during supply and hold periods (owner ruling,
  2026-12-09). Before allocating new charge, an unanswered economic solar
  setpoint withholds its unreported portion up to the measured export and inferred
  surplus; it does not reduce already-running devices’ measured draw and is not
  added back until reported. Its existing sent target can be retained while the
  meter remains nonimporting, within the answer window and power limits. A limit hold
  reserves its existing charge. Lower-ranked consumers take only the remainder;
  the funded charge is not reduced by their later claims. A battery
  whose own mode discharges to hold the meter at 0 W hides the import a surplus
  device causes; the hard-off counts that discharge as import, so the device
  yields as it would to visible import and the battery is never claimed for it.
  With several batteries it counts every one's discharge, never netted against
  another battery's charge: stored energy covering a device is import whatever
  another battery stores.
  On a deficit, shedding owns any additional battery limit. The battery's
  allocated spare-solar charge keeps its Modes turn. Grid-charge reductions and
  available discharge can take the first turn for a physical power limit. The
  allocator continues to offer spare solar in priority order.
- The capacity shed layer remains the ceiling regardless: the lift is
  **capacity-independent** (`resolveSurplusRawC` reads no capacity input), so
  if the home genuinely were near the cap, capacity shedding still applies on top
  — the lift never bypasses it.

Because these hold by construction (net-neutral ⇒ sub-cap ∧ budget-neutral), the
safety needs **no** "refuse to raise while any device is shed" gate. Such a gate
would be both unnecessary (the fit-test already prevents the pressure) and wrong
(it would suppress a legitimate free-solar raise whenever an unrelated device was
shed for reasons the lift does not affect).

## Release safety (aftermath)

Releasing a lift only lowers the commanded target back toward the normal mode
target — it can never push a device below it — so the release path carries no
starvation risk either. The release timing rules (settle window, min dwell,
hard-off bypass, hard-off entry retention) exist to bound the passing-cloud
chatter / measured-feedback limit cycle, not for starvation; see the invariants
in `admission/surplusAbsorb.ts`.

## The tracking modality (stepped loads) restates half of this

Everything above is written about the **lift** — a raise-only setpoint delta on a
temperature device — and about the binary dump load that shares its fit-test. The
third, *modulating* modality (`surplusTracking`, added for stepped loads and used
first by EV chargers) does not inherit the argument unchanged, because it is not
raise-only. The `surplusFloor` setting that once let an owner choose to keep
drawing at the ladder floor indefinitely — a standing, unbounded exception to
leg 1 — is gone. What remains is the ordinary release window every modality has,
bounded below.

### Half 1 — the tracked device is not "starved"

Starvation counts only where PELS commands a device **below the owner's intended
normal state**. A tracking device is held below what capacity alone would allow,
so unlike the lift this is not vacuously safe. What makes it acceptable is the
same thing that makes the dump load's baseline-off posture acceptable: it *is*
the owner's intended normal state. Turning on "match solar surplus" is a
statement that this device's normal operating point is "whatever the sun covers".
`resolveStarvationSuppressionSemantics` (`lib/planContract/planDecisionSemantics.ts`)
already maps `awaiting_solar_surplus` to an attributed pause rather than the
`unknown_suppression_reason` catch-all, and a tracking device reaches that map by
carrying the same reason code — the modality needed no new entry. What did have
to be unified is which devices earn the code: `resolveSurplusHold` and the
plan-side `isSurplusOnlyHoldShed` were hand-mirrored predicates (and had drifted
once), so both now delegate to a single `isSurplusHeldDevice`.

Note the hold is narrower than the posture: a device is only *held* when the
allocator decided it stops. Holding a rung — any rung, including the ladder floor
— means it is limited rather than waiting, and it carries neither the hold nor
the reason. An ABSENT decision is a third state again and is also not a hold: it
means the allocator had no answer (not commandable, no runnable rung), and
reading it as a stop would shed an unplugged charger.

### Half 2 — the fit-test, restated for a chosen rung

Leg 1 of the original argument ("engage only when `availableSurplus >=
expectedDraw + reserve`") is stated over a draw the device cannot change. The
tracking modality chooses its draw, so the equivalent claim is:

> the rung the allocator writes never costs more than `pool − reserve`, measured
> at the rung's **nameplate** (`planningPowerW`), the price every capacity
> decision puts on a rung, not its learned power.

`resolveHighestSurplusStepWithinKw` enforces exactly that (for a charger, the
nameplate scaled to the phases the car draws on), and `claimForTrackingDevice`
subtracts the chosen rung from the running pool, so leg 3 (no two devices on the
same surplus) survives with fractional reservation intact — and in fact improves:
a fixed claimant reserves its whole highest-known draw and the remainder is
discarded, while a tracking device reserves only what it took.

Given that, legs 2 and 4 carry over unchanged: net grid import is unaltered by an
engaged tracking device, so it is structurally sub-cap and budget-neutral, and
capacity shedding remains the ceiling above the surplus ceiling.

### Where the shortfall goes: the ordinary shed path

There is no rung between `off` and the ladder floor — 6 A on an EV preset, so
1.38 kW single-phase and 4.14 kW three-phase. When the surplus cannot fund that
floor, the allocator's answer is simply `{ kind: 'stopped' }`, and the device
joins the shed set carrying `awaiting_solar_surplus`.

It deliberately does not say WHERE the device stops. That is the configured shed
action's answer (`ShedBehavior`, resolved by `resolveSteppedLoadDirectShedStepId`),
so a solar stop parks the device exactly where a capacity stop would — `turn_off`
for a device with an off handle, the configured lowest step for a `set_step` one.
The allocator inventing its own "off" out of the ladder's rungs was a second
answer to a question that already had an owner.

Where a shed still leaves the device drawing (a `set_step` floor, or `turn_off`
on a step-only stepper with no off rung), that draw is added back into the pool
and reserved by the same device — `addsBackOwnDraw` and `claimForTrackingDevice`
respectively — so it is counted exactly once and a lower-priority device is never
offered power this one is consuming.

### Where leg 1 is still bounded rather than absolute

Leg 1 holds in steady state, and the hard cap and daily budget shed the device by
the ordinary rules regardless. It does NOT hold through a release window. While
the gate is releasing — the pool has fallen below the ladder floor but the 90 s
settle and 5 min dwell have not both elapsed — an eligible device keeps running,
so the grid covers what the sun no longer does. Three things bound it, and they
are the reason this is acceptable where the old `'minimum'` policy was not:

- **It is at most one ladder floor**, because the device is dropped to its
  CHEAPEST rung for the duration rather than held where it was
  (`resolveTrackingRung`'s final fallback).
- **It is time-bounded** by the release rules — ≤ 90 s when the hard-off
  condition (`poolKw <= 0`) is sustained, ≤ the 5 min dwell otherwise — where
  `'minimum'` was a standing posture with no end.
- **It is not claimed as solar.** The allocator records the rung as
  `funded: false`, and `surplusAbsorbActive` gates on that, so no card says
  "On to use your solar power" while the grid is paying for it.

This is the same window the lift and the dump load already have: both keep
drawing through their own release settle. What is new is only that a modulating
device can shrink its draw while it waits.

### Release safety, restated

A tracking device's release is a step DOWN its own ladder, or a stop through the
ordinary shed path, so it carries no starvation risk for the same reason the
lift's does not. Two things differ and both matter.

**Eligibility alone owns the on/off flip.** While the gate says the device may
run it always holds some rung — the ladder floor if nothing better is funded —
and it stops only when the gate releases, with the 90 s settle, the 5 min dwell
and the hard-off bypass all applying. This was briefly split in two: the rung was
priced against `pool − reserve` while the gate released at a bare `pool <
floorKw`, so anywhere in the reserve band between them the device was eligible
but "nothing fit", and was stopped on a SINGLE build with no settle at all. A
rung already held is therefore kept on the bare pool; only a NEW or HIGHER one
must clear the reserve.

**The hard-off test is this modality's own.** The shared one (`isHardOffCondition`, raw net import above
`SURPLUS_ABSORB_HARD_OFF_IMPORT_KW`) is **not** used for this modality. For a
fixed-draw absorber, positive net is honest evidence that surplus is gone; for a
modulating one it is not, because the device's own draw is what pushed net
positive. Applying it would fire on any passing cloud and release the device
outright when the correct answer is to step down a rung. A tracking device is
therefore hard-off on `poolKw <= 0` — the pool being gone even after its own draw
is added back.
