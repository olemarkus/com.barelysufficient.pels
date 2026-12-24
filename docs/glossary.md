---
title: "PELS Glossary: kW vs kWh, Peak Demand Target, Safe Pace, Capacity Tariff & More"
description: Plain-language definitions of the words PELS uses, from power vs energy, peak demand target and safe pace to capacity tariff, daily budget, priority and Smart tasks.
---

# Glossary

Plain definitions of the words PELS uses. New to the app? Read
[How PELS Decides](/how-pels-decides) for the big picture, then use this page
to look up any term. Each entry links to where it matters most.

## Power and capacity

### Power (W / kW)
How much electricity your home is drawing **right now** — an instantaneous rate.
1 kW = 1000 W. A kettle pulls ~2 kW while it's on. Think of it as *speed*.

### Energy (kWh)
Power used **over time** — the meter total. Running 2 kW for one hour uses 2 kWh.
Think of it as *distance travelled*. The daily budget is in kWh. The peak demand target is an average in kW.

> **Power vs energy, in one line:** power (kW) is how fast you're using
> electricity right now; energy (kWh) is how much you've used over an hour or a
> day. The peak demand target watches the selected capacity period's distance; the daily
> budget watches the whole day's.

### Peak demand target {#hard-cap}
The **average grid import** (in kW) you aim to stay below in each hour or
15-minute period. Choose the **Averaging period** and set a **Target** based on
the peak or tariff step you want to protect. If your grid charges for measured
peaks, this setting helps you stay in the desired tier.
To stay under what the connection carries, set [Main fuse](#main-fuse). See
[Getting Started → Confirm relevant settings](/getting-started#step-2-set-your-limits).

### Main fuse {#main-fuse}
The size of your main fuse and how the connection is wired. PELS works out what the whole
connection carries, for example 17.3 kW on 3×25 A with neutral, and starts reducing loads near
95% of it. It works from meter readings, so a short overshoot is possible while the meter
updates and devices respond.

Where the contract states a subscribed power instead, as in France, choose **kVA** under **Enter as**
and pick your subscribed power. PELS splits it evenly over the phases: 12 kVA on three phases with neutral is
4 kVA per phase, and PELS starts reducing loads near 3.8 kW per phase when the meter reports phase current, or near 3.6 kW when it reports power only. Switching between amps and kVA keeps the fuse you
saved until you pick a new size or subscribed power. In France the form opens in kVA unless you choose amps.

With three phases and neutral, PELS also keeps each phase under the fuse (L1, L2 and L3 separately) when the
home meter reports phases (a LiXee ZLinky on a three-phase Linky and the Nous D4Z clamp meter among them), limiting in priority order the devices that use the full phase. Tell it how a device is
wired under **Electrical connection** on the device page. PELS reads three-phase EV chargers from the charger itself and
learns other devices from how the phases move when it switches them. Export past the fuse on a
phase is turned down too: first a battery on that phase, then solar, and finally surplus loads on it start up.

If your meter's phases are not found automatically, choose them under **Main fuse** on Limits & safety. The Usage page
lists recent phase peaks with what was drawing.

### Grid import limit {#grid-import-limit}
The most power, in kW, you want the home to draw from the grid at any moment, for example
the contracted power of your meter. PELS compares it with the latest whole-home net import reading
and starts reducing loads near 95% of the limit.
Solar export counts as available power. A short overshoot is possible while the meter updates
and devices respond, so it is not a circuit breaker.

### Capacity tariff (effekttrinn)
A grid pricing model where your monthly grid fee depends on your **highest power use**.
In Norway the charge is the *kapasitetsledd*: your highest hourly peaks are sorted into
steps (*effekttrinn*), and staying under a step keeps you in a cheaper band. PELS's peak
demand target is how you hold a step.

In Sweden most homes pay a fixed grid fee by main fuse size. Some grid companies also charge
a power fee on the average of the month's highest hourly peaks; the peak demand target holds
those peaks down. [Main fuse](#main-fuse) keeps the home within what your connection carries.
Where the power fee counts only peak hours, use **Lower target in peak hours**.

### Safety margin
A buffer (in kW) below the peak demand target. PELS starts easing devices down *before* the
home reaches the target, so it has time to react. A margin of 0.3–0.5 kW is
a sensible start. See [Tips → Capacity tuning](/tips-and-best-practices#capacity-tuning-advice).

### Safe pace
The power level where PELS starts acting right now. On the 15-minute period it
never rises above the peak demand target minus the safety margin. On the hourly period it
paces the allowance left in the hour, so in an under-used hour it legitimately
sits *above* that level and tightens toward it as the hour ends. When a daily
budget is active and tighter, it can drop below either. On the Overview it shows
as the point near which PELS starts reducing loads. That threshold can move as the period progresses.

### Available power
How much more load PELS can fit right now before it reaches the current safe
pace, in kW. When it's positive, paused devices can resume; when it's near zero,
PELS holds or eases devices off.

## Budget and pacing

### Daily budget
An optional **soft** target for total energy in a day (in kWh). PELS paces the
home toward it — leaning on cheap hours when price optimization is on — but it
never overrides the peak demand target and never raises an urgent alarm. Off by default.
See [Daily Energy Budget](/daily-budget).

### Daily pace
How fast PELS thinks the home should be using power right now to land on the
daily budget. Ahead of plan → the pace eases; behind plan → it rises. PELS always
uses the **tighter** of the daily pace and the pace set by the peak demand target.

### Managed vs background usage
**Managed** devices are the ones PELS plans and controls (the loads you marked
*Managed*). **Background usage** is everything else — lights, appliances, the
fridge — that PELS measures but cannot move. Charts split usage this way.

## Devices and control

### Priority
A number per device, per mode, where **lower means more important**. When PELS
must turn things down it starts with the highest numbers (least important) and
works up; when room returns it resumes in the opposite order.

### Mode
A saved profile — such as **Home**, **Away**, or **Night** — holding its own set
of priorities and target temperatures. Switch modes from Settings, use a PELS schedule for fixed times, or use a Homey Flow for events. See
[Configuration → Modes](/configuration#settings-modes).

### Device states (Limited, Resuming, Idle, Off, Manual)
The state words on the Overview that say what each device is doing right now.
**Limited** = PELS is lowering, pausing, or turning it off to stay under the grid
import limit, the peak demand target or daily budget pace, or keeping it waiting for power; **Resuming** = PELS has
decided to bring it back and is turning it on or raising its level; **Idle** = on
or available with nothing to do;
**Off** = Homey reports the device off and PELS is not limiting it;
**Manual** = managed
but PELS has no power-limit control of it right now. Full list:
[Plan States](/plan-states).

### Power-limit control
The per-device switch (**Limit** in the device list) that lets PELS lower, pause or
turn off the device: to stay under your grid import limit or peak demand target, to keep to your
daily budget, or to follow your solar surplus. With it off, PELS still counts the device but does not limit it to hold your limits.
For an EV charger you only want running during booked hours, also turn on
**Only PELS starts this device**.

## Prices

### Spot price / price source
The electricity price for the period it covers — an hour on most sources, or
15 minutes where your Homey Energy zone publishes quarter-hour prices. The
**Norway** source combines spot price, grid tariff, surcharges and your chosen
support scheme into one hourly price; the **Sweden** source prices your price area
from the spot price, VAT and your supplier markup, with the grid tariff when you
choose one; the **Homey Energy**, **Power by the Hour**
and **Flow** sources work anywhere those prices are published, and hand over the
price as their source states it.
For most homes this is the price PELS plans around; homes with an export price plan
against the derived **planning price** (below). See [Using Homey Energy](/homey-energy).

### Import price
The price you are billed per kWh — every cost figure and receipt stays on this. On
homes without solar it is simply "the price"; the **Import price** label only appears
on surfaces that also show an export or planning price.

### Export price
What you are paid — or charged — per kWh for power you export to the grid. Turn it on
under **Settings > Electricity prices** when you have solar; the Budget tab shows
**Export price now** for the current hour. See [Solar and Self-Consumption](/solar).

### Planning price
The derived price PELS plans against when you have an export price: a blend of import
and export that reflects what your energy is actually worth to you. It is always an
estimate — your bills and receipts stay on the import price. Surfaces that act on it
show a *using your solar* reason line. It steers the daily budget and Smart tasks
only: whether power counts as cheap, normal or expensive always follows the import
price, so solar never changes the price level.

### Cheap-hour boost / expensive-hour reduction
Temperature nudges (in °C) PELS applies to a price-aware device while electricity
is cheap or expensive: for example 2 °C up overnight and 2 °C down during the
evening peak. A unit that is cooling moves the other way.
They follow the price for as long as it lasts, which is a quarter of an hour where
your source publishes 15-minute prices.

## Solar

### Solar surplus
Solar power available beyond what your home is using right now: either exported to
the grid or inferred when a zero-export inverter throttles production to match the
house. PELS can steer flexible devices to soak it up instead of exporting it cheaply.
Devices and home batteries share it in [priority](#priority) order: with the battery
last, the default, your devices get the sun first, then the battery, then the grid.
See [Solar and Self-Consumption](/solar).

### Home battery
A battery paired with Homey whose app lets PELS set how much it charges or
discharges. It is a managed device with its own Overview card (**Supplying**,
**Selling to grid**, **Charging**, **Limited · Charging**, **Waiting** or **Own mode**) and a place in your priority list, last by default.
PELS shares spare solar in priority order and uses available battery power to
hold your power limit before limiting other devices. **Managed by PELS** turns
this on or off, and **Power-limit control** decides whether it may hold your limit. See
[Solar and a home battery](/use-cases/homey-solar-home-battery).

### Use solar surplus / Run on solar surplus
Per-device settings for prosumers. **Use solar surplus** lifts a device's target
(for example a warmer water heater) while there is surplus; **Run on solar surplus**
runs an on/off device (pool pump, towel dryer) only while surplus covers it.

## Smart tasks

### Smart task
A one-off goal for **one** device: reach a target by a ready-by time (e.g. charge
to 80 % by 07:00, or 21 °C by 06:30). PELS picks the best hours before the
deadline. See [Smart Tasks](/smart-tasks).

### State of charge (SoC)
An EV battery's charge level, as a percentage. A charging Smart task aims for a
target SoC (e.g. 80 %) by its ready-by time. See
[Deadline Charging With State of Charge](/how-to-deadline-charging-soc).

### Ready-by time
The deadline a Smart task plans toward — written as a local clock time, e.g.
`07:00`. PELS lines up usable hours before it.
