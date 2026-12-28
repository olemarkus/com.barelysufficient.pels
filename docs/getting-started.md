---
title: "Setup Guide: Start Managing Devices"
description: Choose electricity prices or whole-home power control, configure one device and preview its controls.
---

# Getting Started

Choose how PELS should manage your devices, then preview the result in Simulation mode.

## Before you begin

Install [PELS on Homey Pro](https://homey.app/a/com.barelysufficient.pels), with a suitable device available in Homey.

## Open PELS settings

Open **More → Apps → PELS → Settings**, then **Set up PELS** on Overview. You can also open **Settings > Setup & recommendations**. Use **Continue** to move through the settings that apply to your home.

## Use electricity prices without a whole-home meter

1. Select **Start with electricity prices**, then choose **Heat in the cheapest hours** or **Schedule devices for cheaper electricity** in setup. In an existing setup, open **Limits & safety** and choose **Use prices without a meter**. Review the change to meter-based controls and confirm.
2. In **Electricity prices**, confirm the source that supplies your prices. Setup shows whether it has a price for the current period.
3. In **Devices**, choose a device to manage. Under **Choose what PELS does**, turn on **Price-based control** for a thermostat, create a **Smart task**, or configure a supported battery plan. A temperature device can follow prices using its measured temperature and adjustable target. A Smart task needs the progress information for its goal, such as the car’s battery level.
4. Open **Review setup** to see what PELS would do. Choose **Start managing** when you are ready.

The whole-home meter measures energy use and supplies power limits and the daily budget. To add these later, connect your meter under **Limits & safety**, wait for a live reading, then choose **Use whole-home meter**.

## Step 1: Connect your power meter for whole-home control

Check the detected source and current reading. If you need to select a meter, choose **Power source > Power meter**, then **Whole-home meter**. PELS can adopt the only whole-home meter marked **Tracks total home energy consumption** in Homey, unless it has already received Flow readings.

If your source needs a Flow, use **Report power usage** with current power in watts. For solar, send net import, negative when exporting. [Meter setup details](/homey-energy).

<details>
<summary>No meter readings?</summary>

Check the selected meter in Homey and whether its reading changes. For a Fluvius P1 reader, [activate the user port through Mijn Fluvius](https://www.fluvius.be/nl/meters-en-meterstanden/maak-je-meter-slim) and check the P1 or GP indicator on the meter. Activation can take up to 72 hours.

</details>

<span id="step-3-choose-which-devices-pels-controls"></span>

## Step 2: Choose one device

Turn on **Managed by PELS** for one suitable device. For devices with power readings, this also enables **Power-limit control**. Open **Device settings** to review what PELS may change.

If a device you want PELS to control is not listed, search for it in **Find another device** on the **Missing a device?** card below the list, and choose **Set up**. If it is not found there, choose **Browse Homey devices**. It lists every device in Homey; one marked **On Devices** opens on Devices, one marked **Can be set up** opens its setup, and tapping any other sends a device support request. Support usually comes in an app update within 1–2 days, depending on how complex the device is. See [Missing a device?](/configuration#missing-a-device).

A dynamic-price contract, battery, daily budget, and Smart task are not required. Solar comes later, on **Choose what PELS does**.

<span id="step-2-set-your-limits"></span>

## Step 3: Confirm relevant settings

Review the choices PELS shows for this home:

- **Peak demand target** applies to measured hourly or 15-minute average grid import. A new install starts with it on in Norway and Belgium, where households pay for measured peaks, and off everywhere else. Turn it on if your grid charges for measured peaks. Then choose the **Averaging period**, **Target** in kW, and **Safety margin**.
  Dutch household grid charges depend on connection size. When **Peak demand target** is on in the Netherlands, setup offers **Turn off Peak demand target** in one tap. Prices and solar keep working.
  French household grid charges depend on the subscribed power in kVA. In France, setup points to **Main fuse**, where you enter your subscribed power in kVA, and offers **Turn off Peak demand target** the same way.
- **Main fuse** keeps your home under what your main fuse carries by lowering or pausing managed devices. On three phases with neutral, when the meter reports phases, it keeps each phase under the fuse too. It works without **Peak demand target**. Where that target starts off, setup offers **Main fuse** on Limits & safety before the review. You can skip it.
- **Grid import limit** is a separate choice for limiting current grid import. Use either limit, both, or neither.
- **Prices** appears in setup only when an enabled feature uses them.

A new install in Belgium starts on the **15-minute average** and follows the month's peak. On an older install, use **15-minute average** in Flanders if your bill uses measured quarter-hour peaks. **Use 15-minute average** changes only the period; confirm your peak demand target separately. Advice can be dismissed and never changes settings automatically.

<details>
<summary>Dutch connection tariffs and Flemish peak billing</summary>

Dutch bills also use “capacity tariff” for connection-capacity charges. PELS's **Peak demand target** concerns measured average peaks. [ACM guidance](https://consument.acm.nl/elektriciteit-en-gas/wat-betaal-ik-voor-mijn-energie/wat-zijn-netwerkkosten-capaciteitstarief-aansluittarief-meettarief).

For eligible Flemish digital-meter households, the **2.5 kW billing minimum** is a billing rule, not a recommended PELS target. **Highest completed quarter this month** is based on readings received by PELS, or on the monthly peak your meter reports when it reports one. It does not reproduce the operator's billing calculation, which applies its own minimums and aggregation. [Vlaamse Nutsregulator guidance](https://www.vlaamsenutsregulator.be/elektriciteit-en-aardgas/nettarieven/capaciteitstarief).

</details>

**Choose what PELS does** follows when a managed device has more to offer. It is the one place setup offers prices, solar and smart tasks. Each choice is optional and can be changed later on the device's page:

- **Price-based control** for heating and hot water: PELS raises the temperature a little in cheap hours and lowers it in expensive ones.
- **New smart task** for a device that can carry one: reach the goal you set, such as a battery level or a water temperature, by a ready-by time, in the cheapest available periods. Setup returns to this page once the task is saved.
- The device's solar action, once PELS has seen your solar produce more than the home is using:

| Device control | Setting |
| --- | --- |
| Temperature adjustment | **Use solar surplus** |
| On/off operation | **Run on solar surplus** |
| EV charging with suitable control | **Charge on solar surplus** |
| Other suitable stepped loads | **Match solar surplus** |

The page names where your prices come from. Turning on Price-based control or saving a smart task here keeps that price source.

With solar in Homey that has not yet produced more than the home is using, the page, the review and the device page say solar control is on its way. If your meter is a Flow, it must send net import, negative when exporting. [Solar setup details](/solar).

After setup, **PELS can do more for this home** offers **Choose what PELS does** once, naming what applies and is not in use yet. Dismiss it if none of it is for you.

A home with solar and no export price also gets **Set your export price**, during setup as well: tell PELS what export pays, so its solar and battery plans can use it. Dismiss it if you are not paid for export.

## Step 4: Preview and activate

Open **Review setup**. It lists what PELS will do with each device, such as **Price-based control on** or **Smart task set**, and the limits that apply. **Power-limit control on** shows only while a limit is in force; a device with nothing to do yet says so, and **Choose what PELS does** takes you back to the page above.

With no limit in force, the Overview says what PELS does for your home, for example **No limit to hold. 1 device follows prices.** With nothing set up yet, it reads **No limit to hold.**

**Simulation mode is on** means PELS is still previewing. Choose **Start managing** to enable control, or **Keep simulating** to return to Overview. The simulation banner's **Review and start** action brings you back.

A solar device showing **Waiting for solar surplus** can be correctly configured. Missing meter readings or an unavailable solar signal are separate conditions with their own checks.

A Smart task on a solar-only device runs it in the periods the task plans, also on grid electricity. Between those periods the device still runs on your solar surplus, and that energy counts toward the task.

<span id="quick-setup-checklist"></span>

Your first setup needs one suitable managed device and the inputs for the controls you choose. You can add more devices later.

## Optional next steps

<span id="step-4-set-up-modes-priorities-and-targets"></span>
<span id="create-your-modes"></span>
<span id="set-priorities-and-target-temperatures"></span>
<span id="switch-modes-with-flows"></span>

### Modes and priorities

Priorities are assigned automatically. Change them or add custom modes under **Settings > Modes** when needed. For temperature devices, review the existing target. Use **Settings > Schedules** for fixed-time mode changes or a Homey Flow for presence changes. [Configuration reference](/configuration).

<span id="step-5-add-price-optimization-optional"></span>

### Price response

Choose a source under **Settings > Electricity prices**, then enable **Price-based control** on the temperature devices that should use it. [Price-aware devices](/configuration#settings-price-aware-devices).

<span id="step-6-add-smart-tasks-optional"></span>

### Smart tasks

Open **Smart tasks > New smart task**, choose a device and goal, then preview its ready-by time. Use **Settings > Schedules** for tasks created at fixed times on selected days, or Flows for events such as plugging in a car. [Smart tasks guide](/smart-tasks).

### Daily budget

Add a [daily energy budget](/daily-budget) only if you want one.

## Terminology and units

See the [Glossary](/glossary) for units and PELS terms, and [Limits & safety](/configuration) for the settings reference.

## What to read next

- [Solar and Self-Consumption](/solar)
- [Configure an EV Charger](/ev-charger)
- [How PELS Decides](/how-pels-decides)
- [Tips and Best Practices](/tips-and-best-practices)
- [Troubleshooting](/troubleshooting)
