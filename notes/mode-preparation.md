# Mode preparation

A mode schedule can have heating devices ready when the new mode starts. Schedule Home
for 08:00 and turn on **Have devices ready by then**. Preparation can start earlier. The
mode still changes at 08:00.

## Which schedules and devices take part

PELS starts with the earliest eligible mode schedule within six hours. It can prepare
across another scheduled mode change if the later schedule's condition accepts both
the current mode and every earlier destination on the way. A schedule with preparation
off still counts as an intervening mode change. It adds no preparation deadline.
Two schedules at the same time end the chain there, because either could run.
Pausing mode schedules also pauses preparation.

Preparation applies to managed heating devices in Main with standing command authority
and saved targets in the relevant modes. A higher target creates a milestone at its
mode change. Targets are normalized to the heater's supported range and step. A user
Smart task on the same heater keeps its own goal and ranks first when both cannot be
met. A temperature override or manual hold takes precedence while active, and
preparation can resume when it ends.

## How heating is scheduled

For a heater with a power reading and price optimization on, PELS plans preparation
as a soft temperature Smart task. It uses the heater's learned rate, forecast capacity,
daily budget and price intervals. Energy for a later milestone can land before an
earlier one when the later gap is tight or the earlier hours are cheaper. PELS raises
the temporary target for that earlier leg while keeping each mode's saved target.
The calculation assumes heat carries forward between intervals. Live observations
can prompt a top-up. A deadline can still be at risk when there is too little time,
power or budget. Without future prices the leg aims for its own mode's target, marked at
risk, and PELS tries again a few minutes later.

Once heating has started, the leg keeps its target until its mode change, in periods
booked at 0 kWh that run on free capacity only. It pauses only when a booked period with
energy still ahead is at least 15 % cheaper and the bookings can finish the need. With
several milestones each stretch runs to its own mode change, so the heater holds its
target between them. User Smart tasks follow the same rule; see "Room heating runs in one stretch" in
`notes/deferred-load-objectives/README.md`.

When PELS accepts a preparation milestone without a learned heating rate, its window
opens two hours before that milestone's deadline, or immediately if less time remains.
The resulting heating can teach PELS the rate, and the full target may take longer
than two hours. Learning a rate leaves the accepted start in place.
While the heater is learning, an active user Smart task takes priority. Otherwise
it heats toward the earliest preparation milestone whose window has opened.

Only the active leg can raise the setpoint. Outside its claimed intervals the heater
follows the current mode and its ordinary temperature policy. Preparation has no rescue
permissions, budget exemption or extra control authority. The active leg books
capacity at the device's regular priority. Later legs book capacity when they open.
In Main's price-only mode,
a heater follows price-only preparation if it already has temperature price control.

Heaters without a power reading, and heaters with price optimization off, use fixed-start
preparation. They start at the deadline minus the learned lead, with two hours as the
fallback when PELS cannot estimate the lead. They can also prepare for a later target
across an eligible intervening mode change.

## Handoff and reporting

The schedule still changes mode through the ordinary schedule action. When the action
is resolved, PELS checks the actual mode and queues the next leg. The device follows
ordinary current-mode control while it waits for that leg's first plan. The planner
gives one device a fresh allocation per 30-second lifecycle tick, so several heaters
can take several ticks to hand off. On restart PELS checks the schedule receipts and
the actual mode before continuing. A schedule receipt prevents
replaying a mode action. While Smart tasks are paused because their stored tasks
could not be imported yet, mode preparation pauses with them, and its plan says
so instead of listing no device; the schedules still change mode. Preparation
starts once the import completes.

Under **Save as current mode target**, preparation writes its temporary target like
any Smart task, by the same rule: while the task's temperature decides the heater's
setpoint, an outside setpoint change is not saved as the mode target
(`observed_temperature_mode_update_skipped_while_task_holds_target`), and PELS
brings the heater back to the preparation target. A preparation in a pause hands
the heater no temperature, so the mode target decides there and an outside change
is saved. Use a temperature override to set a different target for now.

The **Getting ready for Home** panel shows the next mode change and the available
preparation plan. Preparation tasks stay out of the user Smart task list, history,
and Smart task Flow events. The device card can read **Getting ready for Home at 08:00**.

When a schedule runs, PELS counts devices that report at least their scheduled
milestone target minus 0.5 °C. The last result can read **Mode changed. 5 of 6 devices
were ready.** It describes the temperature PELS observed before applying the mode
change.

## Starting from a Flow

**Prepare operating mode** creates a one-off mode schedule with **Have devices
ready by then** on, named after the destination mode (**Home from Flow**). It
behaves exactly like a mode schedule saved in **Schedules**: requests for
different modes coexist and chain like any other mode schedules. A repeat for
the same mode and day replaces that request. A later Flow request removes
finished requests from earlier days. Ordinary mode schedules still apply. A ready-by time uses
Homey's local clock and rolls to tomorrow if today's occurrence has passed or
does not exist. During a repeated hour, only the first occurrence is used. If
tomorrow's time does not exist, the Flow reports an error.
