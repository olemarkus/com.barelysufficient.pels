# Managed load forecast

Approved design for forecasting the draw of PELS-managed loads over the
continuous battery plan's horizon. Code: `lib/loadForecast/`, the ports
`lib/ports/managedLoadForecast.ts` and `lib/ports/deviceHourlyEnergy.ts`, the
history read `lib/power/deviceHourlyEnergy.ts`, and the consumer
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

- `lib/loadForecast/` owns the hourly managed-load forecast. It reads other
  domains only through ports wired in `setup/`, and imports only `lib/ports`,
  `lib/utils`, `lib/logging`, `packages/contracts` and `packages/shared-domain`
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
  deadline on, and for a device without a task, it takes its ordinary forecast.
  The two are never added together, and history is never skipped for the hours
  tasks used to drive.
- The forecast replaces persistence; it is never added on top of it. A managed
  load without a measured reading stays in the battery's learned background
  (`lib/battery/batteryDemandForecast.ts` subtracts only measured managed draw),
  so it is never counted twice.

## Design

The design has two parts.

### Ordinary managed draw

For every horizon span, the expected draw of each managed load that is neither
storage nor generation, from the best available source:

1. A device with a Smart task, before that task's deadline: its exact bookings,
   and nothing from this forecast. That covers a task with no bookings and a
   satisfied task, which still governs its device until the deadline and holds
   it in every hour it did not book (owner ruling 2026-10-17), so history there
   would forecast draw the task prevents. A span across the deadline counts only
   its part after it. A task that hands its device back to normal running, such
   as a charger with no creditable session, governs nothing and is absent.
2. The device's mean energy for that local hour of the day over its hourly
   history, when that hour has enough history. A later slice scales it by the
   weather forecast and the home's energy signature.
3. Otherwise, persistence: the device's accepted current draw, flat.

The ladder runs per device and per local hour, so a device with a learned
evening and too little history at night keeps its measured draw only at night.
From its task's deadline on, a task device runs the same ladder as any other.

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

The power owner resolves the history to a per-device result: `learned` with a
mean kWh and an observed-hour count per local hour, `insufficient_history`, or
`unavailable`. The bucket semantics stay with their owner: keys are UTC hour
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

#### Energy and room

The forecast exposes two figures per span. `energyKWh` feeds the period's
`otherManagedDemandKWh`. `drawKW` is subtracted from the planning ceiling in
`chargeRoomKW`, the physical room left for battery charging. Every other term in
that room is an hourly mean (background `meanKWh`, hourly solar kWh), so a later
span subtracts the expected mean draw. Every span in the hour that contains now
subtracts the measured draw instead: that load is drawing now whatever its
history expects, and live control corrects it within the hour. A price change
or a booking that cuts the hour does not hand its remainder to the mean. Energy
uses the same figure as room in every span, so a period's energy and room agree.

#### Smart task hours in the history

A device's history includes the hours a Smart task drove it, and that is what
it should hold. A recurring task exists only once its schedule fires
(`lib/schedules/scheduleActions.ts`), so before then the device's own history is
the only predictor of the run it will make. While a task exists, its bookings
replace the history up to the deadline, so the two never count the same hour.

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

Per span after the hour containing now:

- surplus = the hour's solar forecast − the battery background forecast − the
  ordinary forecast of the other managed devices;
- the surplus-only devices ranked above the highest-ranked battery in the plan
  take, in Modes order, the lesser of their draw and the surplus left at their
  turn. One ranked below it gets only what the battery leaves and counts 0. In
  a fleet, a device ranked between two batteries counts as below the top one:
  a deliberate simplification.

Rank never changes. The draw enters the battery solve as other managed draw
does, through `energyKWh` and `drawKW`; capped by the hour's surplus, it never
creates grid import. In the hour containing now a surplus-only device keeps its
measured draw, and under a Smart task it takes its bookings until the deadline,
as any other device. The surplus does not subtract Smart task bookings. A
"Match solar surplus" stepped device and a thermostat with "Use solar surplus"
keep their history.

## Slices

1. Ordinary managed draw: `lib/loadForecast/`, the port, persistence behind it,
   and each device's hourly history as the better source.
2. Devices that run only on solar surplus, forecast from the solar forecast.
3. Thermostat lift-energy learner. Dropped: a thermostat's history already
   carries its typical running on solar surplus.
4. Weather and energy-signature scaling of the learned means.
5. A per-task option for Smart tasks.

## What is implemented

Slices 1 and 2. `ManagedLoadForecaster` in `lib/loadForecast/managedLoadForecast.ts`
runs the ladder over `DeviceHourlyEnergyHistory` in
`lib/power/deviceHourlyEnergy.ts`, and the battery horizon reads `energyKWh` and
`drawKW` through the port in place of its former standing draw. Where a
device's history is too short, the ladder keeps that standing draw.
`TaskReservationsRead`
carries each governed device's task deadline, and the forecaster counts a task
device only from that deadline on. A device that runs only on solar surplus
takes its draw from the hour's forecast surplus when ranked above the top battery,
and 0 otherwise. `SurplusOnlyLoadReader` reads and projects only the devices with
the solar-surplus opt-in both settings require, so a home without one reads no
device for it.
