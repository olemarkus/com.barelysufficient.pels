---
title: "Troubleshooting: When PELS Isn't Doing What You Expect"
description: "Fixes for common PELS problems: a device that won't limit or resume, a Manual action needed alert, a missed Smart task, or missing power and price data."
---

# Troubleshooting

Something not behaving the way you expected? Start here. Find the line that sounds
like what you're seeing, check the likely cause, and follow the fix. Most issues
come down to one of a handful of settings.

If you arrived from a Homey notification, jump straight to the matching section:
[Manual action needed](#manual-action-needed), [a Smart task missed](#a-smart-task-missed-its-target),
or [a budget overshoot](#i-went-over-my-daily-budget).

::: tip One rule worth knowing up front
The **peak demand target** is your grid tariff step (effekttrinn) — the average power
you've decided no capacity period (hour or quarter-hour) should exceed, not a tuning knob. When PELS runs short of
room, the answer is to give it *less* to do (a lower daily budget, fewer competing
devices), **never** to raise the peak demand target. Raising it just moves you into a more
expensive tariff step. See [peak demand target](/glossary#hard-cap).
:::

## PELS isn't limiting or turning down a device

PELS only acts on devices it is allowed to act on. For a managed device to be
lowered, paused, or turned off, three things must all be true:

1. **Managed by PELS** is on for the device (Settings → Devices).
2. **Power-limit control** is on (Settings → Devices → the device → **Power**;
   **Battery** on a home battery).
3. The device's home isn't simulating. For a Main-home device that means
   **Simulation mode** is off (Settings → Simulation mode) — in simulation PELS
   calculates what it *would* do but never switches anything. For a device in a
   [meter area](/meter-areas) it means that area's **Control devices in this
   area** switch is on (Settings → Limits & safety → pick the area); new areas
   start with it off, so they only simulate until you turn it on. The two are
   independent: an area can be actively limiting while Simulation mode is on,
   and it can be simulating while Simulation mode is off.

A device with **Power-limit control** turned off stays under PELS's planning but
is never limited to protect the peak demand target. To limit a device for power, PELS needs a live reading from that device, from Homey Energy for it, or from a metering socket chosen under **Power** on its device page. Check whether its power changes in Homey when it runs. The device page's **Power** section says where PELS gets its power, or that it has none. An on/off relay without a reading can be limited as a last resort. A temperature device can still follow mode targets and prices while waiting for its first power reading. See [Configuration → Devices](/configuration#settings-devices).

## Manual action needed

PELS shows **Manual action needed** when the home is on pace to exceed the
**peak demand target** for the current hour or quarter-hour and PELS has nothing left it
can turn down. To get a Homey notification, use **Peak demand target breach imminent:
manual action needed** as a Flow trigger and add a notification action. Include
the **Home** tag to see which part of the home needs attention. The PELS web app
can also send it to your phone or computer, with no Flow: see
[Notifications from the web app](/configuration#web-app-notifications).

What to do, in order:

- **Look for a device with Power-limit control turned off.** The most common
  cause is that a large load PELS *could* have eased off is excluded. Turn its
  **Power-limit control** back on (Settings → Devices → the device → **Power**) so
  PELS can lower it next time.
- **Reduce fixed load you're running by hand.** If the breach is from
  unmanaged usage (an oven, a kettle, a charger PELS doesn't control), the only
  immediate fix is to use less at once for the rest of the capacity period.
- **Don't raise the peak demand target.** It reflects the tariff step you're holding. If breaches are
  routine, the real fixes are bringing more big loads under management or pacing
  the day with a [daily budget](/daily-budget).

Once you have worked through those causes, if brief spikes still make it fire more
often than you want, swap the Flow to *Peak demand target breach imminent for at least...* and
choose how long the situation has to last first. PELS limits managed devices
immediately either way — this only decides when your Flow starts.

## I went over my daily budget

The daily budget is a **soft pacing target**, not an alarm — going a little over,
especially late in the day, is not a problem and never triggers an urgent alert.
PELS simply paces the home so it *tends* to land on plan.

If you overshoot often and want to land closer to plan:

- **Lower the daily budget** so PELS reserves usable power earlier in the day
  (Budget tab → Adjust, or the **Set daily budget** Flow card).
- Set **Background usage reserve** to `Conservative` if unmanaged household load
  keeps eating the budget (Budget → Adjust → Budget shaping).
- Remember a budget caps **energy (kWh), not money** — on an expensive day a low
  budget can still cost more. The savings come from *shifting* load into cheap
  hours. See [Daily Energy Budget](/daily-budget#what-a-budget-saves-you-an-example).

## A Smart task missed its target

When the **History** view shows a missed run, PELS surfaces one of two recourse
buttons that tell you what to investigate:

- **Lower daily budget** — the day's energy budget ran out before the ready-by
  time and closed down hours PELS had scheduled. Lower the daily budget so future
  days reserve power earlier. (Raising the peak demand target is *not* the fix — it just
  costs you a higher tariff step.)
- **Review device** — any other last blocker: the device stopped taking power,
  not enough available power was left, a higher-priority device took the room, or
  the plan did not leave enough time. The cause sentence on the entry names it.
  The button deep-links to the device settings; check stepped-load planning power,
  target temperature, priority, **Power** (*What PELS does when limiting
  this device*), and the Flow that
  reports state back to PELS. A device that stopped taking power may also have
  switched itself off, which no PELS setting changes.
- **No button** — the car itself held the run back: it stopped at its own charge
  limit, or delayed charging on its own schedule or smart charging. The fix is in
  the car: raise its charge limit, or turn off its own schedule.

If a task is **At risk** before the deadline and the timing matters, grant it
extra leeway from the task’s **Review power guarantee** action (or **Edit task** if no plan inputs are available) — *go over today's budget*,
*limit lower-priority devices*, or *reserve power so this task can start
sooner*. All three stay inside the peak demand target. See
[Letting a Task Push Harder](/smart-tasks#letting-a-task-push-harder).

A run marked **Abandoned** usually needs no fix — it means the situation changed
(the task was cleared, or an EV unplugged past the grace window) rather than a
planning failure.

## A device won't resume / stays paused

- **It's waiting for available power.** After limiting, PELS resumes devices in
  priority order as room opens up, with a 5–10-minute cool-down between resumes.
  A device low in the priority order resumes last.
- **The day is ahead of the daily budget.** When you're over the daily pace, PELS
  holds resumes back a little longer. Check the Budget tab; if it's frozen over
  plan, that's expected until usage drops back under plan.
- **A Smart task releases an hour.** With Power-limit control on, PELS holds the
  device off for that hour. With it off, PELS limits it as set under **Power**,
  for example by turning it off. An hour the task keeps without planned energy is different: the
  device runs there when power turns out to be available. When no active
  task controls a device, Power-limit control on allows normal
  run-when-power-is-available behavior.
- **It was turned off elsewhere and PELS was asked to respect that.** If the
  device's Overview card says *Turned off elsewhere — turn it on to resume*,
  PELS is honouring an off action that did not come from it. Turn the device on in Homey or on the
  device to hand it back, or turn off **Leave off until turned on again** in the
  device's **Power** section. Note PELS only sees an off action your device's
  Homey integration reports — a physical switch that stays silent is invisible.

See [Plan States](/plan-states) for what each Overview state word (Limited,
Resuming, Idle, Off, Manual, and more) means.

## No power data, or the Overview is empty

PELS plans on a live whole-home power reading. If the Overview shows nothing:

- **Using Homey Energy?** Confirm **Power source** is set to **Power meter**
  and a meter is chosen under **Whole-home meter** (Settings → Limits &
  safety). See [Using Homey Energy](/homey-energy).
- **Meter chosen?** Check that it is available in Homey Energy and its
  reading is still changing. A selected meter that stops reporting is never
  silently replaced by another one.
- **Using a Flow?** Make sure a Flow calls **Report power usage** (in watts)
  every time your meter updates.

### What PELS does while readings are missing

A short gap changes nothing. PELS counts a reading as current for **60
seconds**, and beyond that it carries the last good one forward and keeps
acting on the decision it already made. A missing reading is never counted as
zero.

After **12 minutes with no new reading**, a home with a power limit on (peak
demand target, grid import limit, main fuse or daily budget) fails closed rather
than keep trusting a decision it made before the meter went quiet. PELS limits
every managed device to its floor (lowest step, limited setpoint, or off) and
pauses planning until a new reading arrives, so a meter that has quietly stopped
is worth fixing promptly. With no limit on, PELS leaves managed devices as they
are, apart from solar-surplus loads, until a new reading arrives. In both cases,
home batteries go back to their own app's control until a new reading arrives.

A meter that keeps reporting exactly the same number can count as stopped too,
when your devices show it should have moved. PELS watches the managed devices
that report their power. If their combined draw changes by a kilowatt or more
(or a quarter of the reading, on a home drawing more than 4 kW) and stays that way while the whole-home reading keeps exactly the same value,
the banner warns you after two minutes, and after ten minutes PELS treats the
meter as stopped. That is a meter that has stopped updating, for example a
HAN/P1 reader that lost contact with the electricity meter while its app keeps
showing the last value. A steady reading on its own is never treated as stopped,
and nor is exactly 0 W, which a meter that cannot show export reports for as
long as your home exports. So a meter stuck at 0 W is not caught, and nor is one
that freezes while none of your managed devices reports its power (W): one that
reports only the energy it has used (kWh) does not count, because that figure
trails behind. A meter that normally holds a value for twenty minutes or more
(one that reports only on change) is not checked this way, and nor is any meter
while a battery, or a solar inverter that is producing, is connected to Homey:
either can keep the grid reading still while a device switches.

In **Simulation mode** nothing is switched. PELS still shows what it would
limit, and planning carries on as usual.

The banner above the Overview tells you which state you are in:

| Banner | Meaning |
| --- | --- |
| **No power readings yet.** | PELS has never received a reading. |
| **Last new power reading … ago. PELS uses the last reading for its power plan.** | Readings have stopped, or keep the same value while your devices' power changes. |
| **PELS plans to keep managed devices limited until a new reading arrives.** | The meter outage has triggered the limiting plan. Choose **Check meter** to inspect the configured source. |
| **No limit is on, so PELS leaves managed devices as they are, apart from solar-surplus loads, until a new reading arrives.** | The meter is silent and no power limit depends on it. |

## No price data, or cheap hours aren't being used

- Confirm a **Price source** is selected and shows data available (Settings →
  Electricity prices).
- On the **Norway** source, a field marked **Not chosen yet** is one PELS is
  filling in for you, such as NO1 or Strømstøtte. Choose your own price area and
  pricing model, and your grid company: without one, your prices leave out the
  grid tariff, so the cheapest hours can be the wrong ones.
- If the page says **Homey Energy has no prices for your Homey**, turn on
  dynamic prices under **Energy > Electricity** in the Homey app if Homey
  Energy covers your country. Elsewhere, such as in Poland, use
  [Power by the Hour](https://homey.app/a/com.gruijter.powerhour) with a price
  device for your bidding zone and your tariff entered there. A Smart task says
  **PELS has no electricity prices** in the same situation.
- On the **Homey Energy** source, check the status card on that same page. If it
  reads **Not usable** or **No usable prices**, PELS could not work out your
  price setup and has paused prices on purpose. Simplify the formula under
  **Energy > Electricity** in Homey. **Not read yet** means PELS has not reached
  Homey; press **Refresh prices**. PELS never falls back to the bare market
  price, because that would look plausible and be too low every hour.
- For the **Flow** source, the external payload must contain full-day JSON.
- On the **Power by the Hour** source, the status card names what is wrong. **No prices
  from the app** means that app is missing, stopped, or older than 8.10.0 (the version
  that started sharing prices) — check it in Homey, then press **Refresh prices**.
  **No price devices** means it is running but has no electricity price device yet.
  **No device chosen** / **Price device is gone** means PELS needs you to say which of
  its price devices prices your home. Prices only start at the hour you pick the source;
  earlier hours of that day stay blank, which is normal.
- For price-based temperature shifts, the device needs **Price** (or **Price response → Price-based control**)
  enabled and **When the temperature changes outside PELS** set to **Return to mode target**, and
  **Respond to prices** must be on globally.
- A Smart task at **Waiting for a plan** is waiting for its planning turn or for
  prices through its ready-by time. Check the reason line. If it names missing
  prices, tomorrow's prices may not be published yet.
- A Smart task at **Paused — prices off** says **Respond to prices is off**. Turn
  the switch on under **Settings → Price-aware devices** and the task is planned again.

## EV charging starts at the wrong time or won't change current

- **Charging current never changes:** confirm the charger's **Control model**
  is **Automatic**, **EV 1-phase** or **EV 3-phase**. For a supported charger,
  check that built-in control is on and not paused by a Flow. For other
  chargers, re-check the **EV charger current (A)** Flow in
  [Configure an EV Charger](/ev-charger).
- **The charger starts outside the plotted task plan:** an active task keeps
  some hours without planned energy (cheaper than its planned hours, or needed
  because it cannot finish otherwise) and charges there when power is available;
  a deferred hour is held off. Turn **Power-limit control** off to prevent normal
  run-when-power-is-available behavior when no active task controls the charger.
  See [Smart Tasks → Power-Limit Control and Tasks](/smart-tasks#power-limit-control-and-tasks).
- **The card says "The car is not taking power":** the charger is on and the car
  has drawn nothing for 10 minutes. Check the car's own charge limit and
  schedule, then wake it in its app or replug the cable. If it happens after
  pauses, turn on **Avoid charging breaks**. See
  [If your car does not start again after a pause](/ev-charger#if-your-car-does-not-start-again-after-a-pause).
- **The card says "At the car's own charge limit":** the car has reached the
  charge limit set in the car, so PELS leaves the charger off. Raise the limit in
  the car to charge more. See
  [Charge to a battery level](/ev-charger#step-5-optional-charge-to-a-battery-level).
- **Battery percentage doesn't appear:** if the value lives on the car device
  rather than the charger, select the car in the charger's **Car** section. Use
  **Report battery level for charger** only for a car PELS does not list there.

## My battery is stuck in Homey or API mode

While PELS holds your home battery, the battery's own app shows its Homey or API
mode. That is PELS at work: the battery's card on the Overview reads
**Supplying**, **Charging** or **Limited · Charging** and says why. After a
limit, PELS eases the battery's discharge as your home has room. It then
returns the battery to its usual managed operation in priority order.
If your meter stops reporting while a limit is on, PELS sets the battery to 0 W
and sends nothing more until readings return.

- **Want it back now?** Turn off **Managed by PELS** on the battery's device
  page (Settings → Devices → the battery). PELS stops commanding it, and the
  battery keeps its last setting: set its mode in its own app.
- **Changed the mode in the battery's app?** PELS takes that as your decision and
  turns **Managed by PELS** off for the battery. Turn it on again when you want
  PELS to use the battery.
- **Uninstalled PELS while it held the battery?** Set its mode in the
  battery's own app.

## PELS isn't using my battery

Check these, in order:

- **Managed by PELS is off.** Turn it on for the battery (Settings → Devices).
  If the device page or its row in the device list says you changed its mode
  in the battery app, PELS stepped back on purpose; turning **Managed by PELS** on again lets
  PELS use the battery.
- **Let PELS control this battery** **is off.** PELS then never takes the battery over, for
  your limit or for your solar, and its card reads
  `PELS control is off: set its mode in its own app`. Turn on
  **Let PELS control this battery** so it can hold your limit and share your solar on its
  turn.
- **The battery is in a [meter area](/meter-areas).** A battery in a meter area
  keeps its own mode; PELS uses batteries in the Main home.
- **Simulation mode is on.** PELS commands no battery while
  simulating (Settings → Simulation mode).
- **A Sessy added through the Sessy portal login.** PELS needs the Sessy
  Homey app's local connection in control mode (with the dongle S/N and
  password) to set the battery's Control Mode to HOMEY. Its card then reads
  "PELS can only watch it: its app does not accept control". Add the battery
  again with the local setup in control mode; PELS tries again after six hours
  or when it restarts.
- **No Homey API key for a battery controlled through its app's Flow cards.**
  A Marstek Venus on the Marstek Battery Connector app, a Sigenergy system, a
  Zendure SolarFlow on the local Zendure app, a Huawei LUNA2000 on the
  FusionSolar app's Modbus connection and a Fronius GEN24 battery on the
  Fronius Control app take commands only through their app's
  Flow cards, which PELS runs with a
  Homey API key with **Flow** permission. Its card then reads "Add a Homey API key with
  Flow permission to let PELS control the battery". Create the key with
  [Homey's API-key guide](https://support.homey.app/hc/en-us/articles/8178797067292-Create-and-use-API-Keys-on-Homey-Pro) and save it in the **Battery** section of
  the battery's device page; one key serves every device. A Sigenergy battery also needs its plant device paired in the
  Sigenergy app. If the card instead reads "PELS can only watch it: its app
  does not give Homey control", the installed app version lacks a card PELS
  uses, or (Sigenergy) PELS finds no single plant, more than one Sigenergy
  battery, or the plant has not reported its rated power yet. A LUNA2000 also
  reads this until the app has read its maximum charge and discharge power, and
  while either is set to 0.
- **The battery's app cannot take commands from Homey.** PELS needs an app that
  lets Homey set the battery's charge and discharge power, and offers a Homey or
  API mode. Sessy, Marstek Venus, Anker SOLIX, Zinvolt, AlphaESS, SOLARWATT and SolarEdge
  are examples of batteries whose apps do. Without one,
  the battery's card reads "PELS can only watch it: its app does not give
  Homey control" and the device page has no **Let PELS control this battery** switch. A Zendure on the Zendure
  cloud app reports no battery power, and a LUNA2000 through EMMA or the
  FusionSolar cloud offers no charge or discharge power control, so PELS
  watches these.

When PELS controls the battery and no charge or discharge is needed, the card reads **Waiting**. Priority determines when it gets spare solar. PELS uses available battery power to hold your power limit before it limits other devices. See
[Solar and a home battery](/use-cases/homey-solar-home-battery).

## An inverter asks for a Homey API key

Huawei SUN2000, SolaX and Fronius Symo inverters need a Homey API key with
**Flow** permission before PELS can switch their own zero-export mode. Until the
key is saved, the inverter's row under **Avoid paying to export** reads "Add a
Homey API key with Flow permission to let PELS control this inverter". Add the
key in that section; one key serves every device. If the row says that the action
PELS needs is missing, update the inverter's app in Homey. See
[Avoid paying to export](/solar#avoid-paying-to-export).

## My battery's night charge stopped

With **Plan charging with PELS** on, PELS can reduce the battery's grid
charging before limiting other devices for your power limit. If only daily
budget pace is pressing, the cut follows priority order. The card reads
**Limited · Charging** with `Waiting to charge faster`. PELS can resume
planned charging once the house has room.

To return control to the battery’s own schedule, turn off **Managed by PELS**
or **Let PELS control this battery** on the battery.

## A device doesn't keep PELS's changes

An amber warning icon on a device's Overview card, and a notice above **Managed by
PELS** on its device page, mean the device reported another value after PELS set
it. The notice says what PELS set, what the device reported and how often in the
last hour.

- Check for a Flow, another app, a schedule or the device's own app that sets the
  same thing, and turn that off.
- Or turn off **Managed by PELS** for the device, so PELS leaves it alone.

Tap the icon and choose **Open device** to go to the notice. The warning leaves
once the device has kept its settings for an hour. **Hide warning** removes the
icon until it happens again.

## A device doesn't appear in PELS

- The device must expose a supported capability and device class (a temperature
  target, an on/off, or a recognised EV charger). Check
  [Configuration → Devices](/configuration#settings-devices).
- If expected usage looks wrong, open the device's **Power** section in PELS to
  see where the figure comes from, and correct it at that source, such as
  **Energy used when on** under **Device → Advanced Settings → Energy** in Homey.
- Homey may list a relay under another class, such as a light. Search for its
  name in **Find another device** on the **Missing a device?** card at the end
  of **Settings → Devices**, and choose **Set up**.
- If the device is not found there, choose **Browse Homey devices** on that card and send a
  device support request for it. Support usually comes in an app update within
  1–2 days, depending on how complex the device is. See
  [Missing a device?](/configuration#missing-a-device).

## A managed device asks for Homey Energy setup

The device has **Power-limit control** on but no power reading. Its **Power** section
in PELS offers the ways to give it one: choose a metering socket, or set **Energy used
when on** under **Advanced settings → Energy** in the Homey app. An on/off device that
can be limited as a last resort asks for a **Maximum power** instead (see
[Last-resort control](/configuration#last-resort)).
After changing Homey's settings, refresh Devices in PELS. See [On/off devices without power metering](/configuration#device-energy-settings)
for the steps. Managed can be on while this is being set up; PELS leaves the
device alone until it has a power value and Power-limit control is enabled.

## Still stuck?

If a problem doesn't fit any of these, the [Technical Reference](/technical)
explains the underlying behaviour, and [Get help](/support) shows how to send a
report from PELS and where to ask a question. When reporting, say what you
expected, what happened, and which devices and settings are involved.
