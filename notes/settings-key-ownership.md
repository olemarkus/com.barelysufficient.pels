# One settings key, one reader/writer

**Every persisted settings key has exactly one module that knows what its bytes
mean.**

This note governs keys **both sides read**. A key only the runtime reads belongs
wholly to its `lib/` module, which reads it through a `SettingsPort` handed over
by `setup/` — see `setup/AGENTS.md` § "No domain logic". Either way the wiring
layer never reads a key itself. That module owns the read policy (how a malformed or partial value is
interpreted) and the write policy (what may be persisted at all). Callers own
their transport and nothing else.

Owners of keys read by both sides live in `packages/shared-domain/src/settings/`:
the Node runtime reads through `homey.settings`, and the browser settings UI
reads the same bytes over the Homey API bridge. The shared interpretation must
execute in both environments. Browser compatibility or reuse by several backend
modules alone does not qualify code for shared-domain, nor does a possible future
UI reader. A runtime-only key stays with its owning `lib/` module; a UI-only key
stays with its browser consumer. This placement is an ownership review decision,
not something the dependency checks establish (see `docs/architecture.md`
§ "Shared-domain ownership").

## What the owner does and does not hold

**Holds** — the value's type; the read policy applied to a raw `unknown`; the
write policy, as a predicate or an assertion.

**Does not hold** — the transport (`settings.get`/`set` vs the async bridge), or
the meaning of *absence*. Absence stays with the caller because the two sides
genuinely differ: the runtime can cross-check `getKeys()` to tell "never
written" from "read failed", and the settings UI cannot. An owner that tried to
answer absence would have to be told the answer anyway.

## Why

`mode_device_targets` is the worked example, and the reason this note exists.
Fifteen files read or wrote that one key, each bringing its own parser — and the
two sides had drifted into **opposite policies for the same bytes**:

| | malformed mode value, e.g. `{ "Home": {...}, "Away": null }` |
|---|---|
| runtime `parseModeDeviceTargets` | coerce `Away` to `{}`, keep the key, carry on |
| settings UI `parseModeNumberMap` | reject the entire catalog, raise "Mode catalog unavailable" |

Nobody chose that. It is what a shared key does when each caller writes its own
parser, and it is invisible until a malformed value actually appears — at which
point the runtime quietly repairs and the UI refuses to load. Neither side is
wrong on its own; there simply was no one place where the question was answered.

## The policies, and the asymmetry between them

Read and write are deliberately not the same test. The reader tolerates what the
writer refuses:

- **Read: sanitize and keep.** A malformed mode value becomes an empty mode
  rather than dropping the key or failing the read. Dropping the key silently
  deletes a mode the owner configured; failing the read stops the pass that
  fills missing targets, and a device with no target is one PELS can shed with
  nothing to restore it to (`notes/temperature-ownership.md`).
- **Write: refuse anything the reader would have to repair.** The store may
  already hold a malformed catalog — written by an older build, by `homey api`,
  or by a partial write — so the reader has no choice. A writer is choosing the
  bytes and has no such excuse.

The asymmetry is the point: tolerate what you are handed, never be the source of
it. With every write path behind the owner, a malformed catalog can only enter
from outside PELS.

Main's `main_power_control_mode` is runtime-owned by `lib/app/mainControlMode.ts`.
The homes API exposes the selected mode and generation. Its save operation compares
that generation, then persists the new selection and generation in one write.
An unwritten key preserves metered control. A listed unreadable value suspends
Main control. Meter discovery and loss leave the selection in place.

## Applying it

- Adding a settings key: give it an owner module before it has two callers.
- Touching a key with scattered parsing: move the meaning into an owner first,
  then migrate the callers, rather than adding one more local parser.
- A caller that needs to know how the bytes are shaped is a caller that should be
  asking the owner.

Keys with owners so far include `mode_aliases`, `mode_device_targets`, `pv_forecast_source`,
`ev_charge_target_settings`,
`homey_price_formula`, `price_scheme` + `powerhour_device_id`, `web_app_cloud_host`, `web_push_subscriptions`,
`daily_diagnostics_report`, `event_diagnostics_reports`, `alerts_timeline` (runtime-owned, below), `device_start_policies`
(`deviceStartPolicy.ts`), `device_phase_connections` (`devicePhaseConnections.ts`, read by
`lib/device/deviceControlSettings.ts` and resolved in `lib/phaseFootprint/`), `main_fuse_phase_capabilities` and `main_fuse_phase_meter_device_id` (`mainFusePhaseSource.ts`, read by
`lib/power/mainFusePhaseSource.ts`), `main_fuse_phase_peaks` (runtime-owned, `lib/power/phasePeakLog.ts`, validated
on read), `hard_cap_shortfalls` (runtime-owned, Main home only, `lib/power/hardCapShortfallLog.ts`,
validated on read), `device_phase_learning`
(runtime-owned, validated entry by entry by `parsePhaseLearning` in `lib/phaseFootprint/phaseFootprintLearner.ts`,
written only by that learner through setup's wiring; the settings UI does not write it), `ev_car_associations` (`evCarAssociations.ts`; a charger's entry may carry the standing `assumedCarId`, kept only while it is the sole selected car),
`export_price_source` (`exportPriceSource.ts`; a new install in the Netherlands has it
written to `homey_energy`, with `export_price_enabled` on, once by
`lib/price/exportPriceMarketDefault.ts`), `overshoot_behaviors`
(`shedBehaviors.ts`), and the daily-budget option and switch keys
(`dailyBudgetSettings.ts`), all in `packages/shared-domain/src/settings/`, plus
the keys covered below.
`capacity_follow_month_peak` (home-scopable) belongs to
`packages/shared-domain/src/settings/capacityFollowMonthPeak.ts`: a boolean is the
owner's choice, anything else is malformed, and only a boolean is written. The runtime
reads it with the capacity block (`lib/power/capacitySettingsStore.ts`), which owns
absence: never written is off, and a malformed read carries the last accepted value,
which starts as off in every home, so it never makes the block unavailable. Its
effect is resolved by `lib/power/heldCapacityLimit.ts`, including the expiry used
by Smart Task and battery planning.
The month peak it follows includes a meter's own reported peak, which is held in memory
(`lib/power/meterMonthlyPeak.ts`) and has no settings key.
The settings UI's switch (Main form and meter-area editor) writes it, and a new install
in Belgium has it written on once (`lib/power/capacityMarketDefault.ts`), which also
writes Main's `capacity_period_minutes` to 15 when the owner has not written it.
`capacity_tariff` is the Main home's peak-hours target policy, parsed by
`packages/shared-domain/src/settings/capacityTariff.ts`. The settings UI writes
none or the peak-hours target; never written means none. The capacity settings
store retains an accepted target on a malformed read and resolves hourly control
when the chosen Swedish tariff permits the policy, without changing the ordinary
target or the saved period and month-peak switch. It names no tariff, so choosing another tariff leaves it
as it is; only a switch away from the Swedish source writes none. `sweden_tariff` is the company
organisation number and tariff name written by the price settings UI, and by the tariff owner when a
renamed tariff replaces the saved one (a company-only
choice is incomplete and prices like no tariff), or `false` when the owner turned the grid
tariff off. Absent and `false` both price from spot, VAT and supplier markup alone. Its reader lives in `packages/shared-domain/src/settings/swedenPrice.ts`.
When a saved `price_scheme` names another source, the tariff owner removes the
selection and its persisted catalogue. With no saved `price_scheme` the tariff
stands: the Swedish form does not save the source the home already prices on.
`capacity_tariff_catalogue_cache` belongs only to `lib/tariff/gridTariffOwner.ts`.
It restores identity-scoped energy and power calendar data and records the time of
the last accepted catalogue fetch. The owner reuses fresh data on restart within
the six-hour refresh interval. It clears the cache when the owner clears the
selection, and saves a removal marker when the directory confirms a company has
been removed.
The browser requests company/tariff options explicitly through `/ui_power`.



`power_history_recovery_request` is the browser's explicit UUID-only command to
the power-history recovery owner. The owner reads the selected Main meter's
hourly Insights history, fills only missing hours of completed days through the
tracker persistence owner, and publishes its outcome on `/ui_power`. Requests
are consumed and never replayed at startup. Existing readings and unreliable
periods remain in place; recovered aggregate meter totals have no device split.

`appliance_settings` maps an appliance's device ID to its settings (whether
PELS starts its program, the default ready-by time of day, whether PELS
may pause it, and an optional `maximumW`, the Maximum power in whole watts
PELS makes room for before it starts or resumes the program, absent until
the owner sets it; fields an earlier version wrote read as absent). It belongs to
`packages/shared-domain/src/settings/applianceSettings.ts`: a bad field reads
as its default, and a write the reader would have to repair is refused. The
appliance owner (`lib/appliance/applianceController.ts`) keeps the last map it
could read, so a failed read never looks like every appliance switched off,
and a write runs its tick at once.
`appliance_sessions` is runtime-owned by
`lib/appliance/applianceSessionStore.ts`: each appliance's session (an armed
run without its plan, which each tick chooses again), the remote-start offer
it consumed, the hour of the last pause PELS sent it, whether the program in
progress is left to the owner, and the longest program it has seen run to its
end of cycle. Every field is required: an entry missing one, or holding one
PELS cannot read, blocks only that appliance; a malformed key blocks every
appliance until it is rewritten. See [appliance programs](appliance-programs.md).

`norway_capacity_choice_request` is the browser's explicit apply/cancel request,
with its type and parser in `packages/shared-domain/src/settings/norwayCapacityChoice.ts`.
The power owner rechecks the current advice before accepting it.
`norway_capacity_choice_state` is runtime-owned by `lib/power/norwayCapacityChoice.ts`;
it holds the accepted monthly Hard cap, the safety margin it was accepted with,
and the last request outcome. The margin reserves planning room below the Hard cap; it is never added to the
remaining-month hourly cap. Editing the margin invalidates the choice. The browser reads
resolved state through the power payload and never writes that key. The normal
`capacity_limit_kw` stays unchanged, and month expiry is resolved at each operational
or planned-period read.

`price_optimization_settings` has one shared parser for device entries, legacy defaults,
and provenance in `packages/shared-domain/src/settings/priceOptimization.ts`.
The same owner defines the adjustment range and stored sign. The runtime and settings
UI retain their accepted map when that parser reports an unavailable read.
`device_power_sources` holds explicit generic setup selections, keyed by device
ID. A socket ID chooses another device's live watts. An entry with value
`null` chooses the device's own reading. The settings UI writes the map, and
`DeviceControlSettings` validates and retains its accepted generation.
`ExternalDevicePower` resolves socket eligibility and links observations.
See [external device power](state-management/external-device-power.md).

`device_temperature_sources` maps a device ID to the ID of the room sensor PELS
runs that on/off device on as a thermostat. One sensor may serve several
devices; a device with a sensor is never itself a sensor. The settings UI writes
the map and `DeviceControlSettings` retains its accepted generation.
`ExternalTemperatureSensors` (device transport) presents the device as a
thermostat and switches its relay. The thermostat's own on/off and target are
runtime state in the userdata database (`virtualThermostatStore.ts`), not
settings. See [external temperature sensors](state-management/external-temperature-sensors.md).

`device_power_history_import` carries an explicit request and its correlated
result for importing recent running power from an assigned socket. The
device power history importer consumes live requests and publishes the result.
A request persisted from an earlier run is not replayed.

`device_binary_switches` belongs to DeviceControlSettings. It maps a Homey device
ID to the user's selected Homey on/off capability ID. Removing an entry restores
the device's default binary control. Device transport validates the exact
capability against the accepted read and relates plan intents and write
confirmations to the current binding generation.

`last_resort_devices` is the device-control owner's map of device IDs to positive maximum watts. The Settings UI writes it from device setup. It grants a managed unmetered relay last-resort control and supplies the restore reservation, never measured equipment draw. Adding or removing the setting advances the switch binding revision, so stale commands and OFF ownership cannot survive it. A new maximum keeps the binding and PELS's own OFF; transport refuses a command that carries the old maximum.

`last_resort_external_off_migrated` belongs to the external-off settings owner.
It marks the one-time opt-in and per-device hold migration for existing
last-resort relays. Accepted ON observations clear the seeded holds through the
ordinary external-off sweep. The migration never reads `last_resort_devices`
itself: it takes the configured relays from DeviceControlSettings
(`readConfiguredLastResortDevices`), so a malformed write cannot hide relays the
owner still holds, and it waits while that owner has accepted no read yet.

The four device setup maps (`device_power_sources`, `last_resort_devices`,
`device_binary_switches`, `device_temperature_sources`) keep the entry of a
device missing from Homey's full device list, as every per-device key does (see
"Clearing a device's data"). Its metering socket is free at once: DeviceControlSettings
does not count the missing device as the socket's user, and saving the socket
for another device drops the kept entry. An entry whose socket is missing stays,
so its device keeps showing the saved choice as unavailable.

`capacity_priorities` belongs to `packages/shared-domain/src/settings/modePriorities.ts`.
Its reader rejects an invalid catalog and retains the last good preferences.
`ModePriorityCatalog` keeps those preferences private and publishes complete orders
for every known device and mode, including new devices and target-only modes.
Consumers receive numeric priorities; they do not distinguish saved and filled ranks.
Filled ranks are temporary: when a home's mode catalog reloads after a fresh read of
this key, its owner (`lib/home/homeModeCatalog.ts`) persists a rank once for every
managed device of that home that has none, after the ranked ones, in the order the
fill already used. It never writes back a retained generation, and it waits until
device ownership is settled.

A home battery has its own place in that order. Unranked, it sorts after every
other unranked device. When it is ranked at the bottom of a mode, a newly ranked
device goes above it, never below; the bottom is found from devices that are
still managed (or batteries), so a stale rank for a device no longer managed
does not move it. A battery the owner moved up is not at the bottom, and new
devices go to the true end. Telling a battery apart needs the device layer's
first full refresh, so the persisted write also waits for the battery set
(`HomeBatteryDevicesRead`); the catalogs reload once when it first resolves,
Main and each meter area (`setup/appInit/wireDeviceTransport.ts`).

`battery_control_devices` (a home battery's Managed toggle) belongs to
`packages/shared-domain/src/settings/batteryControlDevices.ts`: the runtime's
battery control owner reads it through `lib/battery/batteryControlSettings.ts`,
which also owns absence (`getKeys()`: never written means no battery is
managed), and the settings UI's Managed switch writes it. Only an explicit
`true` is managed; an absent entry and `false` are both off. Both reject the
whole map on any non-boolean entry, never sanitize one: dropping a `true` would
turn a managed battery off, and PELS would hand it back. On a rejected read the runtime keeps the
last map that read cleanly, and fails closed (every battery unmanaged) while no
read ever has; the UI marks the map `unreadable`, shows each battery's Managed
as off, and does not offer the switch until the value is repaired. A battery's
Managed is this key, never `managed_devices`.

`battery_managed_choices_settled` is owned by the same module. A battery used to
be managed unless turned off, so an older install holds no entry for the
batteries it manages. The owner stores `true` for every battery without an
entry, and sets this marker at the first full device list that proves which
devices Homey has and in which every device could be read; until then a battery
with a `battery_control_claim.<deviceId>` record reads as managed, so nothing
hands it back meanwhile. A new install sets the marker at its first boot. A
battery that appears after the marker is off until its owner turns it on. Clearing
a device's data never touches the marker, and leaves `battery_control_devices`
uncleared until it is set, or the first list would store the cleared battery as
managed.

A home battery's Power-limit control is its `controllable_devices` entry, read
through its own gate, `packages/shared-domain/src/settings/batteryPowerLimit.ts`
(`isBatteryPowerLimitEnabled`): absent means on (a battery was always limited
before the switch existed), `false` means off. The runtime reads it for the
planner input's storage cluster, never through `isCapacityControlEnabled`, which
vetoes every battery; the settings UI's switch and the capacity-control Flow
cards write it.

`continuous_battery_plan` is owned by `lib/battery/continuousBatteryPlanService.ts`.
`lib/battery/continuousBatteryPlanSettings.ts` resolves genuine absence and
unavailable settings reads; the existing bootstrap uses that same boundary.
The shared schema validates the complete map; any number of batteries may be enabled.
Each entry carries an `exportPolicy` (household-only, or price export with a
0.1 to 100 kW Main-meter ceiling); an entry written before selling existed has
none and resolves to household-only. A present but malformed policy refuses the
map rather than quietly selling nothing.
The UI saves through Homey settings after a fresh complete-map read, preserving
entries for batteries outside the visible roster. A null WebView read requires
an uncached bootstrap read; malformed or unavailable maps refuse the save rather
than falling back to an earlier map. This browser read-modify-write is not atomic
across clients. The owner retains its last accepted map through transient failures.
The optional `priceOnly` field is separate consent for battery-side scheduling in
the Main home's price-only mode. It carries a charge target and local ready-by
schedule and an optional AC-output limit for trading. The battery owner stores
observed AC-output credit in `battery_price_trade.<deviceId>` and the total AC
input authorized for its sale window in `battery_price_purchase.<deviceId>`. It reserves timed
commands against that credit and the last observed charge level in
`battery_price_allowance.<direction>.<deviceId>` before sending. A missing
reply spends the reservation through its deadline. Only the battery owner
writes these records.
The existing `ui_devices` response carries the owner's battery plan readout, and
the battery owner's measured round-trip efficiency beside it, which the device page
only offers: Use fills the efficiency field and the owner saves it like any edit.
Each enabled configuration records capacity, reserve, efficiency, wear allowance
and price unit. Enabling checks the current price unit; the runtime also pauses
execution when that unit changes until the allowance is reviewed and saved again.

`ev_charging_session_smoothing` belongs to
`packages/shared-domain/src/settings/evChargingSessionSmoothing.ts`. It is a
per-charger opt-in map. Each entry is `true` for Automatic or
`{ maxExtraCostPerBreak, priceUnit }` for a finite nonnegative manual allowance.
An absent or malformed entry resolves off. An amount with no compatible money
unit resolves to Automatic. Runtime normalization accepts valid entries
independently and ignores malformed siblings.
`DeviceControlSettings` keeps the last accepted map through unavailable reads and
forwards the preference to objective evaluation. New plans use the allowance.
The charger page offers the switch for managed Smart-task candidates at either
price resolution. Saves require a fresh, complete map and preserve sibling
entries. A null WebView read requires an uncached bootstrap owner read. The
owner proves never-written keys with `getKeys()` and refuses an unavailable read.
Browser saves are read-modify-write operations.

`ev_smart_task_settings` belongs to DeviceControlSettings. The map holds a usable car battery capacity by charger or car ID and an opt-in
home battery discharge pause by charger ID.
The owner preserves the last map through transient read failures and applies the
two validated fields independently. The charger page saves from a fresh full map,
using the bootstrap owner's read when the WebView cannot prove absence. Tasks
read the resolved settings from their evaluation source.

`solar_house_reserve_w` (watts kept for the house in a home without a whole-home
meter) belongs to `packages/shared-domain/src/settings/solarHouseReserve.ts`. The
settings UI writes it (Limits & safety, Home control) within 0..10,000; the runtime
reads it through `lib/power/surplusPoolReachable.ts`. Any other value reads as 500 W.

`ev_charge_target_settings` (a charger's target battery level) belongs to
`packages/shared-domain/src/settings/evChargeTarget.ts`. Its reader sanitizes and
keeps per entry: an active target requires a whole percent in 1..100 and defaults
`chargeBeforeLevelKnown` to `true`. A disabled entry retains only the explicitly
stored preference and carries no target percent. Its writer, the charger page,
uses `parseEvChargeTargetPercent`; a blank or out-of-range field keeps the stored target.
The runtime holds the last map that read as a map (`DeviceControlSettings`); the
getter exposes only active targets to `projectChargeTargetHold`.

`mode_aliases` belongs to `packages/shared-domain/src/settings/modeAliases.ts`.
Runtime and settings UI both lowercase alias keys and ignore malformed entries;
both retain their last-good aliases if the stored value is not a record (the UI
resets to empty aliases when switching to a different home).

`pv_forecast_source` is the cheap case the rule still earns: a flat three-value
union with nothing to sanitize partially, but two callers from day one (the
runtime reader and the settings UI's select), so a second local parser would
have been one drift away from planning and the UI naming different sources for
the same bytes. Its policy is recognise-or-default rather than sanitize-and-keep
— see the module for why defaulting is safe at this particular key.

`price_scheme` and `powerhour_device_id` (owner:
`packages/shared-domain/src/settings/priceScheme.ts`) are the case where the
drift had already happened and stayed harmless by luck. The scheme union was
written out twice — in `lib/price/priceTypes.ts` and again in the settings UI's
`priceSettingsPersistence.ts` — with a recognise-or-default policy in each, and
the two agreed only because nobody had added a fourth source. Adding one
(`powerhour`) would have meant editing two unions that nothing checks against
each other, so the union moved to contracts and the policy here first. The UI
keeps one reading of its own and it is deliberately not this policy: the value
of the `<select>` ELEMENT is not these bytes, so its fallback answers a
different question.

`sweden_price_area` (SE1–SE4), `sweden_provider_surcharge` (SEK/kWh including VAT),
and `sweden_tariff` are set by the Swedish price source form. The price owner
reads the area and markup and the tariff owner reads the tariff selection. A
listed key whose read fails is not an accepted default. The Swedish spot prices
are persisted in the price userdata cache, scoped to the selected area.

`nettleie_kommune` (owner: `lib/price/priceServiceNorway.ts`) is the four-digit
number of the municipality the hub is in. Only the runtime writes it, when the
grid tariff refresh misses it for a Troms home; the settings UI never does. It is
kept out of `NORWAY_SETTING_KEYS`, because a written key there counts as the
owner having set up the Norway source. It decides the consumption tax in Troms,
where only some municipalities are exempt.

`homey_price_formula` (owner: `lib/price/homeyPriceFormula.ts`) is a
runtime-only key, and the interesting part is its READ policy: neither
sanitize-and-keep nor recognise-or-default, because absence here is not one
state but three. The key mirrors what Homey answered for the owner's price
formula, so the reader must tell "Homey says there is no formula" (a recorded
`{ mathExpression: null }`, which makes raw spot the right price) from "Homey
has never answered us" (no key — we cannot price at all) from "the key is
listed but this read did not produce it" (a transient miss, which settles
nothing). The first two are facts about the home and drive opposite behaviour;
the third must change nothing, so it is told apart with the `getKeys()`
cross-check this note's transport section describes. A stored expression the
evaluator cannot parse is a fourth state, and it is a verdict: the home's real
prices are unknowable and any prices persisted under the old formula are now
wrong. The write policy refuses a failed read outright and skips a write that
would not change the value.

## Which store a key lives in

Part of an owner's contract is *where* the bytes live, and there are two stores
with opposite cost profiles:

`homey_price_formula` sits in `homey.settings` deliberately, and the call is
close enough to state it: it is regenerable from Homey on any successful read,
which by the taxonomy below is the mark of a cache. What settles it the other
way is that PELS refuses to price at all without it, so it is the app's own
mission-critical configuration mirror rather than a cache of fetched data — and
it is one short string, rewritten perhaps once a year, so the write cost the
`/userdata` store exists to avoid does not arise. The prices themselves stay
out: the raw slot payloads of every payload-fed source (Flow, Homey Energy and
Power by the Hour, with their currencies and Power by the Hour's device marker)
and the `combined_prices` built from them live in the price cache.

`web_push_subscriptions` is the installed web app's push subscriptions, one
entry per browser installation under a random id: the push endpoint, the
browser's `p256dh` and `auth`, the sender key pair the browser made, and
`alerts`, the alert types the installation wants from that Homey
(`capacity_shortfall`, `meter_silence`). An entry without `alerts` was written before they could be
chosen and wants `capacity_shortfall` only. The
shape and the read and write policies live in
`packages/shared-domain/src/settings/webPushSubscriptions.ts`: an entry is
read on its own and dropped when malformed, when `alerts` is present but not a
list of names, or when its endpoint is not an
`https:` URL on a known push service; an unknown alert name is skipped. The
record keeps at most 8 entries.
The web app writes only its own entry: a Homey's Notifications page writes
it with that Homey's chosen alerts and removes it when the last is turned off
(`remote/webAppNotifications.ts`), and the launcher removes it from a Homey
taken off its list (`remote/webPushSync.ts`);
`lib/webPush/webPushSender.ts` reads the record at each send, sends each
message only to the entries that want its alert, treats an
unreadable one as no subscriptions, and removes an entry the push service
answers 404 or 410 for, reading the key again first. It sits in
`homey.settings` because the web app can write it without a route of its own
(see `notes/web-app.md` § "Notifications"). It holds private keys, so the
settings UI bootstrap never carries it.

`alerts_timeline` is runtime-owned: what PELS alerted the owner about, at most
50 rows from the last 7 days, newest first. Each row stores facts, never
sentences: an `id`, `atMs` and a `kind` (`peak_demand_breach`,
`readings_stopped`, `readings_back`, `control_contest`, `smart_task_missed`)
with that kind's fields (`packages/contracts/src/alertsTimeline.ts`). Only
`lib/alerts/alertsTimeline.ts` writes it, at most once every 10 s, merging
what it holds with the stored rows and flushing at shutdown; the settings UI
never writes it. Both sides read it through `parseAlertsTimeline` and
`retainAlerts` (`packages/shared-domain/src/alertsTimeline.ts`): a row is read
on its own and dropped when malformed, and the list is cut to 7 days and 50
rows on every read. The writer leaves a key it could not read in place and
tries again; a stored value that is not a list is replaced. It sits in
`homey.settings` so the settings UI bootstrap carries it and its
`settings.set` events update an open page in both hosts, with no route of its
own.

`web_app_cloud_host` is the same call made the same way: the Homey's own Athom
cloud host, learned from the settings page for the web app
(`packages/shared-domain/src/settings/webAppCloudHost.ts`). It is regenerable,
but it is one short string that changes only if Athom moves the Homey, and in
settings the page writes it with an ordinary `Homey.set` and the bootstrap
carries it, where the userdata store would need an API route of its own
(owner, 2026-10-23: route changes hold up certification and cost calls).

- **`homey.settings`** — configuration and mission-critical state: managed and
  controllable devices, priorities, mode targets and the mode-target ownership
  state (a restore target the app cannot recover is not regenerable), the home
  battery claim records (`battery_control_claim.<deviceId>`, owner
  `lib/battery/batteryClaimStore.ts`: the original mode or command target and
  any hand-back in progress, so a restart can resume the claim or finish
  returning control), device
  control profiles, smart-task definitions, price/budget/EV/weather settings,
  meter and source choice (including which Power by the Hour price device
  prices the home), small live latches. The SDK's `ManagerSettings.set`
  stringifies the value, stringifies the stored value to compare, parses a copy,
  and then ships the **entire settings object** to Homey core over the runner's
  websocket — on every write of any key. Every byte in any key is paid on every
  write of every other key, so this store must stay small and rarely written.
- **`/userdata/pels.sqlite`** (`lib/store/userdataDatabase.ts`) — history,
  learned data and caches: sad if lost, never mission-critical, always
  regenerable. A write costs the bytes written and core never sees it. The
  power tracker's hourly/daily series were the first to move
  (`lib/power/trackerStore.ts`, one row per bucket, diffed writes), the
  weather history second (`lib/weather/weatherHistoryStore.ts`, one row per
  day), the smart-task plan history (`lib/objectives/deferredObjectives/planHistoryStore.ts`,
  one row per run), the device activity history
  (`lib/diagnostics/deviceActivityStore.ts`, one row per observation, up to seven
  days / 100 per device / 1,000 per home), and the device diagnostics
  (`lib/diagnostics/deviceDiagnosticsStateStore.ts`, one row per device-day)
  after them, and the device transport's retained power readings and meter
  anchors (`lib/device/retainedPowerStore.ts`, one row per device, diffed and
  saved at most once a minute) so a restart does not erase the last reading,
  and the price caches (`lib/price/priceCacheStore.ts`, one row per cache: the
  grid tariff one entry per hour, the spot prices with their area, and the
  payload-fed sources' day payloads and markers, and the combined prices built
  from them), and the daily budget's plan and learned profiles
  (`lib/dailyBudget/dailyBudgetStateStore.ts`, one row per field, diffed),
  and the per-step power calibration (`lib/device/devicePowerCalibrationStore.ts`,
  one row per device) and the EV car-link probe's votes, stop samples and
  sessions (`lib/device/evCarLinkStore.ts`, one row per family), and the Flow
  conflicts the built-in controls last accepted
  (`lib/flowApi/acceptedFlowConflictStore.ts`: `native_flow_conflicts` and
  `charging_current_flow_writes`, one row per device, diffed) and the verified
  stepped-load Flow card inventory (`stepped_load_flow_cards`, one accepted
  snapshot, including an empty result), each written through as it changes,
  and the learned power peaks
  (`lib/device/learnedPowerPeakStore.ts`, one row per device, diffed, so a
  peak that moves writes its own row), and the home meter's falls at each
  device's lone switch-offs (`lib/device/homeMeterFallStore.ts`, table
  `device_home_meter_falls`, one row per device, the newest 12 within 30 days), and the learned solar forecast's
  generation history (`lib/solar/pvForecastStateStore.ts`, one row per hour, diffed, so the
  five-minute persist writes the hour that changed), and when PELS last controlled each device
  (`lib/plan/lastControlledStore.ts`, one row per home and device, diffed;
  owner, 2026-10-24: actuation history, so it left settings, where one
  transient boot read could wipe it), and the smart-task active plans
  (`lib/objectives/deferredObjectives/activePlanStore.ts`, one row per device,
  diffed; once `deferred_objective_active_plans`, re-plannable state the
  recorder saved on every revision, and the settings UI now hears each save as
  the `deferred_objective_active_plans_updated` push carrying the plans), and
  each home battery's measured round-trip efficiency cycles
  (`setup/appInit/batteryMeterLearning.ts` on the battery owner's row rule,
  one row per battery, written only
  when a cycle is accepted). A cache belongs here whatever its size (owner, 2026-09-27):
  shrinking one does not make it configuration.
- **Nowhere** — a value that is a fact of the running app and nothing else. The
  live status (`PelsStatus`, once the `pels_status` / `pels_status:<homeId>`
  keys) is held in memory by `lib/plan/planStatusRegistry.ts`: every reader —
  the settings-UI API, the headroom widget, the Insights driver — runs in this
  process, the WebView and the driver hear a publish over the
  `plan_status_published` realtime push, and a previous run's status was never
  the right thing to serve.

Owner ruling 2026-09-07. A key that moved was imported ONCE, at boot, on the
first boot that found the store empty for the home and the legacy value
plausible; the key was then unset and nothing read it again. A suspect read
left the key for the next boot, so one transient never cost a user's history.
Every family that moved has since dropped its import, along with the shared
import rules: an install upgrading from before 3.25.1 starts that history
afresh, and the old keys are unset at boot (`lib/store/retiredSettingsKeys.ts`).
The settings UI reaches history through `api.js` endpoints and the store's own
realtime push, never through a settings key.

### SQLite snapshots

While PELS runs, the database owner keeps up to two daily snapshots in
`/userdata/pels.sqlite.backup-a` and `/userdata/pels.sqlite.backup-b`. A snapshot
can be at most 16 MiB and leaves out the pages the live database has freed. The
copy runs on the main thread with a small page cache, because memory SQLite frees
afterwards stays resident until PELS restarts. PELS requires room for the new copy plus 64 MiB of free
space and verifies the copy before replacing a slot. The database, its WAL
and any existing snapshots already count toward used space. The first check
runs seven minutes after the database opens to offset the first device
inventory poll. Later checks run hourly. An app that repeatedly restarts
before its first check keeps its existing snapshots.

If startup quarantines the live database while snapshots exist, the
quarantined filename ends in `.preserve-backups` and PELS leaves both slots
in place. PELS starts a fresh live database in this case.

An operator with filesystem access can restore a snapshot by stopping PELS,
moving the live database and any `-wal` and `-shm` files out of `/userdata`, and
copying the chosen snapshot to `/userdata/pels.sqlite` with the same owner and
permissions as the live file. Archive the quarantine files, including any
`.preserve-backups` file and its sidecars, outside `/userdata` to resume
rotation. Then start PELS. The snapshots live on the same filesystem as the
database. Stock Homey devices have no PELS restore control.

### Main fuse

`main_fuse_supply` and `main_fuse_amps` belong to
`packages/shared-domain/src/settings/mainFuse.ts`. They are a pair: a supply is usable only with a
valid size, and `off` (or a never-written supply) ignores the size. The runtime store applies the
fuse's total through the grid import limit it hands out, so `grid_import_*` keep holding only what
the owner entered, and the browser never shows the fuse's total as an owner limit.

### Main-home power limit switches

`capacity_enabled`, `grid_import_enabled` and `grid_import_limit_kw` belong to
`packages/shared-domain/src/settings/powerLimits.ts`. The runtime settings store
uses SDK key presence to supply legacy defaults (capacity on, grid off). The one
runtime write is a new install's market default (`lib/power/capacityMarketDefault.ts`):
when the boot found no keys at all and the hub is outside Norway and Belgium, it
writes `capacity_enabled` false once Homey reports the country, unless the owner
has written the switch first. An existing install is not written, unless its
first key read at boot came back empty (the SDK's flake) and it was taken for
new; it then gets its market's default. A listed
malformed flag or an enabled grid limit without a finite positive threshold is
unavailable and preserves the last accepted runtime posture. The browser resolves
the saved switches first, as one posture, and takes the running effective posture
(`capacityScalars`, or its last good copy when that read is unavailable) for a
switch that reads back `null` or a malformed trio: it cannot see the key list, so
a `null` may be a never-written key or a transient miss
(`packages/settings-ui/src/ui/capacitySettingsPersistence.ts`). It uses the shared
threshold validator for edits and for the retained disabled input value. A save
writes thresholds first, then the switch being turned on, then the one being
turned off, and never writes a switch the owner did not change. These keys are
Main-only, not home-scopable. Disabled control axes are `null`, never large
stand-in limits.

Charging setup is backend-owned: `charging_current_control` belongs to
`lib/device/chargingCurrentControl.ts`, and `_homey_flow_api_key` belongs to
`lib/device/transport/homeyActionAccess.ts`, which runs both charger-current and
home-battery app actions with it. The settings UI uses their dedicated
API endpoints and receives resolved setup/access status. The saved key is never
returned by those endpoints or included in the settings bootstrap or diagnostics.

`device_power_control_modes` belongs to
`packages/shared-domain/src/settings/devicePowerControlModes.ts`. It is a map of
device ids to `automatic` or `manual`, written by the settings UI. An unavailable
or malformed runtime read retains the last accepted map. With no explicit entry,
`DeviceControlSettings` keeps an authored target-power model, stepped profile,
or saved charging-current/native-control setup manual; an unconfigured device uses
automatic control. Automatic uses the integration-derived model: a usable published
watt ladder or physical current levels derived from charger settings and limits.
Switching mode retains the manual configuration and its saved current route.
Before the first accepted map, a listed unreadable key or an unavailable key
list keeps control manual. A nullish value authorizes the automatic default
only when the SDK key list confirms that the key was never written. The owner
retries an unresolved read when resolving control for a device.
The legacy target-power, stepped-profile, and charging-current owners likewise
must have accepted a map or confirmed key absence before their empty defaults
can authorize automatic control. Listed unreadable legacy keys keep the device
manual; a valid explicit mode choice still takes precedence.

`ev_car_current_limits` and `ev_charger_current_limits` are settings-UI-authored
maps from car id and charger id, respectively, to `{ minA, maxA }`. The shared
boundary in `packages/shared-domain/src/settings/evChargingCurrentLimits.ts`
accepts ordered whole amps from 6 through 32. Each map retains its own last
accepted state on unreadable reads. Before the first accepted map, only a key
list confirming absence authorizes an empty map; an unread active policy holds
charging off until resolved.

The device owner resolves the live selected car match or explicit confirmation
on every runtime read. A saved car range overrides the charger default. Without
a car override, including an unidentified or non-smart car, the charger default
applies. Without either entry, the existing charging model applies. Limits are
never copied onto held device observations. The command ladder intersects the
active range with the charger's physical capabilities, which a car override
cannot widen. Pausing remains available, including when no active level fits.
`device_target_power_configs` remains the charger's phase/power model; its
persisted shape does not include these current ranges.

`device_target_power_reachability` is runtime-only: a map from charger id to
the EV probe evidence (`profileFingerprint`, `maxReachedPowerW`,
`probeFailureCount`, `nextProbeAtMs`) for that charger's saved
`device_target_power_configs` entry. `lib/device/targetPowerReachabilityStore.ts`
is its only reader and writer, and does the one comparison of those fields.
`DeviceControlSettings` constructs the store and holds the evidence joined into
each charger's config. The settings UI never writes it.
`maxReachedPowerW` is the charger's level, the highest rung PELS plans on. With
no entry the level is the top rung of the charger's candidate ladder. The level
comes down only when the charger refuses a level: a charger still reporting a
lower level than PELS asked for when the command settles sets it to that
report, also a report dated before the command, as Homey dates a value by its
last change, and the back-off is armed (`TargetPowerCommandLifecycle`). The
executor holds that verdict in memory with the request and the evidence it
replaced; a report at or above the request in the same connection, before the
evidence changes or the next step-up is judged, puts that evidence back, and
removes the entry when nothing was learnt. The charger's own report is its
answer: a report above the level raises it and keeps the back-off
(`DeviceTargetPowerReachabilityOwner.observeMaximum`), also one it makes
unasked, such as a current it sets itself at plug-in; if it then stays below a
request, the settle saves that refusal again. Whether the car takes a level is
the car's own limit, in `ev_car_offer_limits`. While that limit narrows the
charging range, the active ladder and its fingerprint are the narrowed ones, so
the saved level does not join and nothing is saved over it; it joins again once
the range returns. A refusal is not saved when the car's lowering replaces the
request on the read that settles it: the level matters only above the car's
limit, and is learnt the first time a car takes more.
Fingerprints carry a `top/` prefix: an entry
without it was saved under the old rule, where the level was the highest one
reached, and is kept, re-stamped, only when it records a refusal
(`probeFailureCount` above 0); otherwise it reads as no entry.
A plug-in the car-link producer saw clears
`nextProbeAtMs` and `probeFailureCount` and keeps the level; a connection PELS
found already plugged in at start does not.
At reload, evidence held in memory wins over the saved map, saved evidence that
no longer fits the saved config is not joined, a malformed map joins nothing,
and a read that throws keeps the previous configs. A probe result is held first and then merged into a fresh read
of the map. The owner does not write while that read throws, reads a listed key
as empty, or finds any malformed entry. Only an unlisted key reads as an empty
map. The store retries a write that cannot happen every minute, resolving the
evidence against the held config again, until it succeeds or the config no
longer accepts the evidence.

`ev_car_offer_limits` is runtime-only: `{ cars, chargers }`, each a map from
car id or charger id to `{ limitA, retryCount, nextRetryAtMs }`, the current
per phase a car keeps to whatever it is offered, the tries above it the limit
kept, and when the level above is tried next.
`lib/device/evCarOfferLimitStore.ts` is its only reader and writer;
`EvCarOfferLimits` (`lib/device/evCarOfferLimits.ts`) learns the entries from
device reads of the charger's phase currents and caps the car's range through
`EvChargingCurrentLimitPolicy`, never below the active minimum. The settings UI
never writes it. A limit is saved for the car the charging-current policy
resolves on the charger, its confirmation or its match, and otherwise for the
charger, for any car PELS has not identified. A guest car confirmed as the
standing car saves to the standing car's entry. A malformed entry is withheld
and dropped at the next write; a listed key that reads as malformed or throws is
never overwritten.

## Clearing a device's data

`lib/deviceData/` clears everything PELS holds for a device in one operation.
Each owner of per-device data offers a `DeviceDataHolder` (`lib/ports/deviceDataHolder.ts`):
the ids it holds, and how it forgets some of them, from memory and from its
store. `lib/deviceData/deviceDataHolders.ts` lists them all. A plain map with no
copy in memory uses the generic holder in `lib/utils/settingsHolder.ts`. The
holders are the only list of per-device keys and tables; **a new per-device key
or table gets a holder**, and the settings page never writes these keys to clear
them.

The operation runs for two reasons, through the same call:

- 30 days after PELS first saw a device missing from Homey's full device list.
  Only a list that proves the device is gone counts: never one built from
  Insights, nor one with a rejected payload whose device id cannot be read. A
  rejected payload with a readable id counts its device as listed. The userdata
  table `device_presence` holds each device's last name and how long PELS has
  seen it missing; a device that returns has that time removed. A Homey can
  start with its clock weeks behind and have it corrected minutes later, so the
  time is counted on the process's own clock, saved once an hour and on a clean
  stop, and never taken from two dates. Time PELS is not running does not
  count. Once a device is due, the hourly count asks for a new full list, and
  that list clears it. The day shown in settings is worked out from the time
  counted.
- When the owner asks. The page writes `device_data_clear_request`
  (`{ id, deviceIds }`, `packages/shared-domain/src/settings/deviceDataClear.ts`);
  the runtime takes and unsets it, and a request left from an earlier run is
  never carried out. The page reads the devices held and the outcome from
  `/ui_devices?deviceData=stored`.

A map that is malformed or cannot be read is left as it is and reported as not
cleared. A missing device is then tried again at a later full list. Live control
state, activity history and Flow scan caches are not cleared: they end by
themselves.

## Charging phases

`charging_phase_control` is a settings-UI-authored map keyed by charger id.
`packages/shared-domain/src/settings/chargingPhases.ts` validates the explicit
mode and installation confirmation for both browser and runtime. The device
settings owner retains the last accepted map across unavailable reads; a missing
entry leaves phase control with the charger. The installation mapping remains
in `device_phase_connections`: `three_L1`, `three_L2` and `three_L3` identify the
house phase used during single-phase charging.

`charging_phase_claim.<deviceId>` belongs exclusively to
`lib/chargingPhases/phaseClaimStore.ts`. The owner persists the original setting,
switch history and conservative transition reservation before its first physical
write. Restart recovery returns that setting before admitting another claim.
The UI never authors these records.

## Charger current handoff

`charger_current_handoff.<chargerId>` belongs to
`lib/device/transport/chargerCurrentHandoffStore.ts`. It keeps the reserved
charger step from before a vehicle current write until the settlement deadline.
On restart an interrupted write gets a persisted settlement deadline before
the reservation can expire. The settings UI never writes these records.

## Inverter curtailment

`inverter_curtailment_devices` is an explicit opt-in map owned by
`packages/shared-domain/src/settings/inverterCurtailment.ts`; an absent entry
is off. Runtime reads retain their last accepted map across unavailable reads.
The Electricity prices page writes this key. A later owner mode change in the
inverter app turns its entry off through the runtime settings owner.
The existing UI bootstrap resolves genuine key absence through that same owner;
the device roster rides on `ui_devices`. A UI write merges into a fresh complete
map, and a missing WebView value needs a fresh owner-resolved bootstrap read.

`inverter_curtailment_claim.<deviceId>` belongs to
`lib/executor/inverterClaimStore.ts`. It records the previous production limit
and mode, plus the native binding, before the first command. These small, mission-critical hand-back
records stay in Homey settings until the observer confirms release. A restarted
executor recovers them before admitting new curtailment.
A record without its binding is unreadable and blocks that inverter's recovery.
A hand-back to a prior autonomous mode writes only the mode: its saved setpoint
may be a dormant zero that would cap production while PELS's mode still applies.
After a binding change, PELS restores only watts, using the current range and step
when the saved value no longer fits; it does not write the old mode enum. For a
prior autonomous mode, its accepted native maximum is the production ceiling;
a dormant zero setpoint does not mean that production should stop.

The record's `kind` tells its two forms apart. `watts`, and a record without a
`kind` from earlier versions, is the production-limit claim above. `zero_export`
is a claim on an inverter whose own app holds export at zero. It keeps `restore`
(the app's own off action, or the export limit in W to write back) and `phase`:
`engaging` from before the first command, `engaged` once confirmed, and
`releasing` from before the hand-back command. The phase lets a restarted
executor keep holding without a new write and tell PELS's own change from the
owner's. The Homey API key is kept while such a claim exists
(`ui_charging_access_remove`), because the hand-back runs on it.

## Device overrides

`lib/overrides/deviceOverrides.ts` owns `device_override.<deviceId>`: one
setting PELS holds on that device until a stored end time (`{ untilMs, setting }`,
parsed by `packages/shared-domain/src/settings/deviceOverrides.ts`). The settings
UI writes the key through the settings bridge. The temporary-temperature Flow
cards and Device insight widget go through the owner. An end time of now ends
it early, and the owner removes an ended override's key at the next override
write. A missing, unreadable or malformed key means no override.

## Simple schedules

`lib/schedules/scheduleService.ts` owns named scheduled actions. Each definition
is configured under `schedule.<id>`; `schedule_modes_enabled` and
`schedule_task_enabled.<deviceId>` independently pause groups. The shared parser
in `packages/shared-domain/src/settings/schedules.ts` is used by the settings UI
and runtime. The UI uses the existing settings bridge, and `ui_devices.schedules`
serves the owner's resolved state. A `{ deleted: true }` value is an explicit
UI deletion request: the owner removes the key and its receipt. A listed key
returning null is an unavailable read, never a deletion.

The userdata `schedule_receipts` table stores the latest consumed local occurrence
and its result per schedule. Consumption is committed before the action, so a
restart cannot replay the same occurrence. Startup, edits and enabling schedules
arm future triggers; old triggers are skipped. A trigger may create a fresh Smart
task, start a device override (`{ type: 'override', deviceId, setting, minutes }`,
running from the occurrence, through `lib/overrides/deviceOverrides.ts`) or invoke
a mode change; it never holds a mode, cancels an existing task, or
replaces an open task or an override already in force. Task definitions snapshot their Extra permissions and each
created task carries its source schedule ID/name independently of later edits.

The Smart task owner stores accepted user goals in the userdata `user_goals`
table. The verified forward import reads the old `deferred_objective.<deviceId>`
keys and leaves them in place; a key holding a mode preparation entry imports no
user goal. While the import cannot finish (an unreadable source, an untrusted
clock, a source that changes during the import, or a store that is not
verified) Smart tasks are paused: creating, editing and cancelling are refused
and Flow cards report Smart tasks unavailable. `UserGoalAuthorityOwner` retries
the import on the lifecycle tick, waiting twice as long after each failure up
to five minutes, and switches the running app to the userdata store once it
completes. A failed attempt writes nothing. Each attempt first finishes a
pending store continuity by the rules the next open would apply, so a store
opened beside an old quarantined or lost database file imports in the same
run; a store found replaced stays paused. After acceptance, task commands use the
userdata repository and the old keys are inert. The settings UI reads the resolved roster and refreshes it on the
Smart task roster event.

Mode preparation owns accepted occurrence goals in `mode_preparation_goals`,
including readiness and the applicable start. It uses `schedule_receipts` to
recognize consumed occurrences. User tasks and mode preparation keep independent
goals, with one physical allocation per device.

The Settings UI owns `setup_intent`, one optional preference per Homey. It
orders and labels the guided setup choices. The runtime does not read it, and
saving it does not select a device or change a control setting.

Recommendation acknowledgements use `setup_recommendation_dismissals`. The settings UI reads the map through bootstrap. Dismiss and Show again send one card’s change to `/ui_recommendation_acknowledge`, where the runtime merges it with the saved map.
