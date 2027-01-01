---
title: "Homey Dashboard Widgets for Power, Prices & Budget"
description: Pin PELS widgets to a Homey dashboard to watch available power, electricity prices, today's budget and Smart task progress without opening the app.
---

# Dashboard Widgets

PELS ships seven small widgets you can pin to a Homey dashboard. Most show status at a glance and refresh on their own; three are interactive, straight from the dashboard: **Create smart task** creates a task, **Device insight** shows one device and opens or starts its task, and **Held-back devices** releases a held device.

Add any widget from your Homey dashboard's widget picker, then place it where you want.

## Available power

Answers **"how much room do I have right now?"**

![Available power widget showing 3.2 kW now, a bar with the point near 7.0 kW where PELS starts reducing, 3.8 kW available and a price-low chip](/screenshots/widgets/available-power.png)

The widget shows:

- **What the home draws now** and the limit it is measured against, with a bar between them. With room to spare that is the point near which PELS starts reducing loads (**Reduces near 7.0 kW**). While PELS is acting on a limit it is that limit: your main fuse, your grid import limit or the peak demand target, and the current on one phase when that phase is the problem (**24 A on L1**, **Main fuse 25 A**).
- **What PELS is doing about it.** With room to spare the bottom line says how much, for example **3.8 kW available**. While a limit holds something it gives the same answer as the top of the Overview, such as **Holding back 2 devices**.
- **When you are needed.** The line and the bar turn red only when a limit is exceeded and PELS has nothing left to turn down, or when Simulation mode keeps it from acting.
- **Price low** or **Price high** when prices are cheap or expensive (hidden when prices are normal, or when the line needs the space).

It refreshes about every 10 seconds. If no new reading has arrived recently, for example after a restart, during a meter outage, in a quiet stretch between Flow reports on the Flow power source, or while the reading seems stuck on one value, the widget keeps the last known figures, dimmed, and the bottom line reads **No recent power reading**. Once the meter has been silent, or stuck on one value, long enough for PELS to limit devices on that account (about twelve minutes), it reads **No new power readings** and shows no figures. The next new reading returns it to normal on its own. With every power limit off it reads **Power limits off**.

## Electricity price

Answers **"is power cheap or expensive right now, and when will that change?"**

The widget draws the price curve from up to three hours ago (never before midnight) to the last price PELS knows, with the periods PELS counts as cheap or expensive shaded behind it and the two lines drawn across it as faint dashes, so you can see how close the prices come to them. Above the chart it shows:

- The current price and its level: **Price low**, **Price normal** or **Price high**.
- Where the lines are, for example `Cheap at or below 24.60 øre · expensive from 40.90 øre`. When no period on the chart reaches a line, the widget adds how far the prices stay from it, for example `No expensive prices: the highest is 87.84 øre.`, so an unshaded day reads as a choice rather than a gap: PELS only changes the level when the difference is worth giving up some comfort for.
- Until tomorrow's prices are published, a note that the lines can still move. The lines follow the average of today and tomorrow, so they shift when tomorrow's prices arrive.

The levels are the same ones your devices and Flows act on, and they always follow the import price you are billed. Choose **Show** in the widget's settings to draw the import price, the export price, or both. The export price has no levels of its own. You set what counts as cheap or expensive under **Settings > Electricity prices**.

The widget refreshes about every minute.

## Budget and Price

Answers **"where will today land?"**

![Budget and Price widget showing the hourly plan chart with managed usage bars, a price curve, a now-line, and a projected end-of-day total](/screenshots/widgets/budget-and-price.png)

The widget shows today's hourly plan as a chart: managed and background usage against the daily budget, with the cheaper and more expensive hours marked, a now-line, and a projected end-of-day total in kWh and money. Use it to see at a glance whether the day is tracking to plan and which hours are the cheap ones. Choose **Tomorrow** under **Day** in the widget's settings to see tomorrow's plan instead: it shows the planned total for tomorrow, with no now-line.

## Smart task list

Answers **"are my smart tasks on track?"**

![Smart task list widget listing three tasks ranked by attention needed, each with a status chip and ready-by time](/screenshots/widgets/smart-tasks.png)

The widget lists up to three active Smart tasks, ranked by how much attention they need: tasks PELS expects to miss first, then at-risk, then pending, then on-track. Satisfied tasks drop off automatically.

Each row shows:

- Device name and the status chip (for example **Cannot finish**, **At risk**, **On track**, or **Unplugged**).
- The current value moving toward the target (for example `19 °C → 21 °C`), or just the target if the device has not reported yet.
- The **Ready by** time the task is aiming for.

If you have more than three active Smart tasks, a small `+N in Smart tasks` line appears at the bottom — the full list lives in the **Smart tasks** tab inside PELS.

### Tap a task to see its progress

Tap any row to open a compact **progress trajectory**: the planned line (where PELS expects the device to be heading toward its target) overlaid with the measured line (where it actually is so far), against a dashed target reference, with the periods PELS scheduled shaded behind them. A colour-coded legend names each line and the target value, so you can see at a glance whether a task is keeping up with its plan or falling behind.

![Smart task list widget detail: a planned-vs-measured progress trajectory for an at-risk task, with the measured line tracking below the plan toward a dashed target line](/screenshots/widgets/smart-tasks-detail.png)

### Recently ended tasks

Below the active list, a **Recently ended** section shows up to five tasks that finished in the last 24 hours, newest first — whether they reached their target, missed it, or were abandoned — each with an outcome chip and the time it ended. Tap one to see how the run actually played out against its plan. When the list is longer than the widget, scroll it inside the widget to reach the rest.

![Smart task list widget: a Recently ended section listing a succeeded and a missed task, and the trajectory detail of a succeeded EV charge reaching its target](/screenshots/widgets/smart-tasks-ended.png)

The widget refreshes about every 60 seconds.

## Device insight

Answers **"how is this one device doing, and is its task on track?"**

Pick the device in the widget's **Device** setting. The tile shows what the device page's status shows: its state, its figure (temperature against target, or the car's battery level), its power, and the reason when PELS is limiting it. When the device has a Smart task, a block under it shows the goal, the **Ready by** time, the status chip and when it next runs. A task that ended today stays on the tile with its outcome for the rest of the day.

Tap the tile:

- With an open Smart task, including one waiting for its scheduled periods or still building its plan, the tap opens that task's progress trajectory, the same view as tapping the task in **Smart task list**.
- With no open task, the tap starts one for this device, the same steps as **Create smart task** without choosing a device.

A device that cannot take a Smart task shows its status only. The tile grows and shrinks with what it has to show, and refreshes about every 60 seconds.

## Create smart task

Answers **"get this device ready by a time — without building a Flow."**

An interactive widget for managed temperature devices and EV chargers. Select a quick target to see its ready-by time and cost, then choose **Start**. Choose **Customize** instead to set a particular goal and **Ready by** time, preview the plan and confirm. The resolved day is shown so you can check whether the time is today or tomorrow.

A plugged-in charger with live power readings and no battery percentage offers energy targets in kWh. Plain on/off devices, such as a water heater on a relay, use **New smart task** on the Smart tasks page or the **Add energy task** Flow card instead.

The custom preview shows the periods PELS would pick, the estimated cost, and a price curve with the scheduled periods highlighted. Periods can be hourly or 15-minute, depending on the price source. **Extra permissions** lets a task go over the daily budget, limit lower-priority devices (on devices with power levels), or reserve power so it can start sooner. All permissions still respect the enabled house power limits.

![Create smart task widget, step 1: choosing an eligible device](/screenshots/widgets/new-smart-task-1-pick-device.png)
*Step 1 — pick a temperature device or EV charger.*

![Create smart task widget, step 2: quick targets with ready-by times, estimated cost, Start and Customize](/screenshots/widgets/new-smart-task-2-quick-targets.png)
*Step 2 — choose a quick target and **Start**, or choose **Customize** for a particular goal and time.*

![Create smart task widget, step 3: customizing the goal temperature and ready-by time](/screenshots/widgets/new-smart-task-2-set-goal.png)
*Step 3 — customize the goal and **Ready by** time, with optional **Extra permissions**, then choose **Preview**.*

![Create smart task widget, step 4: preview with estimated cost and scheduled periods highlighted on a price curve](/screenshots/widgets/new-smart-task-3-preview.png)
*Step 4 — review the cost and scheduled periods, then choose **Create task**.*

The preview is honest about whether the task can be created:

- **Cannot finish** warns that the goal may not be reached in time. Choose **Edit task** to adjust it or **Create anyway** to let PELS work toward the goal within your power limits.
- **At risk** means creation is allowed, but the task may need most of the available window, or other devices may use the power your limit allows before the deadline.
- **Satisfied** means the device already meets the goal.
- If PELS cannot preview yet, the widget says which input is missing where possible, such as prices, a current reading, or price-aware planning.

This is the dashboard equivalent of the **Add charging task** / **Add heating task** / **Add energy task** Flow cards; see [Smart Tasks](/smart-tasks) for how a task behaves once it exists.

## Held-back devices

Answers **"why isn't this running — and can I let it now?"**

The widget lists the devices PELS has kept below their target for at least 15 minutes, and how long each has waited: a thermostat, heat pump or water heater below its target temperature, or an EV charger below its target battery level (**Charge to a battery level**, see [EV Charger](/ev-charger)). Tap **Let it run now** on any of them to create a short Smart task that brings the device to its target, gives it leeway on today's budget and lets it take room from lower-priority devices. Your peak demand target is never raised: the rescue only clears room underneath it, so a house already pressed against the cap may still make the device wait.

A device PELS limits that is not on the list is named under **Limited, not listed here**, with why: it has no target temperature or battery level, a charger has **Charge to a battery level** turned off or its car has not reported a battery level, it is already at its target, or it has not been held for 15 minutes yet and is listed once it has. When the list has rows, one line under them says which other devices are limited. The **Available power** widget counts every device a limit is holding back right now.

The one row without the button is a device that already has its own Smart task: that task is what will bring it back, and the row says so.

![Held-back devices widget listing devices PELS is holding back, with a Let it run now button on each row](/screenshots/widgets/held-back-1-list.png)
*Step 1 — the held-back list. Every held-back device offers **Let it run now**.*

![Held-back devices widget confirm step, showing the cost estimate and scheduled hours for the rescue](/screenshots/widgets/held-back-2-confirm.png)
*Step 2 — confirm the bounded, budget-exempt run.*

## When to use which

- **Available power** — a constant read on capacity pressure when you run heavy loads (an EV charger, a sauna, a wallbox heater).
- **Electricity price** — to see whether power is cheap or expensive now, and when that changes.
- **Budget and Price** — to see where today's energy and cost will land, and which hours are cheapest.
- **Smart task list** — when you depend on smart-task deadlines; the widget turns red before you'd otherwise notice a miss.
- **Device insight** — to keep one important device, such as the EV charger or water heater, and its task in view.
- **Create smart task** — to set a one-off ready-by goal without opening the app or building a Flow.
- **Held-back devices** — to see which devices PELS has kept below their target, and optionally let one run now.

All widgets read from the same data PELS already maintains for the app itself, so adding them costs nothing in extra polling or device traffic.
