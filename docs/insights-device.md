---
title: PELS Insights Device
description: Add the PELS Insights virtual device to Homey dashboards and see mode, available power, and limit status at a glance.
---

# PELS Insights Device

PELS includes a virtual device called **PELS Insights**. It is the easiest way to see what PELS is doing in dashboards, favorites, and quick checks inside Homey.

## Add the device

1. In Homey, open **Devices → Add Device → PELS → PELS Insights**.
2. On **Choose readings**, review the groups PELS selected from your home settings. Expand a group to see its readings. **Mode and devices** is always included.
3. If PELS already has a power source, choose **Add device**. Otherwise choose **Next** and select the whole-home meter for Main, or choose **Skip and add device** to set it up later. The meter applies to all devices managed in Main. A new install starts in Simulation mode, and the page says so.

You can add the device before setup. Open **More → Apps → PELS → Settings** to choose managed devices and finish setting up your home. A warning on the device shows the next step. Changing **Mode** keeps Simulation and activation checks in place.

## Change the readings or meter

Open the device settings and choose **Repair**. Choose **Change whole-home meter** to change the meter without replacing the device. For price-only control or a Flow that supplies power readings, change the power source in PELS settings.

Select **Choose readings** to add or remove groups. Review the list before confirming a removal. Flows that use those readings will stop working and Homey may delete their Insights history.

Each Insights device keeps its own selection. Upgrading keeps the original 13 readings. When you enable another feature, the device can suggest adding its readings through Repair. Save the selection with that group unchecked to dismiss the suggestion. Readings for an inactive feature stay empty.

## What it shows

The available groups depend on your settings and tariff. **Limit reason** appears in Flows and Insights charts only.

| Reading | Meaning |
| --- | --- |
| **Mode** | Current PELS mode — tap the tile to switch directly, or change it in settings / via Flow |
| **Simulation mode** | Whether PELS only shows what it would do. Turn it on or off in PELS settings, not on the device |
| **Manual action needed** | Whether PELS projects that the current period will exceed the peak demand target and cannot limit any more load |
| **Available power** | Extra power PELS can fit before the current safe pace; empty while every power limit is off |
| **Current safe pace** | Current effective pace used for power limiting; empty while every power limit is off |
| **Used this hour** | Energy consumed so far in the current hour |
| **Daily budget remaining** | Energy left in today’s budget. Empty while daily pacing is inactive. |
| **Daily budget exceeded** | Whether usage is ahead of today’s budget plan. Empty while daily pacing is inactive. |
| **Limit reason** | Which limit is holding devices back: `hourly` for the peak demand target, `daily` for the daily budget, `grid` for the grid import limit, `both` for more than one, or `none` |
| **Managed device usage** | Power currently being drawn by managed devices |
| **Background usage** | Power currently being drawn outside managed devices |
| **Price level** | Current price bucket relative to the day average. Updates when the price period changes, even without a new meter reading. Empty during a price gap. |
| **Price now** | Import price for the current period, including the configured grid tariff. |
| **Export price now** | What you are paid for exported power. Both price readings use the price unit in PELS settings and stay empty during gaps. |
| **Solar surplus used** | Solar surplus PELS gives to managed devices in this plan. |
| **Peak demand target now** | The target PELS currently uses, including adjustments for peak hours or the month peak. |
| **This month’s highest quarter** | Highest 15-minute average import this month, including the meter’s own peak. |
| **Target set by this month’s peak** | Whether this month’s peak sets the peak demand target right now. Empty while **Follow this month’s peak** is off. |
| **Peak hours now** | Whether the Swedish tariff calendar marks this hour as a peak hour. Empty outside calendar coverage. |
| **Top three daily peaks · average** | Average of the three highest daily peaks in the Norwegian billing month. Available after three distinct days. |
| **Estimated tier · lower bound** and **Estimated tier · upper bound** | Capacity tier based on the recorded peaks divided by three, starting on day one. The top tier has no upper bound. |
| **Daily peak 1 · hourly average** through **Daily peak 3 · hourly average** | Highest hourly averages on three different days, in descending order. The current hour can appear with the minimum reached so far. |
| **Devices active** | Number of managed devices not currently limited |
| **Devices limited** | Number of managed devices currently limited |

## When it is most useful

- Pin it to Homey favorites if you want a quick read on whether the system is under pressure.
- Use it as a visual companion to the **Peak demand target breach imminent: manual action needed** trigger.
- Check **Limit reason** and **Available power** before assuming something is wrong with a device.

## What the manual-action alert means {#what-the-hard-cap-breach-alarm-means}

The manual-action alert uses the current period’s projected average import.

- It applies to a projected overshoot of your peak demand target in the current hour or 15-minute period.
- It does **not** fire for daily budget misses.
- It means PELS has already exhausted the available managed-device limiting options.

That makes it appropriate for urgent notifications and manual intervention.

## What the device does not replace

The Insights device is a status surface, not a full configuration tool.

- Use the **Overview** tab to inspect the detailed plan.
- Use **Settings > Limits & safety** for capacity tuning and **Budget** for daily-budget tuning.
- Use **Flow Cards** when you need automations around state changes.
