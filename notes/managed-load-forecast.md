# Managed load forecast

Approved design for forecasting the draw of PELS-managed loads over the
continuous battery plan's horizon, and for what a Smart task leaves to the
devices ranked below it. Code: `lib/loadForecast/`, the ports
`lib/ports/managedLoadForecast.ts`, `lib/ports/deviceHourlyEnergy.ts`,
`lib/ports/dailyTemperature.ts` and `lib/ports/evChargeEnergy.ts`, the daily
temperatures `lib/weather/dailyTemperatures.ts`, the Smart task reserve
`lib/objectives/deferredObjectives/lowerRankedPower.ts`, the history read `lib/power/deviceHourlyEnergy.ts`,
the surplus-only read `lib/planInput/surplusOnlyLoads.ts`, the EV charge sizing
`lib/objectives/deferredObjectives/evChargeTowardTarget.ts` (through
`chargerTargetEvCharge.ts`), and the consumer
`lib/battery/continuousBatteryHorizon.ts`. Sibling note:
`notes/continuous-battery-plan.md`.

## Problem

The battery plan needs, for every period of its horizon, the energy the managed
loads will draw and the import room they will occupy. Smart task devices are
forecast exactly from their bookings (`TaskReservationSource`) until the task's
deadline. Every other managed load used to be forecast by persistence: its measured draw now, flat for
the whole horizon. A car charging at 7 kW now was planned at 7 kW for every hour
of the night, which hides cheap charge room from the battery. An idle water
heater at 06:00 was planned at 0 kW for the whole day, which leaves the battery
counting on solar and import room the heater will use.

## Decisions

- OWNER 2026-12-19: `lib/loadForecast/` owns all managed demand the battery
  plan sees from managed devices that are neither storage nor generation:
  Smart task bookings until each task's deadline (it reads
  `TaskReservationSource` itself), each device's hourly history after that, and
  the devices that run only on solar surplus as surplus takers with an energy
  budget. The battery horizon owns how each hour's solar is shared among the
  background, that demand, the surplus takers and the battery. The battery adds
  no booked energy itself and hands the forecast no solar figure, rank or task
  deadline. It reads no task source: the forecast reads `TaskReservationSource`
  once per horizon read and hands the battery, with the forecast, the task
  admission it read, the import room a booking holds, which is a power
  reservation and not demand.
- `lib/loadForecast/` reads other domains only through ports wired in
  `setup/`, and imports only `lib/ports`, `lib/utils`, `lib/logging`,
  `packages/contracts` and `packages/shared-domain`
  (`no-loadForecast-to-peer` in `.dependency-cruiser.cjs`).
- `lib/battery` may import only `battery|ports|utils|logging`
  (`no-battery-to-peer`), so the battery plan reads the forecast through
  `ManagedLoadForecastSource` in `lib/ports/`.
- Priority rank never changes, anywhere in this design.
- The learned source is each device's own measured hourly energy, which the
  power owner keeps per device (`PowerTrackerState.deviceBuckets`, 32 days of
  hourly history, gross draw). Nothing new is persisted.
- Each device-hour has exactly one source. A device whose Smart task governs it
  takes its bookings before the task's deadline and nothing else; from the
  deadline on, and for a device without a task, it takes its history ladder, or
  its share of the surplus when it runs only on solar surplus.
  The two are never added together, and history is never skipped for the hours
  tasks used to drive.
- The forecast replaces persistence; it is never added on top of it. A managed
  load without a measured reading stays in the battery's learned background
  (`lib/battery/batteryDemandForecast.ts` subtracts only measured managed draw),
  so it is never counted twice.

## Design

The design has two parts: the fixed demand, which the forecast states for
every span, and the surplus takers, which the battery horizon shares each
hour's solar among.

### Fixed demand

For every horizon span, the expected draw of each managed load that is neither
storage nor generation, from the best available source:

1. A device with a Smart task, before that task's deadline: its exact bookings,
   and nothing from its history or measured draw. That covers a task with no
   bookings and a satisfied task, which still governs its device until the
   deadline and holds it in every hour it did not book (owner ruling
   2026-10-17), so history there would forecast draw the task prevents. A span across the deadline counts only
   its part after it. A task that hands its device back to normal running, such
   as a charger with no creditable session, governs nothing and is absent.
2. The device's mean energy for that local hour of the day over its hourly
   history, when that hour has enough history, adjusted for outdoor temperature
   (below).
3. Otherwise, persistence: the device's accepted current draw, flat.

A thermostat can follow its current mode or an EV can charge to its everyday
level while a task waits in an unbooked interval. The battery forecast still
uses only the task bookings until the deadline. It can miss that early draw
and reserve room for the same energy later. Live household power and actual
consumption include the draw. The next task calculation uses observed progress.

The ladder runs per device and per local hour, so a device with a learned
evening and too little history at night keeps its measured draw only at night.
From its task's deadline on, a task device runs the same ladder as any other, except in spans
that a later booking of the same device (such as a preparation task) still holds: the booking
replaces the ladder there.

A device with too little history is genuine absence and uses persistence. A
history that cannot be read (the power tracker's boot read failed and is still
owed) is unavailable; it also uses persistence, but the read names it
separately and the forecast logs `managed_load_history_unavailable` once per
outage.

A device takes part only while it has a measured reading now, as before. Without
one, its draw is in the battery's learned background, which subtracts only
measured managed draw. A managed device with Power-limit control off is in the
per-device history (every metered Main-home device except solar panels is) and
in the background's subtraction (managed and metered, whatever its control), so
the forecast counts it once.

#### Where the mean is computed

The power owner resolves the history to a per-device result: `learned_hours`
with a mean kWh and an observed-hour count per local hour, `learned_day` when
every local hour has enough history (the same hours, and the day's energy below),
`insufficient_history`, or `unavailable`. The bucket semantics stay with their owner: keys are UTC hour
starts, the hour still running and hours past retention never count, a key
exists for every hour the device was metered in (0 kWh included) and none for an
hour it was not, and whether the stored history has been read at all. The
forecast sees only resolved means. An hour's mean is over the hours the device
was metered in, so it is close to the expected draw while the device is present;
an hour metered for only part of its length counts as a whole one and pulls the
mean down slightly.

Local hours follow the home time zone, so a DST day adds or drops one sample of
an hour. A UTC hour is named by the local hour it starts in, for history and
forecast alike.

A local hour needs at least 7 observed hours in the window
(`MIN_OBSERVED_HOURS_PER_LOCAL_HOUR`): a week of that hour, so a weekly routine
has had a chance to show before the mean replaces the measured draw.

The result for a device changes only when an hour closes, the time zone changes
or the history is replaced, so it is kept until then: at most one result per
device. Each one walks at most 32 days of hourly keys, and the local hour of
each UTC hour is resolved once for all devices.

#### Adjusting the mean for outdoor temperature

A heater's mean over the last month is too low when it turns cold and too high
when it turns mild. `TemperatureAdjustedHourlyEnergy`
(`lib/loadForecast/temperatureAdjustedEnergy.ts`) wraps the power owner's
history and scales each hour's mean by one factor per local day: what the
device's own energy signature predicts for that day's expected temperature,
divided by what it predicts on average for the days behind the mean. The scaled
figure is never negative, and a learned day scales the same way.

- The signature is the home's (`fitEnergySignature`), fitted on the device's
  complete days (`meteredDays`) and the observed daily means. It has no tuning
  of its own.
- A Smart task's reserve reads the hour's highest day instead of its mean
  (`highestKWhAt`). Each day behind the mean is first moved to the expected
  temperature: by the mean of the hour times the difference between the factor of
  the planned day and the factor of that day's own measured temperature, and never
  below zero. The highest is taken after that, so a cold day in the history does
  not set a mild night's reserve, and a day that was heavy for another reason
  stays heavy. The moved days average to the scaled mean. A day without a measured
  temperature is not moved.
- The factor is per device, because a home's rooms and tanks answer differently
  to cold. It is one factor for the whole day: the hourly shape stays the
  device's own.
- Only a device that clearly uses more in cold weather is adjusted: the 95 %
  interval of its slope must lie above zero. A month of days from a tank or a
  charger nearly always has some slope by chance, and scaling by it would move
  the forecast for no reason.
- Every other device, one with fewer complete days than the fit needs, and a day
  without an expected temperature keep the plain mean and the plain highest. So
  does every device while Weather insight collects no temperature.
- A coming day's temperature is the cached forecast. For today, a forecast
  fetched during the day covers only the hours left, and the samples taken
  before it stand for the rest. Without a forecast it is the mean of the last
  week, as for the budget suggestion.
- Each device is fitted when its history changes, so once an hour. Nothing is
  persisted.

The battery plan and Smart tasks hold the same instance, so both read one
history and one temperature answer. The battery plan needs the expected draw and
reads the mean. A Smart task must reach its goal by its deadline and reads the
highest.

#### Energy and room

The forecast states the fixed demand of each span in two parts
(`ManagedSpanLoad`), and the battery computes neither back from the other.
`drawKW` is the draw of the loads outside Smart task bookings, which occupies
import room and is subtracted from the planning ceiling in `chargeRoomKW`, the
physical room left for battery charging. `bookedKWh` is the energy Smart task
bookings put in the span. With what the surplus takers take added to the draw,
`drawKW` over the span plus `bookedKWh` is the period's `otherManagedDemandKWh`.
The room a booking occupies is its admission reservation, which the battery
subtracts on its own. The extra background the battery may plan for above the
median price fits after both, and after any booked energy its admission does not
hold room for. The forecast also names the instants where its spans must be cut
(`cutsAtMs`): each booking's bounds and each task's deadline.

Every other term in that room is an hourly mean (background `meanKWh`, hourly
solar kWh), so a later span subtracts the expected mean draw. Every span in the
hour that contains now subtracts the measured draw instead: that load is drawing
now whatever its history expects, and live control corrects it within the hour.
A price change or a booking that cuts the hour does not hand its remainder to
the mean. Outside bookings, energy uses the same figure as room in every span,
so a period's energy and room agree.

#### Smart task hours in the history

A device's history includes the hours a Smart task drove it, and that is what
it should hold. A recurring task exists only once its schedule fires
(`lib/schedules/scheduleActions.ts`), so before then the device's own history is
the only predictor of the run it will make. While a task exists, its bookings
replace the history up to the deadline, and any booking still due after it replaces the history
for its own span, so the two never count the same hour.

### Devices that run only on solar surplus

History already carries a device's typical running on solar surplus, so a
device that also runs from the grid keeps its history. A device that runs ONLY
on solar surplus does not: its mean blends sunny and cloudy days, so it is too
low on a sunny day and on a cloudy day it is draw that will not happen, which
would give the battery fake grid demand. Two settings make a device
surplus-only, resolved by the planner-input owner
(`lib/planInput/surplusOnlyLoads.ts`, read through `SurplusOnlyLoadSource`):

- an on/off device with "Run on solar surplus" (the `surplusOnly` posture). Its
  draw is its known draw, the figure the surplus allocator reserves for it;
- an EV charger with "Charge on solar surplus" and "Charge from the grid when
  the panels stop" off. Its draw is its highest permitted step while a car is
  plugged in now, and 0 without one. Future plug-ins are not predicted.

In the hour containing now such a device keeps its measured draw, and under a
Smart task it takes its bookings until the deadline, as any other device: both
are fixed demand. From the later of the next hour boundary and its task's
deadline it is a surplus taker (`SurplusTaker`): the battery asks it what it
takes of the surplus left in a span, and it answers from that draw and its
energy budgets.

#### Sharing an hour's solar (OWNER 2026-12-19)

The battery horizon shares each span's solar in this order:

1. left = the hour's solar forecast − the battery background forecast − the
   fixed demand, Smart task bookings included;
2. the surplus takers ranked above the highest-ranked battery in the plan, in
   Modes order, each take the lesser of their draw, what is left, and what is
   left of their energy budget. One ranked below it gets only what the battery
   leaves and counts 0. In a fleet, a device ranked between two batteries
   counts as below the top one: a deliberate simplification;
3. the battery gets the rest.

Rank never changes. What a taker takes enters the battery solve as other
managed draw, in both energy and room. Capped by the hour's surplus, it never
creates grid import, and a booking that uses part of a sunny hour leaves a taker
only the rest.

#### Energy budgets (OWNER 2026-12-19)

A device running on solar surplus runs whenever the surplus allows it, from the
first surplus hour on, until its budget is spent. Budgets are spent in time
order across the horizon, each once. What the device draws before it starts
taking spends from its budget first: its own Smart task bookings, and its
measured draw in the hour containing now.

- A car on a surplus-only charger stops where a Smart task's car stops (OWNER
  2026-12-20): at the lower of the charger's own charge target
  (`ev_charge_target_settings`) and the charge limit the car's Homey app
  reports, when both are known, and at the one that is known otherwise. A
  target of 100 % is the car's own limit, as the charger's hold reads it
  (`resolveChargerStopPercent`), so with no limit reported it knows no stop. The
  charger's hold stops at the same level (`resolveEvChargeStop`). A limit inferred from where the car
  stopped before is not used, as a Smart task does not plan from one. Smart
  tasks and the forecast share one answer, `resolveEvChargeTowardTarget` in
  `lib/objectives/deferredObjectives/evChargeTowardTarget.ts`: the stop, and the
  energy from the car's level now to it, from the same Smart task device input
  (the configured battery capacity of the car linked to the charger, else of the
  charger, the learned rate ladder, or the bootstrap rate). A Smart task passes
  its own target and plans with the buffered energy; the forecast passes the
  charger's target (`ChargerTargetEvCharge`) and takes the expected energy,
  without a planning buffer. The car's budget is one for the whole horizon: that
  energy, less the rest of the hour containing now at its measured draw and the
  energy its Smart task bookings hold from now on. With no car plugged in its
  draw is 0, so it takes nothing.
- Every other surplus taker, and a car with no usable level or no known stop,
  has a budget per local day: its mean daily energy from its own hourly
  history, reset at each local midnight. The day is the sum of the device's
  local-hour means, so it needs every local hour to have enough history by the
  rule above (`LearnedDayEnergy`, resolved by the power owner). Today is the
  local day the hour containing now starts in. Today's budget is less what the
  device has drawn in today's complete hours, the whole hour containing now at
  its measured draw, and the energy its Smart task bookings hold in the rest of
  the day. Tank energy is never derived from temperature.
- A device whose history has no learned day yet has no budget: it takes its
  draw in every hour with surplus.

The taker keeps its own spend: the battery only asks it how much it takes in a
span (`SurplusTaker.take`). It sizes its budget on the first span it can take in,
so a car that never sees surplus is never sized.

A "Match solar surplus" stepped device and a thermostat with "Use solar
surplus" keep their history.

## What a Smart task leaves to other devices

Without "May limit lower-priority devices", a task plans a step above its lowest
one only where the step leaves the devices ranked below it their power
(`resolveLowerRankedPower`). The devices ranked above it always keep theirs: it
comes off the room of every hour, whatever the task may limit (`HigherRankedLoad`).
Both read one reserve per device and hour (`DevicePowerReserves`), summed over the
devices PELS controls: the most the device has used in that local hour over its
hourly history, each day adjusted to the expected outdoor temperature (above).

The highest and not the mean, because a missed goal costs more than a slower
plan. A mean is exceeded on many nights, and a plan built on it books too few
hours. Summing each device's own highest hour also covers the night when several
are heavy at once.

- A device is never counted above its maximum step.
- An hour it has too little history in, or a history that cannot be read, counts
  its maximum step. A reserve must not assume that an unknown device is idle, so
  this differs from the battery plan's fallback to the measured draw.
- In the hour containing now it counts at least what it draws already.
- With neither history nor a known maximum step, the task keeps its lowest step:
  in that hour for a device below it, and in every hour for a device above it,
  which it can never displace.

It applies to every metered device PELS controls, whatever its kind. A device
above with a Smart task of its own counts by that task's bookings and the ordinary
load around them instead
(`notes/deferred-load-objectives/feasibility-floor-vs-climbed-band.md`). While that
task has work left and no plan, because its rate is still being learned, a reading is
missing, or it waits for prices or its planning turn, the device counts its maximum
step: it may run on whatever power is free, which its history does not show
(`DevicePowerReserves.holdMaximum`). A
last-resort device and every other load PELS does not control stay in the
background forecast, which Smart tasks and the daily budget share.

The reserve decides which hours are booked and for how much energy. It gives no
permission. When the lower-priority devices need more than their reserve and
the home goes over its limit, live control steps the task's device down first
where a lower step covers the excess (`steppedCandidates.ts`). At its lowest
step it keeps its priority over them. The next hourly plan books the energy it
missed.

## Slices

1. Ordinary managed draw: `lib/loadForecast/`, the port, persistence behind it,
   and each device's hourly history as the better source.
2. Devices that run only on solar surplus, forecast from the solar forecast.
3. Thermostat lift-energy learner. Dropped: a thermostat's history already
   carries its typical running on solar surplus.
4. Outdoor-temperature scaling of the learned means, by each device's own
   energy signature.
5. A per-task option for Smart tasks.
6. The forecast owns all managed demand, Smart task bookings included, and the
   battery horizon shares each hour's solar among the surplus takers, each
   within its energy budget (OWNER 2026-12-19).

## What is implemented

Slices 1, 2, 4 and 6, and the Smart task reserve. `ManagedLoadForecaster` in
`lib/loadForecast/managedLoadForecast.ts` reads `TaskReservationSource` once per
horizon read, runs the ladder over `DeviceHourlyEnergyHistory` in
`lib/power/deviceHourlyEnergy.ts` through `TemperatureAdjustedHourlyEnergy`, and names the surplus takers
(`lib/loadForecast/surplusTaker.ts`). Where a device's history is too short, the
ladder keeps its standing draw. `TaskReservationsRead` carries each governed
device's task deadline and names the device of each booking. The read returns
the forecast (`cutsAtMs`, `span()` and `surplusTakers`) and the task admission
it read. The battery horizon cuts its spans at the forecast's instants and the
admission bounds, reads each span's parts once, ranks the takers against its
batteries, and shares each span's solar in time order. `SurplusOnlyLoadReader`
reads and projects only the devices with the solar-surplus opt-in both settings
require, so a home without one reads no device for it, and hands each plugged-in
car's charger to `ChargerTargetEvCharge`, which sizes it only when read.
