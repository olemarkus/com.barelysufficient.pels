---
title: Homey Flow Cards for Power & Price Automation
description: What each PELS Homey Flow card does and which ones matter most for a working automation setup.
---

# Flow Cards

Flow cards are how PELS connects to the rest of your Homey setup.

Start with the meter reading on **Overview**. If it is missing, check **Settings > Limits & safety > Power source**. Choose **Power meter** and select your **Whole-home meter** when it is available. [Connect your meter](/homey-energy#power-metering-via-homey-energy).

<span id="required-starter-flow"></span>

## When your meter needs a Flow

### Report power usage

If your meter is unavailable in the picker or you calculate net import yourself, set **Power source** to **Flow card**. Whenever the meter updates, use **Report power usage** to send current whole-home power in **watts**. For a home with solar, send net grid import, with negative values while exporting. Check **Overview** for the new reading.

While **Power source** is **Power meter**, PELS reads the meter itself and ignores **Report power usage**. The Flow still runs without errors, and **Setup & recommendations** names it so you can remove the action or disable the Flow.

## Triggers

| Card | What it does |
| --- | --- |
| **Hard cap breach imminent: manual action needed** | Fires when PELS projects that the current period will end above the peak demand target at the current rate and no more devices can be limited. Exposes a `Home` tag naming which part of the home it came from: `Main home`, or the name of the [meter area](/meter-areas). Put it in the notification so you know where to go. |
| **Hard cap breach imminent for at least...: manual action needed** | The same situation, but only once it has lasted the time you choose (from 10 seconds up to 10 minutes, in 10-second steps). If the situation clears inside that time, nothing fires. Exposes the same `Home` tag. Use it when a brief spike is not worth a notification. |
| **Phase current went above a limit** | Fires when the chosen phase's import or export current has stayed above the limit for the chosen time. **Any phase** follows the highest current across L1, L2 and L3. |
| **Phase current went back below a limit** | Fires after an episode qualifies and the current reaches 1 A below the limit or lower. With **Any phase**, every phase must reach that clear level. |
| **Operating mode changed to** | Fires when the current PELS operating mode changes to the selected mode. |
| **Price level changed to** | Fires when the price level changes between Cheap, Normal, Expensive, or Unknown. |
| **Current price is one of today's lowest** | Fires when the current hour is among the selected number of cheapest hours today. |
| **Current price is one of the lowest before a time** | Fires when the current hour is among the selected number of cheapest hours in a window before a chosen end hour. |
| **PELS limited a device** | Fires when PELS switches a device off or observes the temperature setback or lower step it requested. Choose the device or **Any device**. Tags include **Device name**, **Reason**, **Action**, **This hour’s usage (kWh)** and **Available power under home limits (kW)**. A negative value means the home is above its limit. |
| **PELS resumed a device** | Fires when PELS resumes a device it limited during this app run. Choose the device or **Any device**. Tags include **Device name**, **Time limited (minutes)** and **This hour’s usage (kWh)**. |
| **Stepped device target changed** | Fires when PELS wants a stepped-load device, including EV charger control modes, to move to another configured step. |
| **Smart task status changed** | Fires when PELS saves a new Smart task status for a device, such as **On track** to **At risk**. Short mid-hour recalculations do not fire it, and PELS limiting the device for the grid import limit, the peak demand target, the daily budget or a higher-priority device does not change the status on its own. For a metered on/off energy task, sustained idle during permitted delivery can give the live status **Tentatively met** (`device_idle`). The task can reopen if the device draws again. |
| **Smart task schedule changed** | Fires when the total scheduled duration changes. Moving scheduled periods without changing their total duration, or changing only the energy estimate, does not fire it. |
| **Smart task ended** | Fires once when a task run concludes. The **Outcome** tag is `succeeded`, `device_idle`, `missed`, or `abandoned`. Include `device_idle` in your filter if you want a notification when a device stopped taking power below its energy target and had not started again by the ready-by time. |
| **Smart task time is running low** | Fires once when the time left before a task's ready-by drops to or below a chosen number of hours, re-arming if the ready-by is rescheduled. Exposes an `hours_remaining` tag. Use it to act a fixed lead-time before a deadline, such as 2 hours left. |
| **PELS price list was updated** | Fires when today's or tomorrow's adjusted prices change in a way that matters (new day-ahead prices arrived, grid tariffs re-fetched, local midnight rollover). Exposes a `prices_json` token with the full hourly array. See [Price Tags in Flow & HomeyScript](/price-tags). |
| **No car matched to a charger after…** | Fires once when a connected charger with selected cars has waited the chosen number of minutes (1 to 60) without a car match. Exposes a `Charger name` tag. Automatic matching continues, and a match or unplug ends the wait. Use 1 minute to send a notification asking which car is connected. See [EV charger battery reporting](/ev-charger#step-4-configure-boost-mode-battery-reporting). |
| **Daily budget adjusted for the weather forecast** | Fires once a day when PELS sets your daily budget from the weather forecast (requires the weather insight's automatic apply to be turned on). Exposes a `budget_kwh` token (the new daily budget) and a `forecast_temperature` token (the forecast °C that set it). Manual and Flow budget changes do not fire it. |

The limit card's **Reason** tag is `capacity`, `daily_budget`, `solar_surplus`, `grid_import`,
`main_fuse`, or `meter_unavailable`. Its **Action** tag is `turned_off`, `temperature_setback`, or
`lower_step`. These two cards stay quiet in Simulation mode. Use them to send your own notifications
or write to the Homey timeline from a Flow. Check **Available power is known** before using the
available power number. When the meter is unavailable or no home limit applies, the card supplies
zero and the **Available power is known** tag is false.

Use either card for urgent projected peak-demand alerts. Pick
**Hard cap breach imminent: manual action needed** when you want to know the moment PELS runs out of load it can
turn down, and **Hard cap breach imminent for at least...** when you would rather wait out a short spike first.
PELS limits managed devices immediately. This card decides when your Flow starts.

The sustained card counts only time it can actually see: it needs fresh power readings throughout the window.
On [Homey Energy](/homey-energy) those arrive every 10 seconds, so the whole 10-second to 10-minute range works.
If your power comes in [from a Flow](/configuration) instead, the window restarts whenever more than a minute
passes without a reading. Report power more often than once a minute, for example every 30 seconds.

The phase triggers use the Main home's phase meter. Choose import or export, a limit from 1 to 250 A,
and a time from 0 to 600 seconds in 10-second steps. A time of 0 uses the first reading above the limit. PELS uses measured
current when available, or estimates it from the phase's power at 230 V. The meter needs to report
direction. These Flows work independently of whether **Main fuse** protection is on.

Both triggers include the phase, the current in the chosen direction, signed phase power in kW
(positive for import), the chosen direction, and the elapsed seconds since PELS first saw the phase
above the limit. A reading gap longer than a minute restarts a pending timer. After an above-limit
episode qualifies, the next healthy reading can confirm recovery even after a gap. With **Any phase**,
the tags identify the phase with the highest current at the rise and the last leading phase at recovery.

## Conditions

| Card | What it does |
| --- | --- |
| **Is there enough available power?** | Checks whether current available power can fit a specified extra load in kW. |
| **Phase current is above a limit** | Checks the latest signed phase reading against the chosen limit. **Any phase** matches if at least one phase is above it. If the reading is missing or more than a minute old, the condition stops the Flow. |
| **Is there available power for device?** | Checks whether the house has room for the selected device to draw the requested kW, counting what the device already draws. Useful for stepped devices. |
| **Operating mode is...** | Checks which mode is active. |
| **Price level is...** | Checks the current price bucket. |
| **Price level changes to... within...** | True when a coming price period switches to the chosen level within the number of hours you set. Only a switch counts: if the price is already at that level, a following period at the same level is not a change. The first period after missing prices counts as a change too. Use it to start heating ahead of expensive hours. It reads the prices PELS has now, so the answer can change when tomorrow's prices arrive or a new day starts. If PELS has no price for the current period, the Flow fails instead of answering. |
| **Current price is one of today's lowest** | True when the current hour is among the selected number of cheapest hours today. |
| **Current price is one of the lowest before a time** | True when the current hour is among the selected number of cheapest hours in a window before a chosen end hour. |
| **Is device managed by PELS?** | Checks whether PELS currently manages the selected device. |
| **Is power-limit control enabled for device?** | Checks whether power-limit control is enabled for the selected device. |
| **Does device have budget exemption?** | Checks whether the selected device is ignored by daily-budget control while still counting in real usage and peak-demand control. |
| **Smart task status is** | True when the saved Smart task status for the chosen device matches **Waiting**, **On track**, **At risk**, **Cannot finish**, **Tentatively met**, or **Satisfied**. |
| **Has smart task** | True when the device has a stored Smart task. |
| **A charger is waiting to match a car** | True while the charger is connected, has cars selected in its **Car** section, and has no car matched. |
| **Schedule is enabled** | True when the chosen schedule's own On/Off setting is on. A schedule that is on still does not run while its group (mode schedules, or that device's Smart task schedules) is paused. |

The device-aware available-power condition includes built-in hysteresis after recent limiting or resume events on the same device.

## Actions

| Card | What it does |
| --- | --- |
| **Report power usage** | Feeds live meter data into PELS. Required unless the power source is Power meter. |
| **Set capacity limit** | Changes the configured peak demand target dynamically. It does not turn on **Peak demand target**. |
| **Set operating mode** | Switches between stored modes such as Home or Night. |
| **Prepare operating mode** | Heats eligible devices early and switches mode at the ready-by time. |
| **Set daily budget** | Sets the daily budget from a Flow. Use `0` to disable daily budget. |
| **Add budget exemption for device** | Makes a device skip daily-budget control. Real usage still counts in charts, the grid import limit and peak-demand control. |
| **Remove budget exemption for device** | Makes a device follow daily-budget control again. |
| **Enable power-limit control for device** | Turns on power-limit control for one device. Only devices PELS can limit are offered; for a device with no power reading (no power meter and no *Energy used when on* in its Homey settings) the card does nothing and PELS logs why. |
| **Disable power-limit control for device** | Turns off power-limit control for one device. |
| **Set mode temperature for device** | Saves a managed temperature device's target for one mode, the same setting as its **Temperature per mode** section. Choose **Active mode** to change whichever mode is in force when the Flow runs. With **Return to mode target** or **Keep until the next change**, the usual price and solar adjustments apply outside a hold, and power limiting continues. With **Save as current mode target**, PELS applies the value without price or solar adjustments; power limiting still applies. With **Keep the new temperature**, the value is saved but not applied. |
| **Start temperature override for device** | Holds a managed temperature device at a temperature for a number of minutes (1 to 10,080, or seven days) instead of its mode target, then returns it to the mode target. Price and solar adjustments pause meanwhile, and so does a Smart task on the device, which carries on when the time is up; power limiting still applies, and a mode change does not end it. Running the card again replaces the temperature and starts the time again. Starting a timed override clears a hold from **Keep until the next change**. Not available while the device is set to **Keep the new temperature**. The device card shows an **Override** chip while it is in force. |
| **End temperature override for device** | Returns the device to its mode target now, with price and solar adjustments. |
| **Set price adjustment for device** | Saves a device's **Cheap-hour boost** or **Expensive-hour reduction** (0 to 20 °C), the same settings as its **Price response** section. Use `0` to stop that adjustment. The device needs **Price-based control** turned on, and the adjustment applies only while **Respond to prices** is on under **Price-aware devices**. Not applied while the device is set to **Keep the new temperature** or **Save as current mode target**. |
| **Set what happens when a device's temperature changes outside PELS** | Sets the device's **When the temperature changes outside PELS** choice: **Return to mode target**, **Keep the new temperature**, or **Save as current mode target**. **Keep the new temperature** stops PELS setting the temperature at all: mode targets, price and solar adjustments, and power limiting by lowering the temperature. **Save as current mode target** stops price and solar adjustments; power limiting continues. While a Smart task is active on the device, only **Return to mode target** is accepted. |
| **Set expected power for device** | A legacy card: existing Flows can still set the expected draw in watts, and the device page shows it under **Power** as **A Flow sets its expected power to**, with the figure. For new setups, give the device a power reading instead: a power meter, a metering socket, or **Energy used when on** in its Homey settings. Stepped loads use the planning power configured for each step. |
| **Set external prices (today)** | Stores today's hourly prices from a Flow tag payload. |
| **Set external prices (tomorrow)** | Stores tomorrow's hourly prices from a Flow tag payload. |
| **Report stepped load** as **step** | Reports the selected stepped-load level directly, usually after a vendor-specific action card. |
| **Report stepped load** matching **power** | Reports a power value and lets PELS match it to the configured stepped-load planning power. Accepts values such as `1750` or `1750 W`. |
| **Report battery level for charger** | Supplies battery percentage from a Flow when the charger’s **Car** selection is empty. Used by charge boost and charging Smart tasks. |
| **Set EV charging phase** | Tells PELS the charger or car is now in **EV 1-phase** or **EV 3-phase** mode so power calculations match reality. Use it after the phase has already switched — this card does not switch the charger hardware. |
| **Associate a car with a charger for this connection** | Matches the chosen car to the charger for the current connection and uses that car's battery level, even if the car's app has not reported it plugged in. The car must already be selected in the charger's **Car** section. |
| **Add heating task** | Stores a target temperature and ready-by time for a temperature device. PELS picks useful cheaper hours before the ready-by time. |
| **Add charging task** | Stores a target battery percentage and ready-by time for an EV charger. |
| **Add energy task** | Stores an amount of energy (kWh) and ready-by time for an eligible EV charger or an on/off device with a live power reading, such as a water heater switched by a relay. PELS delivers that energy in the cheapest hours before the ready-by time. See [Energy tasks](/smart-tasks#energy-tasks). |
| **Clear smart task** | Removes any active Smart task for a device. |
| **Set what a smart task may do** | Grants a task extra leeway while it is scheduled to run: **go over today's budget**, **limit lower-priority devices**, and/or **reserve power so this task can start sooner**. Use it when a deadline matters enough to push past normal pacing. The peak demand target is never raised. Choose **at no time** to withdraw a permission. The choice stays until you change it or the task is cleared. See [Smart Tasks](/smart-tasks). |
| **Enable schedule** / **Disable schedule** | Turns one schedule on or off. Turning it on does not run it now, and it stays paused while its group is off. |
| **Enable scheduled mode changes** / **Disable scheduled mode changes** | Pauses or resumes every mode schedule. Schedules that are off stay off, and the current mode does not change. |
| **Enable scheduled Smart tasks for device** / **Disable scheduled Smart tasks for device** | Pauses or resumes one device's Smart task schedules. Turning them on does not create a task now. |

## Common Automation Patterns

### Mode switching

For a fixed time, choose **Settings > Schedules > New schedule > Mode**. Use **Set operating mode** in a Flow to switch modes immediately.

Use **Prepare operating mode** when a Homey event should schedule a mode change with a ready-by time. For example, when you start your trip home, have **Home** ready by 18:00. The **Getting ready for** panel on **Smart tasks** (for example **Getting ready for Home**) shows the plan as soon as it applies. Each run creates a one-off mode schedule named after the mode, such as **Home from Flow**, so requests for different modes both run. A new run for the same mode and day moves that request to the new time and replaces any edits made in **Schedules**. You can pause or delete a request there.

### Temperature changes from a Flow

For a step-by-step temporary change with screenshots, see [Temporarily change one heater's temperature](/use-cases/homey-temporary-heater-temperature).

Let your Flows change PELS's settings for a thermostat instead of writing to the thermostat directly. With the device on **Return to mode target**, PELS then keeps adjusting for price, solar and power on top of what the Flow chose.

- **Lower a room while a door is open:** when the door opens, **Set mode temperature for device** in **Active mode** to 17 °C; when it closes, set it back to 21 °C.
- **Warm a room for a while:** run **Start temperature override for device** with the temperature and the number of minutes. PELS returns the device to its mode target when the time is up, or earlier when a Flow runs **End temperature override for device**.
- **Hand a thermostat to another Flow for a while:** at the start, set **When the temperature changes outside PELS** to **Keep the new temperature**, then set the thermostat with its own card. Until you switch back, PELS does not set its temperature at all, so it neither adjusts for price nor lowers it to limit power. At the end, set it back to **Return to mode target**, and PELS returns the device to its mode target with price and solar adjustments.

**Active mode** means the mode in force when each card runs. If the mode can change between the start and end Flows, the end Flow writes to the new mode and the first mode keeps the temporary value, so pick the mode by name instead.

### Daily-budget automation

Use **Set daily budget** when the daily target should vary by season, tariff, occupancy, or manual Homey controls.

Use **Add budget exemption for device** for a device that should not cause other devices to be limited just to compensate for its daily energy use. Exempt devices still count in real usage, the grid import limit and peak-demand control.

### Device state checks

Use the device-state conditions to avoid duplicate actions:

| Goal | Condition |
| --- | --- |
| Only enable control when a device is managed | **Is device managed by PELS?** |
| Check whether a Flow-booked device is currently allowed | **Is power-limit control enabled for device?** |
| Check whether daily-budget control currently ignores a device | **Does device have budget exemption?** |

### Stepped load control

Check **Setup** on the device first. If PELS offers built-in level control, use it. For a device whose levels can only be set through vendor Flow cards:

1. Turn on **Managed by PELS**, then configure the step list in the device settings.
2. Use **Stepped device target changed** for the device to map PELS intent to vendor actions.
3. Report the resulting step back through one of the stepped-load feedback cards.

PELS uses the device’s Default control until it finds the target-change card and a feedback card for that device in enabled Homey Flows. You can save and edit the profile while you wire the Flows. Use **Check Flows** on the device page after saving the Flows. After repeated level requests go unanswered, the device shows a level-confirmation warning.

The full worked example lives in [Wire a Flow-Based Load Device](/how-to-headroom-expected-power-flow-control).

Most supported EV chargers need neither card: PELS sets and reads their current or power directly. [Configure an EV Charger](/ev-charger#charging-current-setup) lists them. For another charger, use an EV control model and wire the **EV charger current (A)** tag to the charger app's available-current action.

### EV battery reporting

Open **Car** on the charger and select the supported cars that charge there. PELS uses the matched car’s battery level. With the selection empty, PELS can read a battery level exposed on the charging device itself or use **Report battery level for charger** with the car app’s percentage tag. [Set up battery reporting](/how-to-deadline-charging-soc#step-2-give-pels-the-battery-percentage).

### Smart tasks

For a one-off goal, open **Smart tasks > New smart task**. For a regular departure or heating deadline, use **Settings > Schedules**. Use the cards below when a Homey event should create or change the task.

| Goal | Action card |
| --- | --- |
| Charge an EV to a target battery percentage | **Add charging task** |
| Heat a temperature device to a target temperature | **Add heating task** |
| Deliver an amount of energy to an on/off device, for example a water heater on a relay | **Add energy task** |
| Remove the current task for a device | **Clear smart task** |

Smart tasks use the periods supplied by your electricity-price source: 15-minute prices let PELS
schedule individual quarters; hourly prices keep hourly scheduling. This applies to charging,
temperature and energy tasks automatically, independently of the **Averaging period** setting.

Use **Smart task status changed** for notifications after the task status has settled,
**Smart task schedule changed** when the total scheduled duration changes, and **Has smart task**
when another Flow should behave differently while a task is active. The **Planned hours** tag
(`planned_hours`) is that duration in hours, including fractions: two scheduled 15-minute periods
count as `0.5`. It measures scheduled time with planned energy, rather than predicted time drawing
power. A change of scheduled periods with the same total duration does not fire the trigger.

To give a task more room when a deadline matters, use **Set what a smart task may do** to let it go over today's budget, limit lower-priority devices, or reserve power so it can start sooner, while it is scheduled to run. Use **Smart task time is running low** to act a fixed lead-time before the ready-by — for example, to grant that leeway only when little time remains.

See [Smart Tasks](/smart-tasks) for setup examples.

### Book cheap hours before a time

Use **Current price is one of the lowest before a time** when you want a Flow to allow a device during a fixed number of cheap hours before a ready-by-style end time.

Example:

| Argument | Value |
| --- | --- |
| **Hours** | `12` |
| **Lowest count** | `5` |
| **End hour** | `7` |

This matches the 5 cheapest hours in the 12 hours before 07:00. The window can cross midnight.

Pair that condition or trigger with **Enable power-limit control for device** and **Disable power-limit control for device** so your Flow chooses the booked hours while PELS still protects your grid import limit and peak demand target.

See [Book Cheap Hours With Flows](/how-to-book-cheap-hours-with-flows).

### Price feed import

Check **Settings > Electricity prices** first. If your tariff is available from a built-in source, select it there. To supply prices from another provider by Flow:

1. Send the full-day JSON for today to **Set external prices (today)**.
2. Send tomorrow's full-day JSON to **Set external prices (tomorrow)**.
3. Let PELS use whichever price window is currently available.

## Units To Keep Straight

- Available-power checks use **kW**.
- Expected power overrides use **W**.
- Hourly and daily budget values use **kWh**.
- EV charger current tags use **A**.

Mixing these units is the most common Flow mistake.
