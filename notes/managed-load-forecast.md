# Managed load forecast

Approved design for forecasting the draw of PELS-managed loads over the
continuous battery plan's horizon. Code: `lib/loadForecast/`, the port
`lib/ports/managedLoadForecast.ts`, and its consumer
`lib/battery/continuousBatteryHorizon.ts`. Sibling note:
`notes/continuous-battery-plan.md`.

## Problem

The battery plan needs, for every period of its horizon, the energy the managed
loads will draw and the import room they will occupy. Smart task devices are
forecast exactly from their bookings (`TaskReservationSource`). Every other
managed load used to be forecast by persistence: its measured draw now, flat for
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
- The forecast replaces persistence; it is never added on top of it. A managed
  load without a measured reading stays in the battery's learned background
  (`lib/battery/batteryDemandForecast.ts` subtracts only measured managed draw),
  so it is never counted twice.

## Design

The design has two parts.

### Ordinary managed draw

For every horizon hour, the expected draw of the managed loads that are neither
storage nor generation, from the best available source:

1. Smart task devices: their exact bookings, as today. They are outside this
   forecast.
2. The daily budget's learned hourly profile of managed usage, as an absolute kWh
   per local hour. A later slice scales it by the weather forecast and the
   home's energy signature.
3. Otherwise, persistence: the accepted current draw, flat.

A home with no learned profile is genuine absence and uses persistence. A
profile that cannot be read is unavailable; it also uses persistence, but the
typed result names it separately and the forecast logs it once through
structured logging.

The forecast exposes two figures per span. `energyKWh` feeds the period's
`otherManagedDemandKWh`. `drawKW` is subtracted from the planning ceiling in
`chargeRoomKW`, the physical room left for battery charging. Every other term in
that room is an hourly mean (background `meanKWh`, hourly solar kWh), so a later
hour subtracts the expected mean draw. The span that contains now subtracts the
measured draw: that load is drawing now whatever the profile expects, and live
control corrects the rest of the hour. Its energy uses the same figure, so the
period's energy and room agree.

### Solar uptake by Modes rank

Devices that take solar surplus and are ranked above a battery in Modes take
that surplus before the battery does. Per hour:

- surplus = PV forecast − background − ordinary managed draw;
- walk the devices ranked above each battery in Modes order; each takes the
  lesser of what is left and its own cap;
- the result enters the battery solve as reduced battery solar, capped by the
  hour's surplus. It is never unconditional demand.

Device caps:

- On/off with "Run on solar surplus": its rated draw, in hours where the surplus
  covers it.
- EV charger with "Charge on solar surplus": only while the car is plugged in now,
  up to its charge rate and its remaining need.
- Thermostat with "Use solar surplus": a new lift-energy learner.
- Water heater: excluded until an energy source that does not come from
  temperature exists.

## Slices

1. Ordinary managed draw: `lib/loadForecast/`, the port, persistence behind
   it, and the daily budget's learned profile as the better source.
2. Solar uptake of solar-surplus devices ranked above a battery.
3. Thermostat lift-energy learner.
4. Weather and energy-signature scaling of the learned profile.
5. A per-task option for Smart tasks.

Daily-budget learning with the budget off is separate work in
`lib/dailyBudget/` learning.

## What is implemented

The foundation of slice 1. `createManagedLoadForecastSource` in
`lib/loadForecast/managedLoadForecast.ts` answers with persistence for every
span, and the battery horizon reads `energyKWh` and `drawKW` through the port in
place of its former standing draw. Plans are identical to before.

The learned-profile source of slice 1 is not implemented. It needs the daily
budget to give an expected managed kWh per local hour for the same loads the
horizon forecasts. Against that:

- Magnitude. The stored profile is weights summing to one, blended by
  confidence and scaled by the planning weight for managed usage; the stored
  hourly series are a high and a low quantile. None is an expected kWh per hour.
  A per-hour mean can be derived in `lib/dailyBudget/` from the in-memory power
  tracker window it already reads for its observed hourly series, without a new
  stored value.
- Axis. The learned profile reads the net split, where managed energy is capped
  at the hour's net import, so an hour where solar covers a managed load records
  less than the load drew. The horizon models managed demand gross and subtracts
  solar separately. The tracker's gross managed energy per hour gives the right
  axis for the derived mean.
- Population. This decides the source. The daily budget's managed usage sums
  managed Main-home devices with Power-limit control on, storage and generation
  excluded. It includes Smart task devices, so their past energy would be
  counted again on top of their bookings. It excludes managed devices with
  Power-limit control off, which the battery's background also excludes, so
  their draw would be in neither. The aggregate cannot be split by device.

Two sources resolve the population, and the choice is the owner's:

- the daily budget's aggregate, accepting the Smart task overlap and the gap for
  managed loads with Power-limit control off; or
- the power owner's per-device hourly energy (32 days of hourly history),
  filtered by id to the ordinary set. It is measured gross and per device, so it
  can leave out batteries, unmanaged loads and current Smart task devices. It
  still holds a device's past draw from earlier Smart tasks, and it is power
  state rather than daily-budget state.
