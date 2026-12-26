---
title: PELS Insights Device
description: Add the PELS Insights virtual device to Homey dashboards and see mode, available power, and limit status at a glance.
---

# PELS Insights Device

PELS includes a virtual device called **PELS Insights**. It is the easiest way to see what PELS is doing in dashboards, favorites, and quick checks inside Homey.

## Add the device

1. Open **Devices -> Add Device**
2. Select **PELS**
3. Choose **PELS Insights**
4. Add the device

## What it shows

The Insights device exposes these readings. The labels below match the capability titles shown in Homey.

| Reading | Meaning |
| --- | --- |
| **Mode** | Current PELS mode — tap the tile to switch directly, or change it in settings / via Flow |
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
| **Devices active** | Number of managed devices not currently limited |
| **Devices limited** | Number of managed devices currently limited |

## When it is most useful

- Pin it to Homey favorites if you want a quick read on whether the system is under pressure.
- Use it as a visual companion to the **Hard cap breach imminent: manual action needed** trigger.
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
