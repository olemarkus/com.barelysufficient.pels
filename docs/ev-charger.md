---
title: Configure an EV Charger
description: Connect an EV charger to PELS with current control, battery reporting, and boost mode support.
---

# Configure an EV Charger

## Charging-current setup

Use this guide when an EV charger is paired in Homey and PELS should decide how much charging current is available.

For most supported chargers PELS controls charging through the charger's Homey app, with no Flow. Only a charger PELS cannot control directly needs a Flow that passes the PELS current to the charger app.

| Charger (Homey app) | How PELS controls it |
| --- | --- |
| **Easee** (Easee) | Directly, no key or Flow. See the [Easee guide](/easee-ev-charger). |
| **Alfen** (Alfen, or Alfen Eve Single / ACE EV Charger) | Directly in whole amps from 6 A, no key or Flow. |
| **Peblar** (Peblar EV Charger) | Sets the live charge limit directly in whole amps from 6 A, no key or Flow. |
| **Peblar** (Peblar) | Sets the charger's charge limit directly in whole amps from 6 A, no key or Flow. PELS starts and stops charging with the charger's charging switch. The charger keeps the last charge limit PELS set. |
| **Enua** (Enua) | Directly through the charger's charging power, in whole amps from 6 A, no key or Flow. PELS converts amps to watts from the charger's grid type. |
| **Zaptec** (Zaptec) | Directly, without an API key, including shared current when all chargers on an installation are managed and each has **Power-limit control** or **Only PELS starts this device** enabled. Update the Zaptec app if writable control is unavailable, or keep using a Flow. See the [Zaptec guide](/zaptec-ev-charger). |
| **Tesla** (Tesla Car & Energy) | Directly through the car. See [Tesla vehicle charging](/tesla-charging). |
| **Tesla** (Tessie) | Directly through the car, with no Homey API key or Flow. See [Tessie vehicle charging](/tesla-charging#tessie). |
| **Futurehome Charge** (Futurehome) | Directly, with a Homey API key. See the [Futurehome guide](/futurehome-ev-charger). |
| **Wallbox** (Wallbox EV) | Directly through the charger's charging power, in whole amps from 6 A, no key or Flow. |
| **Wallbox** (Wallbox Charger) | Directly, with a Homey API key under **Setup → Charging current**. |
| **WARP Charger** (WARP Charger) | Directly, with a Homey API key under **Setup → Charging current**. Keep **Current limit** shown on the charger's device in Homey: PELS reads the charger's current from it. |
| **amina S** (amina) | Directly, with a Homey API key under **Setup → Charging current**. PELS starts and stops charging with the charger's on/off switch. |
| **go-e Charger** (go-e Charger) | Directly, with a Homey API key under **Setup → Charging current**. PELS starts and stops charging with the charger's **Charging Allowed** switch. Set the maximum current no higher than your cable allows: the go-e app lowers a higher current to the cable's rating. |
| **Charge Amps Halo, Luna, Dawn and Aura** (ChargeAmps) | Directly through the charger's charging power. Aura uses one power target for the outlets selected in the ChargeAmps app. PELS sizes the minimum power for all selected outlets. |
| **Garo GLB / GLB+** (Garo - GLB) | Directly through the charger's availability mode and current limit. Select the preset that matches the installation phases. PELS sets the all-day current limit. PELS leaves the charger in control while its availability mode is **Scheduled**. |
| **Monta** (Monta EV Charger) | Starts and stops charging without adjusting current. PELS stops only sessions it started. |
| **KEBA P20 and P30** (Keba) | Directly, with a Homey API key under **Setup → Charging current**. PELS starts and stops charging with the charger's **Turn on charger** switch. The KEBA P40 has no such switch in the app, so PELS does not list it. |
| **OCPP 1.6 chargers** (OCPP Server) | Directly through the charger's charging power, in whole amps from 6 A, no key or Flow. PELS reads the charger's phases from the app's phases setting, and starts and stops charging with the charger's charging switch. |
| **OCPP 1.6 chargers** (OCPP Bridge) | Directly, with a Homey API key under **Setup → Charging current**, in whole amps from 6 A. PELS starts and stops charging with the charger's charging switch, and sets no current below **Lowest charging current** or above **Highest charging current** in the charger's device settings. |
| **Victron EV Charger** (Victron Energy) | Directly, with a Homey API key under **Setup → Charging current**. Keep the charger in Manual mode in the Victron app: in Auto mode PELS does not control it, and its card says `Set the charger to Manual in the Victron app`. |
| **Smappee EV Wall** (Smappee) | Starts and stops charging through the charging mode: it pauses the charger and resumes it in standard charging. The app offers no current control. |
| **Zappi** (myenergi) | Starts and stops charging. The Zappi charges in the charge mode you chose in the myenergi app. |
| Another charger whose Homey app lets Homey set its charging power and publishes a power range for it | Directly through that power setting, no key or Flow. The device page offers **Automatic** with that range. |
| Any other charger | Ask for direct control from PELS, or use a current-control Flow. See [A charger PELS does not list](#a-charger-pels-does-not-list). |

A Homey API key with **Flow** permission is created with [Homey's API-key guide](https://support.homey.app/hc/en-us/articles/8178797067292-Create-and-use-API-Keys-on-Homey-Pro). Enter it under **Setup → Charging current** and choose **Save key and enable**. With a key already saved, a charger uses built-in control without another step; a car still needs **Control charging through this car**. One key works for all supported chargers and cars on this Homey.

If one of your Flows already sets the charger's current, PELS keeps that Flow working and leaves built-in control off or paused, because PELS cannot stop a Flow and the two would override each other. To switch, remove the Flow's current-setting action and choose **Check again**. Keep unrelated Flows, such as battery reporting.

When PELS controls an **Alfen Eve Single / ACE**, leave **Energy meter device ID** empty in the charger settings, disable any **Update grid current measurement** Flow for the charger, and leave the Alfen app's solar charging off. Restart the Alfen app after disabling the Flow so it stops using the earlier meter input.

## Before You Begin

- PELS must already be installed. To keep charging inside a power limit, PELS needs live whole-home power data. To charge in the cheapest hours with a Smart task, electricity prices are enough.
- Your EV charger must already be paired in Homey.
- If you need a manual current-control model, check the supply and charging phases in the charger’s settings.

If PELS is not set up yet, start with [Getting Started](/getting-started).

## Step 1: Open the Charger Settings

Open **More -> Apps -> PELS -> Settings -> Devices**. The charger should appear there. Refresh the device list if it does not.

## Step 2: Choose the Control Model

Open the charger in the **Devices** tab and check **Control model**.

When PELS can read the charger's power levels from its Homey app, **Control model** offers **Automatic** and **Manual**. **Automatic** is the default for a newly managed charger: PELS takes the levels from the charger's own settings, such as its phases, grid type and current limits, and shows them as **Charging range**. It follows changes to those settings. A charger you set up before Automatic was available keeps its manual setup until you review Automatic; **Setup & recommendations** offers that review.

For a charger with adjustable current that uses a manual model, choose the preset that matches your installation. A start/stop charger needs no current preset.

| Control model | Use when |
| --- | --- |
| **EV 1-phase** | 230 V single-phase charging. |
| **EV 3-phase** | Three-phase charging on a 400 V TN supply. |

The presets do not support 230 V IT three-phase charging. Neither preset is an accurate substitute for that supply and charging mode. Automatic uses the charger's own grid reading where the charger reports one, including IT three-phase.

The EV models let PELS calculate the current in amps and expose it as **EV charger current (A)**. A manual stepped-load setup can still work, but then you must convert watts to amps yourself.

Then configure the charger as a normal managed device:

1. Enable **Managed by PELS**.
2. Enable **Power-limit control**.
3. Set a priority that matches how important EV charging is compared with heaters, water tanks, and other managed devices.

Lower priority numbers are more important. Devices with higher numbers are limited first when PELS needs to stay under your grid import limit or peak demand target.

When PELS manages the current for a shared charging installation, its chargers move together in the priority list. They share the available current and keep separate switches, car settings and battery-level smart tasks. **Setup → Charging current** shows which charger PELS uses to set the installation's current. See [Several chargers on one installation](/zaptec-ev-charger#several-chargers-on-one-installation).

Under **Setup → Default charging current limits**, save the minimum and maximum currents to use when the connected car has no saved range. This covers older cars without a Homey car device and cars PELS has not identified. Both values accept whole amps from 6 to 32.

In the charger's **Car** section, select the cars that charge there. Each selected car can have its own **Charging current limits**. When that car is matched or confirmed, its saved range replaces the charger default. The same car range follows it to other chargers. Selecting a car alone does not identify which car is connected. Clearing a car's range returns it to the charger default.

The minimum is the lowest current PELS requests while charging; PELS can still pause charging. When the car reports that it has finished charging, PELS keeps the minimum on offer for when the car asks again, and does not raise it. When per-phase readings show the car drawing well below the offered current, PELS offers it the highest level its draw takes in full; a car whose draw does not take even the lowest level in full is held at the lowest level until it does. While the car draws well below its offer, PELS does not raise it with ordinary power; it tries the level above, using spare power, at once for a car that started at the lowest level and after 15, 30, then 60 minutes otherwise. Many cars always take a little less than they are offered: when the car's draw falls with that lower offer, PELS offers it the top of the range again. When the draw stays, the car has a limit of its own. PELS remembers it for that car, or for the charger when it does not know which car is connected, offers no more than that, and tries the level above using spare power after 15, 30, then 60 minutes and at every plug-in. A car that has taken no power for 10 minutes after the charger started is not offered more current either, on any charger that reports its power. The maximum also bounds attempts to raise the current. The charger's physical limits always apply. If no supported level fits the active range, PELS pauses charging. Changing the charger's phase configuration keeps the saved amp limits.

A charger whose **Automatic** model uses power levels in watts from its own settings, such as Zaptec, charges within those levels. Current limits do not apply to it, so its Setup has no default limits, and a car's limits apply when that car charges on another charger. An on/off charger also has no current for limits to set.

## Step 3 (Optional): Charge on Solar Surplus

If you have solar and PELS can see your export, you can have the charger follow the sun instead of running to your peak demand target. In the charger's device page, turn on **Charge on solar surplus**.

PELS then picks the charging current your export covers and adjusts it as the sun changes. When PELS tries the level above a car's own limit (see Step 2), your solar surplus pays for that level in your priority order, as for any other level. The default minimum is **6 A**, about 1.4 kW on one phase and 4.1 kW on three. If the active car or charger range has a higher minimum, surplus must cover that level. When it cannot, PELS falls back to the same **Power** choice it uses for your peak demand target: charging is turned off, or lowered to the step you picked and topped up from the grid.

Turn on **Charge from the grid when the panels stop**, under **Charge on solar surplus**, to charge a car that is plugged in after the sun has gone. While your panels produce, the charger follows the surplus as above. Once they stop producing, PELS charges as it does any managed charger, within your power limits, priorities and smart tasks. When production returns, the charger goes back to following the surplus. PELS waits about ten minutes of near-zero production before it counts the panels as stopped, so a passing cloud at dusk does not switch charging on and off. PELS reads the production from your solar panels or inverter in Homey; a home that shows solar only through its meter's export keeps waiting for surplus.

When you turn on **Managed by PELS** for a new EV charger in a home whose solar panels or inverter are in Homey, PELS turns on both **Charge on solar surplus** and **Charge from the grid when the panels stop**. A charger with saved solar or price settings keeps them.

Your grid import limit, peak demand target and daily budget still come first, and a smart task with a deadline overrides this while it is running. See [Solar and Self-Consumption](/solar) for the full picture.

## Step 4: Configure Boost Mode Battery Reporting

This step is optional. Basic capacity control does not need battery reporting.

Choose one of these battery-reporting paths for boost mode and Smart tasks:

- **Selected car:** open the charger's **Car** section and select the supported cars that charge there. A car is listed when its Homey app reports the car's plug state and battery level, as Tesla Car & Energy, Tessie, MyNissan and Mercedes-Benz do. PELS uses the battery level of the car it matches to the charger. Selecting a car alone does not establish a match; while the page says **Waiting to identify the connected car**, the charger has no battery level, and its card on Overview says **no battery level**. PELS matches cars whether or not they are selected, and each car in the list says whether it has been matched to this charger, so you can check that matching works before you rely on it. When a car selected for another charger plugs in there, PELS matches it to that charger, not this one.
- **Charger reading:** leave the car selection empty. If the charger exposes a supported battery-percentage capability, PELS reads it directly.
- **Flow reporting:** leave the car selection empty and report a battery-percentage tag from the car or charger app using the Flow below.

For a matched car from Tessie, Polestar, Hyundai, Kia or Škoda, PELS reads the car's
configured charge limit when its Homey app supplies one. When that limit is below a Smart
task's target, the task plans to the car's limit, shows **Device idle** once the car stops
there, and continues when you raise the limit in the car. Ordinary charging stops at that
limit too; see [Step 5](#step-5-optional-charge-to-a-battery-level).

You can select both cars if they share a charger. If each car always charges on its own charger, select it only there: two cars plugged in at the same time are then matched to their own chargers straight away. If your cars use either charger, select both cars on both chargers. PELS compares their plug-in reports
with the charger's report and uses the battery level only after it finds a match.
PELS matches a car as soon as its plug-in report arrives, even when the car's app
reports up to 20 minutes after the charger. If another car or charger reports within
the next 20 minutes and could match too, PELS drops that match and leaves the car
unmatched. Selecting a car does not force a match. If no car's plug-in report matches the
charger's, PELS can use past matches if the car was reporting plugged in by the end of the
20-minute window and its match history is unambiguous.

If PELS still cannot identify the car after 20 minutes, the charger card says **Could not
identify the connected car**. Use **Confirm connected car** in the charger's **Car** section
to match it by hand. When every selected car reports unplugged, the card asks for this straight away,
since no match can come until a car reports its plug-in. In both cases the card offers
**Confirm car**, which opens the charger's **Car** section, even while another reason
holds the card. A confirmed car stays matched until the charger reports it is unplugged,
even when the car's app reports it unplugged while charging is paused. If only one car charges here,
turn on **Confirm at every plug-in** in the same section, and PELS uses that car every time the charger is plugged in.

While any car is selected, PELS ignores the battery-reporting Flow, even before a match is available. It does not provide a fallback reading. Clear the car selection to return to the Flow.
**Setup & recommendations** flags an enabled **Report battery level for charger** action for a charger with a selected car, so the ignored action can be removed or its Flow disabled when it is no longer needed. If no selected car has been matched to that charger yet, it instead suggests clearing the car selection so the Flow keeps working until the car shows as matched.

Use this Flow shape for boost mode:

| Flow part | Card |
| --- | --- |
| **When** | Your car or charger app: battery level changed |
| **Then** | PELS: **Report battery level for charger** |

Choose the same charger in the PELS action card, and map the battery percentage tag from the car or charger app to **battery level**.

With no car selected, this Flow supplies battery reports for the charger. EV boost mode can use the resulting battery level to let the charger take power from lower-priority devices while the car is below the configured boost threshold.

If your car app also exposes a charge-limit tag, use **Report car charge limit for charger** with the same charger. Run the action after plugging in, whenever the limit changes, and after PELS restarts. Once PELS has the car's battery level, a Smart task plans to the reported limit if it is lower than the requested target, shows **Device idle** once the car stops there, and continues when you raise the limit in the car. Ordinary charging stops at that limit too; see [Step 5](#step-5-optional-charge-to-a-battery-level).

## Step 5 (Optional): Charge to a Battery Level

Without a target battery level, a charger under power limiting charges until the car is full or reaches its own charge limit. To keep the car at an everyday level instead, open the charger's device page and turn on **Charge to a battery level** in the **Charging** card, then set the level, for example 30%.

- **PELS stops charging at that level.** At or above it, PELS turns the charger off. Below it, the car charges as power allows. Once the car has reached the level, it charges again only after it drops more than 3 percentage points below it: with 80%, at 76%. A parked car loses a little charge, and this keeps the charger from restarting for every point. Unplugging starts afresh, and raising the level lets the car charge to the new one. At 100%, the car's own charge limit decides.
- **The car's own charge limit counts too.** When PELS knows the limit set in the car (Step 4), charging stops at the lower of the two: with 90% here and 80% in the car, at 80%. The same goes with this setting off or at 100%. The charger's card on Overview then reads **Idle** with **At the car's own charge limit (80%). Raise it in the car to charge more.** Charging continues when you raise the limit in the car, or when the battery drops more than 3 percentage points below it.
- **Heating or cooling the car while it is plugged in.** At the level or limit where charging stops, the charger is off, so the car heats or cools its cabin from its battery. A car charged to 100% whose own limit is also 100%, or not known to PELS, keeps the charger on and can use power from the wall.
- **A Smart task can charge further, up to the car's own charge limit.** Suppose you set 50% for everyday use and ask for 80% by 07:00. With **Power-limit control** on, a car plugged in at 40% can charge to 50% while the task waits for cheaper power. That can cost more, especially if you plug in at an expensive time. In a period the task uses, charging can continue straight through 50% toward 80%. When the task ends, the everyday level applies again.
- **PELS needs the car's battery level**, from a car selected under **Car**, from the charger itself, or from a Flow (Step 4). The status line under the setting says what the level means for the car on the cable right now.
- **Charge before the battery level is known** decides what happens to a car whose level PELS does not have: a guest car, a second car not selected under **Car**, a car whose app doesn't share its battery level, or your own car before its app reports in after you plug in. On (the default), such a car charges to its own limit. Off, it does not charge until PELS knows its level. An energy smart task (kWh by a time) still charges it in its booked periods; a battery level task needs the level to plan, so it waits too.
- **PELS needs Power-limit control** (or **Only PELS starts this device**) and a power reading from the charger to stop it. Without them, PELS only watches the charger and the status line says so.
- **A car kept below the level shows as held back.** When PELS keeps the charger paused for 15 minutes while the car's known battery level is below both the level and the car's own charge limit, its Overview card says **Held back**, and the **Held-back devices** widget offers **Let it run now**: a short smart task that aims to charge the car to the level within three hours.

Charge boost and **Charge to a battery level** do different jobs: boost takes power from lower-priority devices while the battery is below its level, and the battery level is where charging stops.

## If Your Car Does Not Start Again After a Pause

PELS pauses and resumes charging to stay within your limits and to use the cheapest hours. Some cars fall asleep while charging is paused and take no power when the charger offers it again.

When a car has taken no power for 10 minutes after the charger started, the charger's Overview card says **The car is not taking power**. Check these in order:

1. **The car's own charge limit.** A car at its limit takes no more power.
2. **The car's own charging schedule.** Turn off scheduled or off-peak charging in the car and its app, so PELS alone decides when it charges.
3. **Wake the car.** Open its app or unlock it. If it still does not charge, unplug the cable and plug it in again.

### Let PELS wake the car

PELS can wake the car itself through these Homey apps:

- **Tesla Car & Energy**
- **Tessie**
- **Stellantis Vehicles** (Citroën, DS, Opel and Peugeot)

When PELS starts the charger and the car has taken no power for 10 minutes, PELS asks the car's app to wake it. It tries once more 10 minutes later, and then not again until the car has charged or been unplugged. This keeps the car's 12 V battery and the app's request limits safe. Tesla counts each wake as a paid request in its API.

It needs two things:

- A Homey API key with **Flow** permission saved in PELS, the same key as for [charging current](#charging-current-setup).
- The car matched to the charger. Select it in the charger's **Car** section, and use **Confirm connected car** if PELS does not match it by itself.

PELS does not wake a car that is at its charge limit or reports that it finished charging, or when the charger was started outside PELS. Simulation mode wakes no car.

### Give the car fewer pauses

If it happens often:

- Turn on **Avoid charging breaks** in the charger's **Charging** card. PELS then plans a Smart task in one go where possible. **Extra cost allowed per avoided break** sets how much more a plan may cost to avoid a break; leave it empty for **Automatic**. It takes effect on the next plan; see [Smart Tasks](/smart-tasks). Power limits still apply, so PELS can still pause charging to stay within them. With 15-minute prices, turning on **Managed by PELS** for a charger in setup also turns on **Avoid charging breaks**, and **Setup & recommendations** offers it for a managed charger where it has never been set. Once you switch it off or dismiss that recommendation, PELS leaves it off.
- For a charger with adjustable current, set **What PELS does when limiting this device** to a low step instead of **Turn off**, and give the charger a higher priority. PELS then pauses it less often.

## Step 6: Check the Setup

Start with **Simulation mode** if you are still tuning the rest of PELS. Then verify:

1. The charger is visible as a managed device in PELS.
2. For a charger with adjustable current, check **Automatic** where offered or the manual model that matches your installation.
3. Check the control method in the [charger table](#charging-current-setup). A charger controlled through writable charging power, including a Zaptec using its automatic power range, needs no current-control switch. If the charger offers **Use built-in device control**, check that it is on. Under **Setup → Charging current**, check that it shows **Built-in current control is selected**.
4. Once simulation is off, check in the charger app that it follows the requested current or power level. For a start/stop charger, check that charging pauses and resumes.
5. If you configured battery reporting, the charger's **Car** section or charging readout shows the battery percentage from your chosen source.

## Automatic charging phases

With the community **Peblar EV Charger** integration, open the charger's
**Charging** section and choose **Charging phases**:

- **Leave to charger** leaves the phase setting with the charger.
- **Automatic** selects one or three phases using available power, solar and
  the current smart task.
- **One phase** requests single-phase charging.
- **Three phases** permits three-phase charging; the car can use fewer phases.

Before enabling it, select the house phase used for single-phase charging and
confirm that the installation has a 400 V three-phase supply with neutral and
that the charger and car support phase switching. This uses the same electrical
connection setting shown under **Power**.

PELS lowers charging current before changing phases and keeps room for the
transition. It waits for independent power readings rather than treating the
requested setting as completed charging. Short solar changes do not cause
repeated switching. A transition that cannot be confirmed pauses further attempts
until the car reconnects.

Choosing **Leave to charger**, turning off management or enabling simulation
returns the phase setting PELS recorded before taking control. If you turn off
management or enable simulation during an active session, PELS leaves charging
running and waits until the current limit is zero or the car is unplugged before
returning a setting that permits more phases. Other hand-backs, including
recovery after a restart during that wait, can pause charging first.

## A charger PELS does not list

This section is only for a charger that is missing from the table under [Charging-current setup](#charging-current-setup). Every charger in that table is controlled by PELS itself and needs none of these Flows.

### Ask for direct control

Support for a new charger usually comes in an app update within a few days, and then it needs no Flow. Ask for it from PELS, so the request carries what Homey reports about the charger:

- If the charger is not under **Settings → Devices**, choose **Browse Homey devices** on the **Missing a device?** card at the end of that page and pick the charger.
- If it is there, open it and choose **Report a problem** at the bottom of its page. Say which charger and Homey app it is, and that you want PELS to control its charging current.

See [Missing a device?](/configuration#missing-a-device) and [Get help](/support).

### Or connect it with Flows

Until then, or instead, two Flows connect PELS to the charger app. The first sends PELS' desired current to the charger. The second reports the selected current back to PELS when your charger app can expose it.

#### Send desired current to the charger

Use this Flow shape:

| Flow part | Card |
| --- | --- |
| **When** | PELS: **Stepped device target changed** for your charger |
| **Then** | Your charger app: set available charging current |

In the charger app action card, use the PELS Flow tag **EV charger current (A)** for the current value.

PELS handles the 1-phase or 3-phase conversion based on the **Control model** you selected in Step 2. Do not use **Planning power (W)** for a charger current field unless you are intentionally building a manual conversion Flow.

#### Report selected current back to PELS

If your charger app reports the selected current, add this Flow:

| Flow part | Card |
| --- | --- |
| **When** | Your charger app: charger current changed |
| **Then** | PELS: **Report stepped load for** your charger **matching** the charger-current tag |

This feedback lets PELS confirm which charging level the charger selected. Use the charger app's current tag, not **EV charger current (A)**, in this feedback Flow.

When the reported value is amps, add `A` after the tag in the **matching** field, for example `[[Charger dynamic current]] A`. Without the `A` suffix, Homey may pass the number without a unit and PELS cannot reliably match it as charger current.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| The charger is not listed in PELS | Confirm the charger is paired in Homey and choose **Refresh devices** under **Settings → Devices**. If it is still missing, choose **Browse Homey devices** on the **Missing a device?** card there. |
| The charging current never changes | For a charger in the table under [Charging-current setup](#charging-current-setup), open **Setup → Charging current** and finish it: the page must say **Built-in current control is selected**. For a charger PELS does not list, confirm it is managed, power-limit control is enabled, and PELS has live whole-home power data. |
| The charger is on but the car does not charge | See [If your car does not start again after a pause](#if-your-car-does-not-start-again-after-a-pause). |
| The charger receives the wrong current | Under **Manual**, check that the device uses the correct **EV 1-phase** or **EV 3-phase** model. Under **Automatic**, check the phase and current settings in the charger's own app. |
| Battery level does not update in PELS | If a car is selected, check whether PELS has matched it to the charger and whether that car is available in Homey. Otherwise, check that your battery-reporting Flow selects the correct charger. |
| PELS never limits the charger | Check the charger priority, your limits in **Limits & safety**, and whether Simulation mode is still enabled. |

For problems beyond the charger — budget, capacity, or a missed task — see the full [Troubleshooting guide](/troubleshooting).

## Related Pages

- [Getting Started](/getting-started)
- [Configuration](/configuration)
- [Flow Cards](/flow-cards)
- [Deadline Charging With State of Charge](/how-to-deadline-charging-soc)
- [Easee EV Charger](/easee-ev-charger)
- [Zaptec EV Charger](/zaptec-ev-charger)
- [Futurehome EV Charger](/futurehome-ev-charger)
- [Tesla vehicle charging](/tesla-charging): control the car through Tesla Car & Energy.
