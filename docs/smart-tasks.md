---
title: "Smart Tasks: Schedule EV Charging & Heating by a Deadline"
description: Use PELS Smart tasks to charge, heat, or prepare a managed device by a specific time using the best available times.
---

# Smart Tasks

Smart tasks tell PELS that one device should reach a target by a ready-by time.

PELS plans the cheapest available times before the ready-by time. With price-only home control it uses electricity prices and the device’s own readings. With a whole-home meter it can also account for the daily budget and house power limits. The plan shows when the device should run and whether PELS expects it to reach the goal in time.

## What Smart Tasks Are For

Use a Smart task when the timing matters for one device:

- Charge an EV to a target battery percentage by 07:00.
- Heat a room to a target temperature before people wake up.
- Heat a water heater before a period when hot water matters.
- Deliver 6 kWh overnight to a water heater on a relay, when it has no temperature reading of its own.

For an on/off device you want to run for a number of hours, set the energy to match: 3 hours of a 2 kW heater is 6 kWh. The form shows how long the device runs for the amount you enter. A device that does not measure its own power can use **Energy used when on** from its Advanced settings in Homey, also in a home without a meter. Repeat the task daily with a schedule.

If you only want the whole home to spend more energy during cheap hours, use [Daily Energy Budget](/daily-budget) instead. If you want a fixed number of cheap hours without a target, use [Book Cheap Hours With Flows](/how-to-book-cheap-hours-with-flows).

## How a Task Is Created

The quickest way is **New smart task** on the **Smart tasks** page: choose a managed device, set the goal and ready-by time, and PELS previews the times it plans to use and the estimated cost before you create the task. On a device’s own page, **Temporary > Smart task > Add** opens the same form. Once the device has a task, that row links to it. A device carries one task at a time, so choosing a device that already has one opens that task instead.

The preview also says what happens to the device **When the task is done**, from the device's own settings (see [Power-Limit Control and Tasks](#power-limit-control-and-tasks)). **Change** opens those settings without losing what you have typed.

For tasks at fixed times, open **Settings → Schedules → New schedule**, choose **Smart task**, and set the device, goal, creation time and ready-by time. Run it once or repeat it on the days you choose. Each occurrence replaces the device's current task and uses exactly the extra permissions set in the schedule. A permission left off in the schedule is off for that task, even if the previous task had it. Switching a schedule off stops future creations; a task it already created stays active.

Use Homey Flow action cards for event-based creation, such as plugging in a car, or when other Flow conditions should decide whether to create the task:

| Action card | Use for |
| --- | --- |
| **Add charging task** | EV chargers with a battery target and ready-by time |
| **Add heating task** | Temperature devices with a target temperature and ready-by time |
| **Add energy task** | On/off devices and EV chargers with a live power reading, with an amount of energy (kWh) and ready-by time |
| **Clear smart task** | Removes the active task for the selected device |

The ready-by value is written as local time, for example `07:00`. PELS stores the next matching future time when the Flow runs. It does not automatically repeat the same task every day unless your Flow runs again.

The **Create smart task** widget is for one-off dashboard creation without a Flow. It offers managed heating devices and EV chargers, with quick targets and ready-by times. Energy tasks for on/off devices are created from the Smart tasks page or the Flow card. Choose a target and **Start**, or choose **Customize** to set your own goal and ready-by time, preview the scheduled periods and cost estimate, then create the task. If the preview says **Cannot finish**, the widget warns that the goal may not be reached in time. You can edit the task or choose **Create anyway**; the task still respects your power limits. See [Dashboard Widgets](/widgets) for the full widget set.

## What PELS Plans

For each active task, PELS evaluates:

- the target
- the current observed progress, when available
- the ready-by time
- published price periods before the ready-by time
- the device's expected or learned energy delivery
- the daily budget and enabled house power limits
- the device priority and normal admission rules

The Smart task plan uses the price source’s whole hours or 15-minute periods and prefers cheaper periods. When prices cover the time from now but fall short of the ready-by time, PELS can book the priced work and plan the remainder around available power. The remaining schedule can change as more prices arrive.

On an eligible charger's device page, under **Charging**, **Avoid charging breaks** keeps Smart task charging together. It works with hourly and 15-minute prices. PELS joins charging runs when that raises the planned cost by no more than **Extra cost allowed per avoided break** for each break it avoids. Leave the amount empty for **Automatic**, which values each avoided break at 1 kWh at the plan's average price. It moves energy from a later run rather than adding extra charging. The setting is off by default. With 15-minute prices, turning on **Managed by PELS** for a charger in setup also turns on **Avoid charging breaks**, and **Setup & recommendations** offers it for a managed charger where it has never been set. Once you switch it off or dismiss that recommendation, PELS leaves it off.

Power limits, higher-priority devices and the task's target still apply.

Some settings, such as **Avoid charging breaks**, take effect on the next plan: a new task, or a task whose goal or ready-by time you change. A task already planned keeps its schedule until then.

When several Smart tasks want the same period, PELS plans the highest-priority device first. The next task uses only the power and budget still available: it may share the period when both devices fit, move to another period, or warn that it cannot finish. Give the devices different priorities when their order matters.

![Smart task plan showing scheduled periods, expected progress and the power guarantee](screenshots/deadline-plan/480.png)
*Figure 1. A Smart task plan answers two questions on two charts: when the device will run and at what price, and whether it will reach its target in time. Tap or drag across the chart for each period’s readout.*

## Understanding the estimate

**About this estimate** separates the power reserved for the task from the energy it is expected to need:

- **Guaranteed power** is the minimum planning power for scheduled operation. Individual periods may reserve more. It depends on background usage and higher-priority devices following their forecasts; house power limits still apply.
- **Latest power reading** is what the device last reported, not the power promised for a future period.
- The priority explanation shows which devices are ahead of this task. **Learning details** describes the energy estimate used to predict progress. Energy tasks count delivery directly and show **Measurement details** instead.

A power guarantee is not a guarantee that the device reaches its target: the outcome also depends on how much energy it needs and whether it accepts the planned power. Extra available power can help it finish sooner. **Review power guarantee** lets you preview the effect of permissions before saving; **Change target or deadline** changes what the task needs to achieve.

## Why the Plan Changed

PELS shows what triggered each replan:

- On the **active task** page, the **Recent plan changes** panel lists the reasons in order, most recent first — for example *Tomorrow’s prices published*, *Rate estimate refined*, or *Schedule revised — daily budget shifted*.
- On a **past task**, the **What changed** card on the history-detail page tells the same story for the finished run.

The panel collapses itself when every revision came from a Flow card (the user already knows what they did).

## Power-Limit Control and Tasks

While a task is active, a period outside its plotted plan can mean two different things: the task can finish without that period, or the task keeps the period even though the forecast left no room for energy there. A task keeps such a period when it is cheaper than the periods it plans to use, or when it cannot reach its target otherwise. Room heating also keeps its periods once it has started (see [Room heating keeps going](#room-heating-keeps-going)). The task promises nothing for that period, but the device runs if power turns out to be available.

| Device setup | The task defers this period | The task keeps this period without planned energy | The task planned this period |
| --- | --- | --- | --- |
| **Power-limit control on** | PELS normally holds the device off. A device can still follow its [everyday target](#everyday-targets-between-task-periods). | The device runs when power turns out to be available, within enabled house power limits. | PELS gives the task an opportunity to run within enabled house power limits and normal admission rules. |
| **Power-limit control off** | PELS limits it as set under **Power**, for example by turning it off. | The task makes the device available; it runs when power turns out to be available. | PELS makes the device available for the planned task period. |

In a period kept without planned energy the task does not limit or pause lower-priority devices to make room. It uses only power that is actually free.

Unless the task may **limit lower-priority devices**, its plan leaves room for them. It always leaves room for higher-priority devices. For each device, PELS sets aside the most it has used at that time of day in the last month, so the plan also holds on a heavy day. For a heater, that is adjusted to the expected outdoor temperature when [Weather insight](weather-insight.md) is on. Until PELS has measured a device for about a week, the plan leaves room for its full power. It does the same for a higher-priority device whose own Smart task has no plan yet. If the lower-priority devices still need more than that, PELS turns the task's device down first, but not below its lowest power level. It plans the missing energy into the periods that remain.

For EV charging, a common setup is to keep the charger managed by PELS but turn power-limit control off. This prevents ordinary run-when-power-is-available behavior when no active task controls the charger. An active task can still charge in a period it keeps without planned energy when power is available; turning power-limit control off does not restrict charging to only the periods shown in the plotted plan. A deferred period is different: PELS keeps the device off during that period.

### Everyday targets between task periods

With a whole-home meter and **Power-limit control** on, a device can follow its usual setting while a Smart task waits for a more demanding goal. This applies once the task has a plan, in periods it left open.

- **Heating** can follow the current mode at 20°C while a task waits to heat the room to 22°C. A water heater can also follow its mode between bookings.
- **Cooling** works in the other direction. The mode can keep the room at 24°C until the task starts cooling it to 21°C.
- **EV charging** can follow [**Charge to a battery level**](/ev-charger#step-5-optional-charge-to-a-battery-level) at 50% while a task waits to charge to 80% by 07:00. With this setting off or at 100%, ordinary charging goes on until the car is full or reaches its own charge limit. Neither setting starts charging between bookings.

The usual power limits, priority, price and solar settings apply. Running earlier can cost more, and the device might still be short of its everyday target when a booking starts. The task plans from the latest reading. If the car goes from 40% to 50% early, the next plan has 30 percentage points left to reach 80%. Overview shows what the device is doing. The task chart shows only what the task planned.

When you create or edit a task, PELS points out if the goal matches the everyday target or asks for less. You can still save it. In that case the task keeps its usual pauses. Tasks in kWh also keep their usual pauses.

### Room heating keeps going

A room loses heat when its heater stops, so a heating task with a target below 35 °C runs in one stretch. PELS still picks the cheapest periods to start in. Once heating has started, the task keeps the target until the ready-by time, also after the room has reached it. In periods without planned energy the heater uses only power that is actually free, and never limits or pauses other devices. When power is short, device priority decides which heater runs first.

The task pauses only when a later planned period is at least 15 % cheaper and the planned periods that are left can still finish the job. Mode schedules with **Have devices ready by then** follow the same rule. Water heaters, with targets of 35 °C or more, heat in the cheapest periods and can return to their mode target between them.

### When the task is done

A task stays active until its ready-by time. Once the device reaches the goal, the task holds it back outside its bookings. Room heating keeps its target once it starts. During a booking, a more demanding mode target still applies. If the device moves away from the goal, the task plans a top-up in its cheapest remaining periods.

A device set to **Run on solar surplus** or **Charge on solar surplus** can still use surplus power during a pause. What it takes counts toward the task. While a Flow’s **Start temperature override for device** is in effect, the task leaves the device alone. It then carries on with the time left.

For a charging task with a percentage target, PELS pauses the charger when the battery level is unknown or has reached the target, even when solar power is available. Once the car has reached the target, the task stays done until the level drops more than 3 percentage points below it: with 80%, it charges again at 76%. A parked car loses a little charge, and this keeps the charger from restarting for every point. Unplugging starts afresh. If the level is missing, the charger card explains how to confirm the car, check its reading in Homey, or send the level with the **Report battery level for charger** Flow card when no car is selected.

After the ready-by time, the device's own settings decide again: the task page's **When the task is done** card says what they do.

| Device settings | What the card says |
| --- | --- |
| **Power-limit control** on | PELS turns the device on whenever power allows, even after it was turned off elsewhere (for example a charger paused in its own app). |
| **Power-limit control** on, with **Leave off until turned on again** | PELS turns the device on whenever power allows, unless it was turned off elsewhere. |
| **Power-limit control** on, with a solar-surplus setting such as **Run on solar surplus** | PELS runs the device on your solar surplus. |
| **Power-limit control** off, with **Only PELS starts this device** | PELS keeps the device off until a smart task needs it. If it is started elsewhere, PELS turns it off again. |
| **Power-limit control** off | At the ready-by time, PELS limits the device as set under **Power**, such as turning it off. After that, PELS does not start it, and leaves it running if it is started elsewhere. |

**Change** on the card opens the device page at **Power-limit control**. **Only PELS starts this device** appears there while **Power-limit control** is off if the device has had a Smart task or needs the setting for shared Zaptec current control.

## Budget and Task Interaction

Smart tasks compose with the rest of PELS — every layer keeps working underneath the task:

- **Peak demand target**, when enabled, applies to average import over the selected hourly or 15-minute period.
- **Grid import limit**, when enabled, limits current grid import. Either limit can be used on its own, both can apply, or both can be off. Price-period length and capacity averaging period are separate settings.
- **Daily budget** holds the task to a sensible pace when the day is already running hot.
- **Priority** decides which devices get room first when something has to wait.
- **Price-based temperature shift** keeps adjusting normal targets; a heating task target becomes the readiness target for that task.

## Letting a Task Push Harder

By default a Smart task stays polite: it keeps to the daily budget and never takes power from devices you have ranked higher or equal. If a task is **At risk** of missing its target and the deadline matters, you can grant it extra leeway.

Four places set these permissions:

| Where | Use for |
| --- | --- |
| **Smart task page → Review power guarantee** | Turning a permission on **or off** for an existing task, with the estimate re-priced under the change before you save. |
| **Smart tasks page → New smart task → Extra permissions** | Granting any of the three while creating the task (**limit lower-priority devices** only for devices with power levels). The preview is priced with them. |
| **Create smart task** widget | Granting any of the three while creating the task (**limit lower-priority devices** only for devices with power levels). |
| **Set what a smart task may do** action card | Granting a permission from a Flow — for example only once a task reports **At risk**. |

| Permission | What it allows |
| --- | --- |
| **go over today's budget** | The device may keep running during its planned periods even when the daily budget would normally pace it down. The daily budget is a soft, price-shaped target, so this lets the task run past it. |
| **limit lower-priority devices** | The task may limit lower-priority devices that are **currently drawing power**, turning them down or off, so it gets the power it needs. Devices at the same or higher priority are never touched. The cost is that devices you ranked lower can be held back longer, whether or not they have a smart task. |
| **reserve power so this task can start sooner** | PELS reserves the power the task needs to start, so it can start sooner. A device that needs a clear block of power to begin, such as an EV charger or a water heater, cannot start on scraps, so lower-priority devices are not turned back on until it has started. Nothing is switched off to make room, and devices at the same or higher priority are never affected. The cost is that devices you ranked lower can be held back longer, whether or not they have a smart task of their own, so use it for a task that matters more than they do. |

The Flow card also asks when the permission applies:

| When | Effect |
| --- | --- |
| **at no time** | The permission is off. |
| **while it's scheduled to run** | The permission applies during the task's planned periods, and stays set until you change it or clear the task. |

The task editor’s **Extra permissions** toggles and the **Create smart task** widget set the same thing as **while it's scheduled to run**; switching a toggle off is the same as **at no time**.

**limit lower-priority devices** is offered only for devices with power levels, such as a water heater with several heating steps. It works on its own: it makes room by turning down lower-priority devices, within enabled house power limits and today's budget. To let the task use more than today's budget allows, also turn on **go over today's budget**. Editing a task only changes the permissions the page shows you — with one exception: a permission that can have no effect on the device may be dropped when you save.

Use **Review power guarantee** to preview permission changes before saving. If no plan inputs are available yet, the action is labelled **Edit task**. Changing only the permissions re-plans the task and keeps the current run going. Use **Change target or deadline** to change the goal or ready-by time; that starts a new run, and the run so far moves to **Past tasks**.

Two things stay true no matter what you grant:

- All three permissions respect the enabled house power limits. They do not raise the **peak demand target** or **Grid import limit**. If a task still cannot finish, review its target, ready-by time, competing loads and the reason PELS gives.
- Permissions persist once you grant them and can affect scheduled operation even while the task is **On track**. Limiting lower-priority devices and reserving startup power apply in periods with planned energy. A period kept without planned energy uses free power only; it does not take power from lower-priority devices.

### Example: a water heater that must be ready

A water heater is set to reach 65 °C by 07:00 with cheap overnight periods scheduled. Someone showers at 21:00 and the tank drops well below target, leaving the morning short. To keep mornings covered, grant the task any of its permissions:

- **go over today's budget** so the heater can reheat during its planned periods even if the day's budget is tight.
- **limit lower-priority devices** so it can claim power from loads you care about less.
- **reserve power so this task can start sooner** so PELS reserves the power the heater needs to start, instead of letting smaller loads take it a slice at a time.

You can grant the leeway as a standing setting once the task exists — open the task and use **Review power guarantee** — or only when time is short. Pair **Smart task time is running low** (for example, 2 hours left) with **Smart task status is At risk** so a Flow grants the permission late — only when a task actually needs the help.

The **Held-back devices** dashboard widget uses the same create engine for a narrower case: a device PELS has kept below its target temperature or battery level for 15 minutes can get **Let it run now**, which creates a short Smart task with budget leeway and permission to take room from lower-priority devices. It never raises your house power limits. A device that already has its own Smart task does not get the button: that task is what brings it back.

## Different Targets Can Be Useful

A mode target, a boost setting, and a Smart task target do not have to be the same value. They describe different intent:

| Setting | What it means |
| --- | --- |
| **Mode target** | The normal target for the active mode, such as Home, Night, or Away. |
| **Boost setting** | A temporary extra push, such as cheap-hour temperature boost or charge boost when a battery is low. |
| **Smart task target** | A one-off readiness goal by a specific time. |

That separation is often useful. For example, a room can normally sit at 18 °C in Night mode, use cheap-hour boost when prices are low, and still have a task to reach 21 °C by 06:30. An EV charger can have a low charge-boost threshold for basic readiness while a charging task aims for a higher target before a trip.

For many homes, this is the useful combination:

1. Power limiting respects the house power limits you enable.
2. Daily budget shifts whole-home usage toward cheaper hours.
3. Smart tasks reserve attention for specific devices that must be ready.

## Energy tasks

An energy task asks PELS to deliver an amount of energy to a device before the ready-by time, for example `6 kWh` by `06:00`. It works with plain on/off devices such as a water heater switched by a relay, and with EV chargers. For an EV charger, you can choose an energy target whether or not you have a linked car or battery reading. The target counts electricity supplied through the charger, including charging losses; it does not promise a final battery percentage.

Progress is the energy the device takes after the task starts, counted from its power readings. PELS then plans exactly like any other Smart task: it spreads the remaining energy over the cheapest periods before the ready-by time, within enabled house power limits and, unless you allow more, the daily budget, and switches the device off once the energy has been delivered.

Which devices can take one: plain on/off devices and EV chargers, including chargers with current control. Other stepped loads, thermostats and other devices with a target temperature are not eligible. The device also needs a live power reading, its own power measurement or Homey Energy's live figure for it. A device that only reports a cumulative energy meter is not offered, because its power figure lags behind switching it on and off.

**For an EV charger**, open **New smart task** while the car is plugged in. If PELS has live charger power and no battery level, choose an energy target such as `20 kWh` by `07:00`. The **Create smart task** widget offers the same kind of task with one-tap choices from `10 kWh` to `40 kWh`. If the picker offers a battery target and you specifically want kWh, use the **Add energy task** Flow card. Existing energy tasks can be viewed and edited in the settings UI. If the car stops accepting charge before the requested energy is delivered, the energy task can end as missed even if the car is full.

In the charger's **Charging** settings, enter **Usable car battery capacity** for
the car usually plugged in there. You can also set the capacity for a car in
the charger's **Car** section. When PELS matches that car to a charger, the
car's setting takes precedence. Percentage tasks use the configured capacity
and assume 90% AC charging efficiency. If neither capacity is set, PELS uses
its learned rate. An energy task always uses the kWh amount you enter.

**Pause when the home battery supplies power** is off by default. When enabled,
EV Smart tasks pause if available home batteries report more than 500 W of
discharge. PELS can try again in the next scheduled period. If your battery
usually powers the house in the evening, the task may wait long enough to miss
its ready-by time. The pause uses the last accepted readings from available batteries.
A battery with **Pause scheduled discharge for EV charging** turned on stops its
scheduled discharge for the task instead, so its discharge does not pause the task.

A task starts when it is created. For a nightly task, use **Settings → Schedules** to create it at 22:00 with ready-by `06:00`. A Flow running **Add energy task** at 22:00 works too. Running that card again for the same ready-by time keeps the energy already delivered; a new night starts from zero.

A device that switches itself off when it is done stops taking energy. A water heater's own thermostat does this once the tank is hot. When the device takes no power for about 15 minutes while its task is scheduled and PELS lets it run, the task shows **At risk** with the reason "Device stopped taking power", and it can end as missed even though the tank is full. Pick an amount the heater actually takes on a normal night, or treat that outcome as "the tank was already hot". From then on the task stops holding its scheduled periods for itself, so other Smart tasks can take them at the next hourly re-plan. It holds them again when the device draws power, and also after a period the task does not keep or a moment PELS holds the device back: the next time PELS lets it run, the device gets another 15 minutes before they are freed again. The task stays **At risk** for that reason until the device draws power again; PELS limiting the device in the meantime does not change it back to **On track**.

## Status and History

The Smart tasks view shows current tasks and past tasks. Flow cards can also react when the saved status changes.

| Status | Meaning |
| --- | --- |
| **Waiting for a plan** | PELS has stored the task. The reason line says whether it is waiting for its planning turn or for usable prices. |
| **Paused — unplugged** | EV only: the charging task is paused because the car is unplugged or the session ended. The plan resumes when the car is plugged back in. |
| **Paused — not managed** | **Managed by PELS** is off for the device, so PELS is not planning anything for it. The task is kept, not deleted: turn **Managed by PELS** back on and the plan resumes on the next cycle. |
| **Paused — prices off** | **Respond to prices** is off, so PELS plans no Smart task. The task is kept: turn the switch on under **Settings → Price-aware devices** and it is planned again. |
| **On track** | PELS currently expects the task to reach the target — including when the plan is ready but the first scheduled period is still in the future. |
| **At risk** | PELS has a plan, but there is limited time or room left, or the device itself is holding delivery back: it stopped taking power while PELS let it run, or (EV) the car is delaying charging on its own schedule. PELS limiting the device for a house power limit, the daily budget or a higher-priority device does not change the status on its own: the plan already accounts for it. |
| **Cannot finish** | PELS does not currently see enough usable time or energy delivery before the ready-by time. |
| **Device idle** | The device stopped short of the target on its own while PELS allowed it to run: a metered on/off device stopped taking power, or a car stopped at its own charge limit. The task keeps trying and continues when the device takes power again, for a car once you raise its charge limit. |
| **Satisfied** | The observed target is already met. For a heating or charging task, if a later reading drops below the target before the ready-by time, PELS returns to tracking it; delivered energy only ever goes up. |

When the car's own charge limit is below an EV task's target, PELS plans the task to the car's limit. For example, an 80% task on a car limited to 70% books energy for 70%, and the task shows "Car stops at 70%". When the car stops there the task shows **Device idle**, not met, and ends **device_idle** if the car is still at its limit at the deadline. The goal field says so while you set the target, and the task's progress counts to the car's limit. PELS uses only a limit reported by the car's Homey app, the charger or a Flow; a limit it only guesses from where the car stopped before never changes the plan. Raise the limit in the car and the task plans to the higher level, up to your target. A car unplugged before it reaches its limit shows **Paused — unplugged**. After the task ends, a charger with **Power-limit control** on stays off at that limit.

If no active task is stored for a device, that device simply has no Smart task status.

Use **Smart task status changed** for notifications after PELS saves a new status. Use **Smart task ended** when you want an alert after the task run concludes.

### Outcomes

The **Smart task ended** trigger fires once when a task run concludes, with an **Outcome** tag:

| Outcome | What it means |
| --- | --- |
| **succeeded** | The task reached its target by the ready-by time. |
| **device_idle** | The device stopped short of the target on its own while PELS allowed it to run and had not started again by the ready-by time, for example a water heater whose thermostat cut out because the tank was hot, or a car that stopped at its own charge limit. History shows how many kWh an energy task delivered, or where a car stopped. |
| **missed** | The task ended below target. The history entry names what held it back, such as too little time or available power, the daily budget, or the car's own charge limit. |
| **abandoned** | The task was finalized before it could complete — either because **Clear smart task** ran (manually or from another Flow), or because the device stopped reporting for about an hour while the deadline was still in the future. |

Filter on the tag when only some outcomes should notify. Use `Outcome = missed` for misses and include `Outcome = device_idle` if you also want an alert when a device stops below its target on its own. An **abandoned** outcome is usually not a planning failure — it means the situation changed before the task could complete.

Three things that look like an abandonment but aren't:

- A *briefly* unplugged EV shows the **Paused — unplugged** status and resumes when plugged back in. Only an unplug that lasts past the abandon grace window finalizes the task as **abandoned**.
- Turning **Managed by PELS** off for a device does not delete its smart task. The task shows **Paused — not managed** and waits. Turn the switch back on and it resumes. If the ready-by time passes while it is still paused, the run ends as **missed** — or as **abandoned** when PELS never recorded a reading for the device during that run, which is the same rule every other unfinished run follows.
- A new smart task that replaces an in-progress one produces an internal `replaced` outcome. The **Smart task ended** trigger is intentionally suppressed in that case so the new task isn't shadowed by an ended-trigger for the old one.

## If a Task Missed

When the **History** view shows a missed entry, PELS surfaces at most one recourse button. The button reads **Review device** unless the daily budget was the last thing holding the task back, or the car itself was: a car that stopped at its own charge limit or delayed charging on its own schedule gets no button, because no PELS setting changes the car. The cause sentence names that last blocker, plus the earlier one that held delivery back longest.

| Recourse button | What happened | What to do |
| --- | --- | --- |
| **Lower daily budget** | The daily energy budget ran out before the ready-by time. PELS had periods scheduled but the budget cap closed those periods down. | Lower the daily budget so future days reserve usable power earlier — in the **Budget** tab or via the **Set daily budget** Flow card. Raising the **peak demand target** is not the right answer: the peak demand target reflects your grid tariff step, not a tuning knob. |
| **Review device** | Any other last blocker: the device stopped taking power, not enough available power was left, a higher-priority device took the room, or the plan did not leave enough time. | The button deep-links you to the device-settings overlay. Check stepped-load planning power, target temperature, priority, **What PELS does when limiting this device**, and the Flow wiring that reports state back to PELS. |
| (no button) | The car stopped at its own charge limit, or delayed charging on its own schedule or smart charging. | Raise the car's charge limit, or turn off its own charging schedule, in the car. |

If the same device misses repeatedly, treat it as a tuning loop:

1. Read the cause sentence on the history-detail card.
2. Apply the recommended recourse.
3. Compare the next run.

If the task needs more room only on the run before the deadline, **Set what a smart task may do** can grant *go over today's budget* or *limit lower-priority devices* permission for the scheduled periods — see [Letting a Task Push Harder](#letting-a-task-push-harder).

For **abandoned** runs, the usual answer is that there is nothing to fix. Only investigate if the abandonment was unexpected — for example, a Flow you didn't expect ran **Clear smart task**, or an EV unplug event fired when the car was still connected.

## Practical Examples

### Charge an EV by morning

For one morning, choose **New smart task** on the **Smart tasks** page. For a regular departure, use **Settings → Schedules → New schedule → Smart task**. To start the task whenever a car plugs in, create this Flow:

| Flow part | Card |
| --- | --- |
| **When** | Charger or car app: plugged in |
| **Then** | PELS: **Add charging task** |

Set the target battery percentage and ready-by time, for example `80 %` by `07:00`.

Recommended charger setup:

- **Managed by PELS** on
- **Power-limit control** off by default to prevent ordinary run-when-power-is-available behavior when no active task controls the charger. An active task may still charge in a period it keeps without planned energy; see [Smart Tasks](/smart-tasks#power-limit-control-and-tasks).
- **Only PELS starts this device** on, if the charger should charge only for a task. A charger that starts a session by itself when the car is plugged in is turned off again, so the car charges only in the periods the task keeps. It appears on the device page, under **Power-limit control**, once the charger has had its first Smart task. For chargers sharing a Zaptec installation, **Charging current** also links to this switch when it’s needed for built-in control.
- Current control configured as described in [Configure an EV Charger](/ev-charger): built-in control for a supported charger, otherwise a current-control Flow.
- A battery level for the car: a selected car, the charger's own reading, or a battery-reporting Flow

### Heat a water heater on a relay overnight

Under **Settings → Schedules**, create a Smart task schedule for the relay at `22:00`, repeating on the nights you need it. Choose an energy target, for example `6 kWh`, and ready-by `06:00`. A time-triggered Flow using **Add energy task** is another option. PELS runs the relay in the cheapest periods before 06:00 until the heater has taken 6 kWh. As with a charger, keep **Power-limit control** off for the relay so PELS does not run it on available power between tasks; while a task is active, the task decides when it runs either way. See [Power-Limit Control and Tasks](#power-limit-control-and-tasks).

### Heat before a known time

Under **Settings → Schedules**, create a Smart task schedule for the temperature device at `20:00`. Set the target temperature and ready-by time, for example `21 °C` by `06:30`, and choose the days it repeats. Use the **Add heating task** Flow card instead when a Homey event or condition should create it.

This is useful for rooms or water heaters where the exact ready time matters more than simply reacting to the current price level.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| The task stays pending | Check that **Respond to prices** is on under **Price-aware devices** and that your price source has published a price for the current period. |
| The EV task does not change charger current | Confirm the charger's **Control model** is **Automatic**, EV 1-phase or EV 3-phase. Check the control method selected for the charger: built-in device control, or a current-control Flow using **EV charger current (A)**. See [Configure an EV Charger](/ev-charger). |
| The device starts in a period outside the plotted task plan | The task keeps that period without planned energy, because it is cheaper than the planned periods, the task cannot finish otherwise, or room heating has already started. It runs there when power is available. In a deferred period the device can follow its [everyday target](#everyday-targets-between-task-periods). With no active task controlling the device, **Power-limit control** on allows normal run-when-power-is-available behavior. |
| The task cannot meet the target | Check target size, ready-by time, planning power/current, daily budget, and device priority. |
| A completed task starts tracking again | This is expected if a fresh reading drops below the target before the ready-by time. |
| A thermostat cannot be chosen for a Smart task | Check **When the temperature changes outside PELS** on the device's page. With **Keep the new temperature**, the device cannot take a Smart task. |

For problems beyond Smart tasks — capacity, budget, or missing data — see the full [Troubleshooting guide](/troubleshooting).
