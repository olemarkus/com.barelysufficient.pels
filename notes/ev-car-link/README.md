# EV car ↔ charger link — detection probe

**Status: probe + adoption.** Correlation observes connection evidence and resolves
car identity. The device owner uses that identity for battery adoption and the
matched car’s saved charging-current range; the probe itself issues no commands. What the probe resolves is now *used*: for a charger the user
opted in, the associated car's `measure_battery` becomes that charger's `stateOfCharge`, which
does reach anything that reads a charger's charge (EV boost, smart-task progress), and the charge
limit the car's Homey app reports rides with it (`carChargeLimitPercent`): that charger's EV smart
task plans to it when it is below the target (`notes/deferred-load-objectives/README.md` § "The
car's own charge limit"). What the
probe resolves is also shown: when the user ticks a car for a charger, the association is
served to the settings UI (see "Association and eligibility"). It began as a pure probe
answering one question before any behaviour depended on the answer: *can PELS work out
which car is on which charger, and notice when the car stops charging for its own reasons?*
Prod said yes (2026-08-02: a coincidence link at `deltaMs` 76816, charge tracking the flow
card within 3 pp), which is what this display slice spends.

## Why

PELS models the **charger**, never the **car**. A car has its own charge limit, its own
departure schedule, and its own smart-charging logic. When it stops for one of those
reasons the charger frequently still reports a live session, so PELS keeps booking hours
and keeps resuming. A smart task whose target sits above the car's own limit pins
`remainingUnits` forever and lands `missed` with nothing the user can act on
(`lib/objectives/deferredObjectives/diagnosticProgress.ts`).

Before adoption, the path from car to PELS was the `report_evcharger_battery_level` flow
card, wired by hand to an `evcharger` device. That remains supported when the charger has
no eligible cars selected. The car-link producer now observes class `car` and `vehicle` devices separately
and supplies matched battery readings for opted-in chargers; cars still do not become
managed loads. See "Adoption" for source exclusivity and session handling.

## Capability contract

Car matching uses standard Homey plug state and battery level. Integration adapters
translate app-specific readings at the Homey boundary.

| Side | Reads |
|---|---|
| Car (`class: 'car'` or `'vehicle'`) | `ev_charging_state`, `measure_battery`, configured charge limit and location when available |
| Charger | PELS's already-resolved `evChargingState` + measured power, off the parsed snapshot |

The official Hyundai and Kia apps use Homey's `vehicle` class with these standard
capabilities. Both classes share the same identity and device-read validation rules;
neither becomes a managed load. The older combined community app's custom charging
capabilities and `measure_battery.EV` do not satisfy this contract.

An adapter can also present as a car a device its app publishes under another class,
reading the standard plug state from two booleans, one for the cable and one for
charging (`carPlugStateProjection.ts`):

| App (driver) | Class | Cable | Charging |
|---|---|---|---|
| MyNissan (`eu.nissanconnect:ev`) | `sensor` | `car_plugged` | `car_charging` |
| Mercedes-Benz (`com.mercedes.mbapi:mercedes-vehicle`) | `other`, or `car` | `onoff_connector` | `onoff_charging` |

A device that declares both booleans is read as class `car` with `ev_charging_state`
in their place. Charging reads `plugged_in_charging`; otherwise an unplugged cable reads
`plugged_out` and a plugged one `plugged_in`. Without a readable cable (a `null` or
non-boolean reading) and without charging, the state has no value, and the read contract
withholds the field alone; the car is then not offered until a full read reports it. The
state is dated by the newest reading it rests on: charging alone, or the cable and a
readable charging reading. A live
report carries one boolean, so the adapter derives the state from that boolean and the
plug state last accepted, never from the other boolean's copy in the read: an unplug reads
`plugged_out`, a plug-in keeps `plugged_in_charging` or reads `plugged_in`, charging reads
`plugged_in_charging`, and charging stopping reads `plugged_in` while plugged in and
`plugged_out` while unplugged. A device that declares `ev_charging_state` itself, as the
Mercedes-Benz app can, keeps that state as reported, and its booleans are not read. A
Mercedes-Benz petrol or diesel car declares neither and is not presented as a car.

Class admission does not guarantee a match: new sessions still require observed
plug transitions within the 20-minute coincidence window. The official apps default
to polling the server cache every 15 minutes (minimum configurable interval: 5),
with a 10-minute active-car interval and periodic forced refresh disabled. Startup,
commands and manual refresh can trigger earlier reads, but a cache read does not
guarantee fresh vehicle telemetry; the poll interval is a device setting.
The 20-minute window accommodates one default cache-poll interval plus delivery
slack; older cloud data can still exceed it. No plug time is synthesized and no car
refresh is forced. Real-device validation remains necessary for Hyundai/Kia's
cloud-update behavior.

Two consequences follow, and both are deliberate:

- **Only the car's configured charge limit reaches a smart task.** Tessie, Polestar,
  Hyundai, Kia and Škoda provide a limit through their adapters. Hyundai and Kia supply
  their AC limit. Full reads need a source timestamp, and invalid or older reads leave
  the accepted limit in place. The limit inferred from repeated self-stops only explains
  a stop (`device_limit`). It never caps a task: a car stopped there reads **Device
  idle** and the task keeps trying, so the charger stays offered and the car charging
  past the limit once the owner raises it in the car disproves it.
- **Battery adoption requires both capabilities.** A car with readable standard plug
  state can contribute correlation evidence and affinity history without a battery
  reading, but it is not offered in the battery picker unless it declares both
  capabilities. An adapter can provide standard plug state when its app uses a different capability.

The charger side reads PELS's *resolved* `evChargingState` rather than a raw capability.
Some chargers only have their plug state derived at the device boundary (the Zaptec
overlay in `lib/device/nativeEvWiring.ts` synthesises it), so consuming the resolved value
is both layering-correct and what keeps vendor knowledge in the one adapter that owns it.

## Map

| File | Role |
|---|---|
| `lib/device/evCarLink.ts` | Pure correlation: edges, matching, link resolution, self-stop classification |
| `lib/device/evCarLinkChargerView.ts` | The charger-side input shape + what its fields are evidence of |
| `lib/device/evCarLinkReadModel.ts` | Resolves the live session into the consumer-facing association |
| `lib/device/transport/carAssociation.ts` | Eligibility gate: user's ticked cars ∩ the probe's session |
| `lib/device/evCarLinkSessionResume.ts` | Which persisted sessions a restart may pick back up |
| `lib/device/evCarLinkSelfStop.ts` | Self-stop episodes: dwell, reason identity, charge-limit evidence |
| `lib/device/evCarLinkObservation.ts` | Device-payload boundary: resolves a car reading, drops unknowns |
| `lib/device/evCarLinkSnapshot.ts` | Persisted shape: normalise, vote, sample, prune, summarise |
| `lib/device/evCarLinkProducer.ts` | The producer: ingests cars, diffs chargers, emits events |
| `lib/device/evCarLinkWiring.ts` | Charger-view narrowing + producer construction |
| `lib/device/evCarLinkStore.ts` | Userdata-store persistence, written through |
| `lib/device/observationProducers.ts` | Builds this alongside the battery and solar producers |
| `setup/appInit/evCarLinkAccess.ts` | Builds the store on the userdata database |

## Association and eligibility

A **link** is what the probe correlates. An **association** is what PELS acts on, and it
needs two independent facts to agree:

- the user ticked this car for this charger (`ev_car_associations`, a per-charger set of
  car ids; absent or empty means the feature is off for that charger — the default);
- the probe resolved a live session pairing them.

Eligibility narrows the candidates; it never stands in for the evidence. A ticked car
plugged in at work reports exactly the same connected state as one on this charger — that
is what `ev_car_session_elsewhere` reports, and prod logged 357 of them in three days.

**The association is resolved when read, never stored on a device snapshot.** It changes on
the realtime feed within seconds of a plug edge, while snapshots are rebuilt only at :25 and
:55 and are replaced wholesale by every device re-parse — a stored copy would be absent most
of the time and up to half an hour stale after unplugging. `DeviceTransport.getAssociatedCar`
resolves it per call; the settings-UI devices composer decorates its payload with it.

**Match history is served alongside the car candidates.** The probe votes whether or not a
car is ticked, so the persisted `pairs` already record which charger each car has matched.
`ui_recommendation_cars` gives every candidate its `matchHistory` (charger id and latest
vote time per matched charger), and the UI uses it to show a match before the owner ticks the
car and gives up a working Flow-reported level. It carries no count: a session usually casts
one vote on plug-in and another on unplug. The history covers the prune window (90 days). It
is read per candidate from the probe's snapshot.

**The charge reading is served with its timestamp and is not gated on the session start.**
Cars publish `measure_battery` on change, so a session normally opens with the last pre-plug
reading and nothing new arrives until the level rises. That reading is the car's real charge.
`emitSelfStop` keeps a stricter per-session gate because it asks a different question — where
the car stopped *this time* — and banking an older percentage there would publish a
confidently wrong charge limit.

### Adoption

For a charger with a non-empty eligibility set, the associated car's battery level **is** the
charger's `stateOfCharge`, carrying `source: { kind: 'car', carId }`. Three rules follow:

- **The charger-device sources are ignored, not ranked below.** Neither a `measure_battery` on the
  charger device nor the `report_evcharger_battery_level` flow card contributes. Both are the car's
  percentage arriving by another route: an ordinary AC charger cannot know the car's battery level,
  so a battery capability on a charger device exists only where the device is the car (a Tesla
  driven as a charger) or the charger integration relays the car maker's cloud. For most chargers
  the car link and the flow card are the only possible sources. Ranking them as a fallback
  would let the level flip between two sources mid-session, and the opt-in is a clear statement
  about which one the user wants. The source is chosen at parse, so a change to the selection
  re-parses the snapshot at once; waiting for the scheduled refresh left the ignored level
  feeding boost and Smart tasks for up to half an hour.
- **The level comes from the association, not from a change notification.** The probe holds the
  car's current `measure_battery` continuously and offers it every correlation pass, so an
  associated charger always has a level. Driving it from change events instead would strand a
  charger whose car is sitting at one percentage with nothing new to say — and, because an absent
  level reads to a smart task exactly like a broken one, the task would then never admit the
  charger, so it would never charge, so the level would never change. A closed loop.
- **A session survives a restart.** The final active pair (not a provisional one) is persisted alongside the votes and restored
  as a CANDIDATE: it becomes an association again only when the charger and that car both
  independently report connected (`evCarLinkSessionResume.ts`). A restart observes no plug-in —
  the plug-in already happened — so without this a charger mid-charge would have no car until the
  next physical unplug and replug. Neither half of the test suffices alone: a car plugged in at
  work reports connected exactly like one here, and a charger reports connected whichever car is
  on it. Accepted limitation: a car swapped for another DURING the outage resumes the wrong car,
  which needs an outage long enough for one car to leave and another to arrive and self-corrects
  on the next unplug. Refusing whenever another car is also connected was considered and rejected
  — it would break the ordinary two-car, two-charger household on every restart.
- **The remaining gap is the first session PELS has never seen:** a charger it meets mid-charge
  with no persisted session reports no level until the car plugs out and back in.
- **Unplug drops the level rather than ageing it out.** With no car there is no battery to
  report, and leaving the last percentage behind would show a departed car's charge as this
  charger's. Only a car-sourced reading is ever dropped; one that arrived on the charger device is untouched.
- **An unavailable car suspends the association.** Homey may retain cached plug and battery
  capabilities while the car integration is offline, but PELS cannot stand behind that data.
  Explicit `available: false` therefore removes the car from correlation, clears the live
  association and car-sourced level, and ignores capability events until a usable device read
  returns. It does **not** manufacture a physical unplug edge or erase the persisted session:
  if both car and charger still report connected on recovery, the existing restart-resume rule
  restores the association; an affirmatively disconnected recovery ends it. A charger plug-in
  seen while every car is in an outage is kept and decided once a car is back, as when only
  some cars are out: the car brings no plug edge, so past matches decide under the same
  window deadline, and a refusal says why.

The value arrives on the realtime seam, at the point the probe already computed `wouldAdopt`,
and is dispatched as a `measure_battery` observation so the existing EV-boost plan-rebuild gate
fires exactly as it does for a report on the charger device. Nothing decays the level: the session
decides whether the charger has one, and an association is not resolved at all for a car that
reports itself disconnected (`resolveAssociatedCarSnapshot`).

The adopted level also names its car (`level.carId`; `null` for a level that arrived on the
charger device). Smart-task rate learning keys a car's kWh per percent by it, so each linked car
learns its own battery on each charger (`notes/deferred-load-objectives/README.md` § "EV rate
per car").

A car must publish **both** `ev_charging_state` and `measure_battery` to be offered in the
picker. Only the first is needed to associate; the second is required because a car that
cannot report a level has nothing to contribute to the feature the association exists for.

## Car overrides and charger default current limits

The owner can save a minimum and maximum charging current for each selected car
in the charger's Car section, and a default range in the charger's Setup.
`ev_car_current_limits` is keyed by car id; `ev_charger_current_limits` by charger
id. A saved car range follows it to other chargers and replaces the charger
default when that car is identified. Without a saved car override, including a
non-smart car with no Homey telemetry or an unmatched connection, the charger
default applies. Selection alone never identifies a car. Clearing a car's range
returns it to the charger default.

Runtime configuration resolves the current eligible association or explicit
confirmation on every read. Confirmation retains identity through a car-app
outage until the connection ends. An initially unread active policy holds charging off;
later failed reads retain its accepted range. The device owner intersects the
active range with its current-capable charger model. Manual EV presets supply
the configured phase conversion; Automatic current models supply their
integration-resolved amps. No supported level in that range means charging stays
off. A car override never widens physical capabilities. A range applies only to a
stepped charger whose levels carry current (`chargingLadderCarriesCurrent`). An
on/off charger, and a ladder of charger-published watts such as an Automatic
Zaptec, has no current to bound: the range never holds it, the charger-default
editor is not offered there, and the car editor says its range applies on other
chargers. Any other device ignores ranges, including an unreadable range.

Raw snapshots and observations remain unchanged, including current above a newly
lowered maximum. Normal meter-driven planning chooses the next command;
matching itself does not rebuild or reapply a plan. Delivery rejects a queued
command outside the range that applies now without choosing another command.
Minimum current governs active charging and never removes pausing.

## Correlation rules

**Link on plug edges only.** PELS itself commands chargers on and off, so a charger's
*charging*-state transitions are frequently PELS-caused and correlate with nothing about
the car. Connect/disconnect is a physical event both devices observe independently, which
makes it the only self-correlation-free signal available. Charging transitions are
deliberately not used as link evidence.

**Link at once; vote and persist only once both windows have closed.** The coincidence
window (20 minutes) is how far apart the two plug edges may be, which a slow car cloud
needs. It is not how long a link waits: when the car edge pairs with exactly one charger
edge and nothing contests it, the producer opens a **provisional** link straight away
(`evCarLinkProvisional.ts`, event `ev_car_link_provisional`), so the car's battery level
reaches the charger as soon as both plug edges are in. A provisional link leaves no
persisted trace: no vote, no persisted session (so it does not survive a restart), and no
self-stop evidence (the self-stop watcher sees only final links, and a provisional link
does not linger after its charger unplugs), because a rival can still withdraw it.

The decision that can not be undone still waits: the vote and the persisted session come
one full window after both the charger edge and the matched car edge, so every competing
car and charger has had time to report. The settled pairing then makes the provisional
link final (`ev_car_link_resolved`). If a rival reports inside the window and makes the
edge ambiguous, the provisional link is withdrawn (`ev_car_link_provisional_withdrawn`)
and the charger has no level again. The cost of a withdrawn link is a battery level that
served the charger for a few minutes; nothing it did is kept.
Until 2026-10-20 the link itself waited for the window too, about 20 minutes for an
immediate car report and up to 40 for a late one, which stalled every Smart task at
plug-in for a conflict that real homes almost never produce. Existing persisted-session
recovery remains separate.

**A charger's car selection narrows who can pair with it.** The owner's selection for a
charger says which cars charge there (`admitsCar` in `evCarLinkChargerView.ts`; a charger with
no selection admits every car). A car edge that fits some charger admitting that car is set
aside at the chargers that do not: neither a candidate nor a rival there (the matcher's
`admits`, applied in correlation and in the bounded-ring overflow match alike). Without this,
a two-car home whose cars are plugged in within one window of each other made every charger
ambiguous even with one car selected per charger, and neither charger got a level for the
session.

A car edge that fits **no** admitting charger is not set aside anywhere: it is still a car
plugging in where it fits. Dropping it would hand a charger that selects car A to A while car
B, selected nowhere, is the one actually on it (A plugged in somewhere else), and would let
the affinity prior pick A for an edge B explains.

Limits, by design: two cars each selected only for their own charger, plugged into each
other's chargers at the same moment, look exactly like the normal homecoming and are linked
the wrong way round; owners whose cars swap chargers select both cars on both. A plug-in
already marked ambiguous stays so when a selection is made afterwards; the next plug-in
uses it. A car not selected at a charger still matches it, votes and all, when it fits no
charger that selects it; set aside, it records no match there.

A charger edge whose fitting car edges were all set aside is explained, not unexplained, so
the affinity prior does not run on it (`setAside` in `scoreChargerEdges`). Ambiguity is
remembered only when its evidence is about to go: pruning (`ambiguitiesToRemember`), ring
overflow (`appendEvLinkHistory`), and a car becoming unavailable or leaving Homey
(`dropEvLinkCarEdges`). While the evidence is live it is recomputed each pass, which is what
lets a rival that a later charger report sets aside stop counting.

**Three outcomes, and the distinction is the point:**

- exactly one car matches a charger edge, *and* that car matches no other charger edge → a
  coincidence, worth one vote;
- two or more cars match a charger, **or** the one matching car would equally fit another
  charger → `ev_car_link_ambiguous`, **no vote** for anyone. A car is on exactly one
  charger, so an edge that fits two identifies neither;
- a car edge matches no charger edge → `ev_car_session_elsewhere`. It carries **no vote in
  either direction** — an away session is silent evidence, not counter-evidence, so it
  must never decrement the affinity prior. It is not said for a car a charger here holds
  (a confirmation whose car reported its plug-in after the window).
- a linked car's charge rises at least one point above its lowest reading since the
  charger started reading idle → `ev_car_session_elsewhere`
  (`charger_idle_while_soc_rising`), once per session. A reading taken while the charger
  still delivered never starts the rise, and an idle car's drift by a tenth is no verdict.

**Contention counts devices, not edges.** A plug that bounces (plugged, unplugged and plugged
again inside one window) gives one charger several edges of the same kind, all fitting the same
car edge. That is one charger, not several competing for the car, and several edges from one car
are likewise one candidate. Counting edges instead marked every edge of the bounce ambiguous: on
prod 2026-09-12 a one-car home's charger was plugged and unplugged several times in quick
succession, the session never linked, the charger (with its car ticked) had no battery level, and
that night's smart task sat at `objective_progress_stale` until it was abandoned. A bounce is also
one physical event, so it earns one decision. The burst is every edge of one charger joined
through shared car edges; only its latest edge, where the plug came to rest, decides, and it
decides on the whole burst's candidates. A rival car that only an earlier edge of the burst could
explain is still a rival, so the burst stays ambiguous rather than linking the other car.

Ambiguity is retained on the charger's bounded edge record, including before settlement.
It propagates across a reconnect burst and survives competing observations expiring or
being evicted from the ring. Such an edge cannot later earn a vote or use the affinity
prior merely because its rivals disappeared. Ring eviction evaluates contention first.
An old connect may still earn a historical vote, but opening a session also requires
that it is the charger's current connect; a delayed decision cannot identify a later
session after an unplug and reconnect.

**An away verdict waits two windows, not one.** A charger edge that could still explain a
car edge at time T lies within [T−W, T+W], and the latest of those does not itself settle
until (T+W)+W. Reporting at one window would call an away session on a pair that links
moments later, purely from ordinary event-ordering jitter.

**The affinity prior only breaks ties.** A live coincidence always wins. The persisted map
is consulted only when a charger's connect edge matched no car edge **at all** — never for an
*ambiguous* edge, whose live candidates the matcher deliberately refused to choose between;
letting history pick one there would emit a confident link contradicting the ambiguity — its update was
missed, or its first observation after a restart was already connected — and then only when
exactly one candidate has cleared the vote threshold *and* every other candidate has zero.
A prior that merely leads is not enough, so a second household car can never inherit the
first car's history.

**Past matches never link a car whose connection reached PELS after the window.** The
prior's winner must have first reported connected, in its current connection, by the
charger's connection time plus the coincidence window (owner, 2026-10-25: it could have
plugged in anywhere meanwhile). The roster stamps when that report arrived, not the
capability's own timestamp, so a car that first appears already connected, for example
after an outage, is held to the same deadline as one that reports a plug-in, and a late
retry pass changes nothing. A late car still counts as a rival, since it may be the car
on this charger. For a charger PELS found already plugged in when it started, the window
counts from that start, so a car whose first readable report comes more than 20 minutes
after PELS started is not linked through past matches either. An established session
still resumes after a restart, and the owner can confirm the car by hand.

**An older observation never rolls a car's state backward, and an unreadable one never
overwrites.** A device fetch can start before a realtime update and land after it, so a
fetched payload may be staler than what is already held. Applying it would manufacture a
disconnect edge and then a reconnect edge from the next fresh update — two phantom plug
events and a corrupted vote (`lib/device/AGENTS.md`). Two rules follow:

- Plug state and charge are timestamped **independently**, from their own capability
  `lastUpdated`. Gating both on the plug timestamp would let an older fetched charge value
  through for the whole of a session, since the plug state does not change while charging.
- An absent or malformed capability is an **absent observation**, not a new value: the read is
  skipped and the previous value kept. Storing `undefined` would erase the last trusted plug
  state, and the next genuine transition would then be compared against it and yield no edge —
  the session could neither link nor clear.
- **No unknown crosses the boundary at all.** A car that has never reported a readable plug
  state holds no observation and is never correlated, though the targeted refresh keeps
  requesting it;
  resolved observations carry a required `EvChargingState`, and absent charge/power are omitted
  rather than nulled. The correlation domain takes only resolved values, so there is no
  "unknown" arm anywhere downstream to get wrong — and no fabricated `0 W`, which would read as
  idle and manufacture a self-stop.
- An explicit device outage is stronger than cached capabilities: `available: false` is resolved
  at the payload boundary to an unavailable-car result, and the cached plug state and battery
  level do not enter the correlation domain.

A car read that reaches the probe dates its plug state and battery level: the device-read
contract ignores a read whose model value carries no `lastUpdated`. Arrival time stands in
for a stamp more than a minute in the future, and for a capability the car does not
declare, whose value is absent too.

**A full refresh is authoritative on membership.** A car removed from Homey is dropped, so the
affinity fallback cannot resolve a live session to a device that no longer exists and its id
stops being re-requested. A targeted read re-reads every tracked car by id and drops one it
keeps missing only on the snapshot's own grace: enough misses and five minutes
(`advanceTargetedMiss`). Each tracked car is in exactly one state (`evCarLinkRoster.ts`):
observed, or reported with no observation because it is in an outage (marked unavailable, and
no plug state has read since) or has never read. So it is requested once per read and misses
count once.

**A car is linked to at most one charger.** A missed disconnect would otherwise leave the
old charger's link in place while the car links to a new one — charge readings credited
twice and self-stop reported against a charger the car has left. Committing a link clears
any other link held for the same car.

**A session is never created for a currently-unplugged charger.** Edges are matched only
after they settle, so a short session's connect edge can be processed *after* its
disconnect already cleared the session. Without that guard the link would be resurrected
for an unplugged car and later charge readings attributed to it.

**Self-stop** is the car stopping of its own accord, and it is banked as evidence of the car's
charge limit, so it must be the car's and nobody else's. It requires all of
(`classifyEvCarSelfStop`):

- the charger **delivered in this session** (drew above the idle threshold on some pass since
  the session began) and now draws at most the idle threshold — a charger that never
  delivered did not stop, it never started;
- **PELS did not tell it to stop**, from three minutes before the last delivery reading was
  taken until now. The transport records every switch-off and every step to an off step PELS
  requests (`noteStopCommand`), whatever reaches the SDK; a PELS pause reads exactly like a
  car stop from the car's side, which reports both as connected-but-not-charging. The window
  is anchored on when the reading was TAKEN, not on the pass that saw it: with a delayed power
  report (the 5-minute device poll with the live feed down, or power reported by a Flow) passes
  keep seeing the old draw after the pause. Whether that delivery belongs to this session is
  decided from the pass, because a steady draw is not re-reported;
- **nobody else switched it off**: a charger that still reads connected with its observed
  switch off supplies no self-stop evidence unless its integration positively observed
  charge completion. Otherwise an owner's "car at 80 % → charger off" Flow would bank
  80 % every session. The Easee adapter resolves its `Completed` mode as connected and
  supplies completion evidence separately from the switch. A legacy `plugged_out` report
  remains exempt for integrations whose reported state does not distinguish completion
  from a physical unplug;
- the charger is **not holding the session paused** (`plugged_in_paused`), where PELS's own
  0 A pause and a charger-app schedule both land;
- the car reports connected-but-not-charging, continuously for the dwell window (2 min).

An unreadable power measurement is not evidence of idleness, and neither history survives a
restart, so no stop counts until delivery is seen again.

The charging activity bit alone is **not** a self-stop verdict. An Easee switched on by
PELS can read "on" through its roughly five-minute resume hold-off with nothing flowing,
while its `Completed` mode reports an off switch after the car stopped requesting charge.
Positive completion evidence admits the latter without inventing an on switch; prior
delivery, the car's stop, the dwell, and the exclusion of PELS stop commands still apply.

**A charger whose reported state does not distinguish completion from an unplug** can tear
the link down before the car has reported anything. The watcher keeps
such a link only to see that stop through. A physical unplug reads the same on the charger, and
a car app can lag in reporting it, so a stop on a lingering link is banked only once the car
has stayed connected for 10 minutes after the charger let go. The link goes the moment the car
disconnects or links to another charger, and after 17 minutes (the confirm window, one device
poll and the dwell). An Easee with a declared `charger_status` resolves `Completed` as
connected at its adapter boundary, so ordinary completion preserves the association and
battery session without entering this lingering path. A genuine disconnect from either
endpoint still ends the association; it does not wait for both devices to agree.

**The charge limit** (`resolveEvCarChargeLimit`) is the lowest of the newest three banked
stops (or two, while only two exist), once every one of them lies within 2 percentage points.
The lowest, because a smart task reports the car's limit as the cause of a shortfall (it never
caps the task's target): a car that stops a point either side of its setting must reach its own
limit every time.
Judging only the newest stops is what lets a changed limit be relearned instead of outvoted.
A car seen charging past its qualified limit + 1 on this charger, having been at or below it
earlier in the same session, disproves it: its samples are dropped
(`ev_car_observed_limit_disproven`) and the limit is learned again. A car that merely arrives
above its limit (fast-charged on a trip) proves nothing.

The persisted shape is version 2.

## Location evidence

Some car apps say where the car is. Their adapters project it onto three PELS-owned
capabilities on the car device (`carPresence.ts`), each validated on its own at the read
contract:

| App | Reads | Projected onto |
|---|---|---|
| Polestar (`vehicle`) | `measure_polestarAtHome` | `pels_car_at_home` |
| Audi (`audi-ev`, `audi-hybrid`) | `is_home` | `pels_car_at_home` |
| Hyundai, Kia (`car`) | `latitude`, `longitude` | `pels_car_latitude`, `pels_car_longitude` |
| Volvo Cars (`cvehicle`) | `location_latitude`, `location_longitude` | `pels_car_latitude`, `pels_car_longitude` |
| Škoda (`car`) | `vehicle_latitude`, `vehicle_longitude` | `pels_car_latitude`, `pels_car_longitude` |
| Tessie (`car`) | `measure_latitude`, `measure_longitude` | `pels_car_latitude`, `pels_car_longitude` |
| MyNissan (`ev`) | `car_at_home` | `pels_car_at_home` |
| Mercedes-Benz (`mercedes-vehicle`) | `measure_latitude`, `measure_longitude` | `pels_car_latitude`, `pels_car_longitude` |

The Tesla app's Car device carries no position; its Location & navigation device with the
same vehicle id does. The Tesla charging session already retains that device, so it answers
for the car (`DeviceAdapterSession.carPresence`), and the producer asks at decision time.

A car is **home** or **away**, or its location is unknown (`evCarLinkLocation.ts`). The
at-home flag decides first. Otherwise a coordinate pair within 100 m of the hub's location
is home and anything farther is away; a position of exactly 0, 0 is no fix. Without the
hub's location, coordinates say nothing. Then an integration companion (the Tesla Location
device) decides. Each capability keeps its newest report, dated per capability, and none
ages out: a parked car's position does not change, so Homey keeps the date it arrived with.
A live report that repeats the held value still moves its date forward, so a delayed full
read that started earlier cannot roll the value back.

**Location only adds a link (owner, 2026-12-06).** A car reported away is never left out:
its plug edges stay candidates and rivals, past matches still weigh it, and no link ends
because it turns away. A car app's home need not be this Homey's (a cabin, a shared garage,
a hub pinned at the street), so an away report must not block a match plug-in timing makes.

**Ruling in.** When every other rule leaves a charger without a car (any refusal but
`no_connected_car`), it takes the one plugged-in car at home, with `source: 'location'`.
A charger still plugged in with no car and no confirmation once its connection's window
has closed is asked again on every pass, whatever became of its plug-in: ambiguous, set
aside for another charger, expired, or found plugged in at start. A car that reports home
late still links, and the timeout is still said once. It links when all of these hold:

- it is the only plugged-in car not held by a final link at another plugged-in charger; any
  other could be the car on this charger, whatever its app reports;
- the charger admits the car, and no other charger holds it, provisionally or confirmed;
- no other plugged-in charger that admits the car is waiting for one, since the car could be
  on that one.

A link on location earns no vote: where the car is says nothing about which charger it uses.
It is persisted like a link from past matches, so a restart can resume it.

## Known limits (read these before trusting a log)

- **`plugged_in` is lossy.** The Polestar app reports both a finished and an idle charge
  as `plugged_in`, and a scheduled or smart-charging hold as `plugged_in_paused`. So `car_not_charging` genuinely cannot distinguish "finished at the
  car's limit" from "idle" from "charging fault". That is why the sub-reason is named
  vaguely and why `stopSocPct` carries the real signal.
- **Polling loses event timing.** Car capability values arrive at realtime cadence via
  per-device `homey:device:<id>` subscriptions. The targeted snapshot refresh also re-reads
  known car ids, so a feed outage is not a blackout — the SDK-boundary e2e drives that path
  exclusively — but car reads run every five minutes. On that path both sides' edges get stamped in
  the same refresh tick, so "coincidence" degrades to "same refresh", which is much weaker
  evidence. Treat links formed during a feed outage with suspicion.

  This is also why the probe observes **after** the snapshot commit rather than alongside
  the battery/solar producers: it resolves charger state from the committed snapshot, and
  observing pre-parse would pair a car transition read in one refresh against charger state
  from the previous one, distorting the observed delay and potentially introducing
  competing candidates that did not belong to that refresh.
- **The first session after a restart contributes no connect edge.** A first observation is
  not a plug event; treating it as one would hand out a vote on every boot. Its disconnect
  edge still counts. The persisted-session resume above is what recovers the ASSOCIATION across
  a restart; it deliberately earns no vote, because no plug coincidence was observed.
- **One stop proves nothing.** `summarizeEvCarObservedLimit` returns `null` below two
  samples and always reports spread alongside the median, and `resolveEvCarChargeLimit`
  qualifies a limit only from agreeing recent stops. A tight cluster is a charge limit; a
  wide spread is just a user unplugging at varying levels.

## Bounds

Homey's RSS ceiling is 160 MB with roughly 30 MB of headroom, so every structure that could
grow with time or traffic is capped: ≤20 edges per side, ≤20 stop samples per car, ≤200
dedupe keys, and pairs pruned at 90 days. The persisted stop-sample table additionally caps
at 8 cars (`EV_CAR_LINK_MAX_TRACKED_CARS`).

Pruning runs **on load**, not on a timer: pair records only accumulate through device churn
across restarts, so boot is exactly when stale ones appear and the cheapest moment to drop
them.

The producer's in-memory observation map is deliberately **not** capped: it holds one small
entry per `car` or `vehicle` device present in the home, which is a fixed, user-controlled number
rather than something that grows over time. Capping it would silently make a legitimate car
invisible, which is worse than the handful of bytes it costs.

## Regression scenarios

The SDK-boundary coverage is in `test/e2e/evCarLinkSdkE2E.test.ts`. Check
one car and one charger, one car and two chargers, and two cars and one
charger. Coincident edges may resolve an unambiguous pair. Ambiguous edges
must produce no vote, even with an existing affinity prior.

For observed charge limits, drive distinct charge episodes. Resuming between
stops clears the per-charger report flag and lets the next stop count. During
the stop dwell the charger must report idle power. A fixture that calculates
power from session state can overwrite a one-off 0 W write before the
classifier sees a stop.

Both `pairs[...].votes` and `cars[...].stopSocPct` live in the userdata
store (`ev_car_link_state` table, one JSON row per family). The raw sample
array is available there.

## Known evidence limits

For a charger with no ticked car — every install by default — the gaps below cost EVIDENCE
QUALITY only. For a charger the user HAS configured they now cost correct PELS behaviour: a
mis-resolved link puts another car's charge on the charger, and a missing one leaves it with no
charge at all, which EV boost and smart-task progress both read. Read the logs with these in
mind:

- **A car can be invisible rather than mis-read.** A car that has never reported a readable plug
  state, or whose app reports it unavailable, is requested on every targeted refresh but takes no
  part in correlation until a plug state reads. "No events for that car" therefore does not mean
  "detection failed": check the car was observed at all.
- **Coincidence quality depends on the live feed.** With it, edges are timestamped when they
  happened. Without it, both sides land in the same :25/:55 refresh tick and "coincidence"
  degrades to "same refresh" — much weaker. Links formed during a feed outage deserve suspicion.
- **`plugged_in` is lossy on the car side**, so `car_not_charging` cannot distinguish "finished at
  the car's limit" from "idle" from "charging fault". The `stopSocPct` cluster is the real signal.
- **Absent is never zero.** Unknown power, charge, and plug state are omitted rather than
  defaulted, so a missing field means "not observed", not "observed as nothing".

## Reviewing a production log

Check these events in the structured PELS log:

1. `ev_car_link_resolved` — did it pick the right pair, and after how many sessions?
   `source: 'coincidence'` is strong; `affinity_prior` means it fell back to history;
   `location` means it was the one plugged-in car at home.
2. `ev_car_link_ambiguous` — should be absent in a one-car home. Its presence means two
   devices are edging together and the probe is right to refuse. One device edging several
   times (a bouncing plug) is not a contest and must not produce it.
3. `ev_car_session_elsewhere` — should appear when charging away from home, and should
   *not* appear for home sessions.
4. `ev_car_self_stopped` — does `stoppedAtSocPct` cluster? Compare `chargeLimitPct` (present
   once the stops qualify) against the limit actually set in the car; `chargerState` says how
   the charger read the stop (`plugged_out` for an Easee ending the session).
   `ev_car_observed_limit_disproven` should be rare: it means agreeing stops were not the
   limit.
   A car that never started after its charger offered current is a different
   report, from a watch that needs no link: `ev_no_draw_after_start` with the
   charger's and car's driver ids and `idleBeforeOfferMs`, how long the car had
   been idle in that connection, then `ev_no_draw_ended` with the outcome.

## Out of scope for this slice

- Completing a smart task on `ev_car_self_stopped` itself. A car at its own limit,
  configured or inferred, never meets a task: it reads Device idle. A self-stop below a
  limit explains non-delivery. Only a configured car limit sizes a task.
- Directly changing smart-task accounting from the self-stop producer. It lives in
  `lib/device` and publishes device evidence through its port. The task owner combines
  that with generic claimed delivery, applied control and draw observations; confirmed
  non-delivery can release reservations without changing the requested target.

## Explicit confirmation for this connection

The charger page's **Confirm connected car** action and the Flow action
**Associate [car] with [charger] for this connection** use the same device owner.
The car must already be selected for that charger, both must be available, and
another charger must not hold the car. A confirmation uses accepted battery
telemetry even when the car app still reports unplugged; it never fabricates a
plug report or a correlation vote. Without a battery reading, the association
exists but a percentage Smart task still needs that reading.

Confirmation overrides automatic matching for this connection. The charger page
hides the confirmation button for the matched car until the match ends. The Flow
action can still make a provisional automatic link final immediately. Later rival
evidence cannot withdraw a confirmed link.
A provisional link on another charger also prevents confirming that car here. Repeating the
same confirmation is idempotent; explicitly choosing another selected car
replaces it. Charger unplug, removal from Homey, or deselection ends it. A car
disconnect transition ends it only when the charger no longer reads connected:
some car apps report unplugged whenever charging stops, so while the charger
still reads plugged in, PELS keeps the confirmation for that plug-in. A cached
unplugged car reading does not end it either. Car unavailability suspends the live association and battery level while
preserving the confirmed identity for recovery. It does not restart the
identification timeout. The charger page says `Car app unavailable`.
**Clear confirmation** removes the explicit identification and its battery
reading for this connection without changing the selected cars. Automatic
matching remains enabled, and a connected unidentified charger starts a new wait. Confirmations persist across restart;
unknown inventory at startup cannot disprove a session.

**Confirm at every plug-in** is the same confirmation, made by PELS for the
owner (`assumedCarId` in a charger's `ev_car_associations` entry, kept only
while that car is the charger's sole selected car). It is for a car whose app
reports its plug-in late or not at all: past matches never link a car that
reported after the window (owner, 2026-10-25), and that rule stands, because
here the owner, not PELS, says which car it is. On each plug-in the probe saw,
while the charger waits for a car, the device owner confirms the standing car
through the confirm path (`lib/device/transport/standingCarConfirmations.ts`,
event `ev_car_link_assumed`), so the wait never starts and no timeout report is
sent. A car PELS cannot read at the plug-in, or one another charger still
holds because its unplug has not been reported, is confirmed once that
clears, without a rejected attempt on every pass. An attempt that is rejected
anyway is reported as a manual one is, once, and leaves the plug-in to the
owner. Each plug-in is settled once: after the owner clears the confirmation
or confirms another car, that plug-in stays theirs, and the next plug-in
confirms the standing car again. A charger found plugged in when PELS started
is left alone: a confirmed session resumes by itself, and a cleared one stays
cleared.

**No car matched to [charger] after [minutes]** accepts 1–60 minutes independently
of the automatic coincidence window. Start with one minute for a mobile
confirmation Flow. The thirty-second heartbeat emits elapsed-time crossings;
each configured threshold fires once per continuous waiting episode. A charger
outage retains elapsed progress and pauses notifications until it is available again. Matching
or unplug ends the episode, and an unresolved connection starts a fresh wait
after restart. The condition **[Charger] is waiting to match a car** checks current
state. The trigger provides a readable charger-name token.

A Yes response can run the association action directly; No requires no action.
There are no opaque session tokens. A delayed response applies to the connection
active when the action runs. Confirmation publishes the car battery observation;
normal meter-driven planning consumes it on the next meter reading.

## What a problem report can see

Every report includes the car settings and live links of the chargers in its
home, including which chargers select each car and which charger has a standing
car. It shows the selections matching is using, whether the saved settings
could be read, and any saved choices that differ from those in use. The current
link state has its age when known, the associated car, and the charger's current
identification state and confirmation offer.

Every probe event goes to the structured log and to the device journal
(`lib/ports/deviceJournal.ts`, stored by `lib/diagnostics/deviceEventStore.ts`), except the
battery-level shadow that repeats with every percent and a failing waiting trigger that
repeats every minute. Homey attaches only the last 100 log lines to a report, so a link
missed hours before the report is explained only by what the journal kept
(`notes/support-reports.md`). A charger's report includes the events of the cars that may
pair with it: its selected cars, or every tracked car when it selects none. The events
written for it:

- `ev_car_link_plug_edge`: a charger or car reported a plug-in or unplug. A car's event
  carries its device's own timestamp for the plug state beside the time PELS received
  it, which shows a car app reporting late.
- `ev_car_link_provisional_withdrawn` / `ev_car_link_ambiguous`: the timing window
  and the reports that contested the match, with the time between PELS receiving
  their plug events.
  A withdrawal can also record a pairing that moved or became unsupported.
- `ev_car_link_waiting_started` / `ev_car_link_waiting_ended`: a charger with selected
  cars is plugged in with no car, with each selected car's state, its last report and
  its past matches; and why the wait ended (`linked`, `confirmed`, `unplugged`,
  `selection_cleared`, `charger_removed`, `plug_state_unknown`).
- `ev_car_link_unmatched`: the timeout, said once per plug-in. The charger's window
  closed with no car plug-in to pair, or with PELS having found the charger already
  plugged in at start, and past matches did not decide. A charger found plugged in at
  start is retried on every pass until its window closes, counted from when PELS
  started, so a car recovering from an outage while another reads can still link. While
  its saved session's car is still unobserved, it waits for that car so the resume can
  take it back, and a pass that misses the charger does not drop it. It lists the cars
  that may pair with the charger plus every plugged-in car the decision weighed, and the
  reason: from `decideLinkForCharger`, no candidate car plugged in, not enough past
  matches, more than one car with them, or a rival with some; from the producer after
  it, the one car confirmed on another charger, or a car past matches picked that first
  reported connected after the window (`car_reported_too_late`). A car a final link
  at another charger still reporting plugged in holds, a resumed session included, is
  accounted for there and never weighed, as a pick or as a rival; when that leaves no
  plugged-in car, the reason is `car_linked_elsewhere`. A provisional hold elsewhere
  keeps the car a rival, since a late report can withdraw that pairing, but past
  matches never pick it (`car_linked_elsewhere` too).
  `explained_at_another_charger` covers a plug-in whose only fitting car plug-ins belong
  to a charger that selected those cars. It includes the timing of the reports that
  explained the plug-in. A device card says the car could not be
  identified once the window from the charger's current connection has closed, whether
  the plug-in went unmatched, matched two cars or lost its link.
- `ev_car_link_late_car_report`: a car that may pair with the charger reported a
  plug-in after the window closed, while the charger was still plugged in with no car.
  Neither plug-in timing nor past matches pair it: it could have plugged in anywhere
  meanwhile (owner, 2026-10-25), so only the owner's confirmation links it. On 2026-10-24
  a Polestar's app reported its plug-in 12 h 35 min after the charger did.

When the owner turned on reports on specific events, `ev_car_link_unmatched` also sends a
report about the charger a few minutes later (`notes/support-reports.md`), except for
`car_linked_elsewhere` and `explained_at_another_charger`: every car the charger could
have is then at another charger, so the car on it has no
Homey app and a report cannot help identify it.

Connection times say how they were seen: `plug_in`, or `already_plugged_in_at_start`
when the charger was plugged in when PELS started, so the time is the start, not the
plug-in, and a lateness measured from it is too short.

## Waking a car

A car that does not answer a start PELS sent can be woken through its own app's
Flow action card. The parts:

- `EvNoDrawWatch.unansweredPelsStarts` (`lib/device/evNoDrawWatch.ts`) names the
  starts: the offer is reported unanswered, PELS's latest command in this
  connection was to charge, and the finally linked car is neither at its known
  charge limit nor reporting a finished session.
- `CarWakeHost` (`lib/device/carWakeHost.ts`) keeps those whose car Homey reports
  available and whose adapter names a wake card (`carWakeAction`), and only with a
  Homey API key saved. It runs the card on the shared key (`HomeyActionAccess`).
- `CarWakeExecutor` (`lib/executor/carWakeExecutor.ts`) owns the budget and sends
  the `car_wake` command through the actuator: two wakes, ten minutes apart, for
  each stretch without charging. A stretch ends when the car draws power or is
  unplugged, not when PELS pauses the charger, so a full car PELS cannot
  recognise is woken twice at most. A wake that fails is spent. Nothing is sent in
  simulation.

| App | Card |
|---|---|
| Tesla Car & Energy | `car_wake_up`, without waiting for the car |
| Tessie | `wake` |
| Stellantis Vehicles | `wakeup_mycitroen`, `wakeup_myds`, `wakeup_myopel`, `wakeup_mypeugeot` (the app allows 6 per 20 minutes) |

Events: `ev_car_wake_requested`, `ev_car_wake_unavailable` (the app lists no such
card) and `ev_car_wake_failed`, each with the attempt number. Whether a wake
helped is the `reason` of the `ev_no_draw_ended` that follows.
