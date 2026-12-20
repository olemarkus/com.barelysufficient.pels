---
title: Tesla charging with Homey and PELS
description: Control Tesla charging through Tesla Car & Energy or Tessie with the PELS EV charger settings.
---

# Tesla vehicle charging

PELS can manage charging through the **Battery & charging** device in **Tesla Car & Energy**. It appears as an EV charger in PELS, with charging steps, priorities and Smart tasks. Its battery level and configured charge limit are available without a reporting Flow.

## Tesla Car & Energy

### Set up the car

1. Pair the car, **Battery & charging**, and **Location & navigation** devices through Tesla Car & Energy. They must identify the same vehicle. PELS also works without **Location & navigation**, but then it cannot tell charging at home from charging at another AC charger.
2. Open the charging device in **PELS → Settings → Devices**. Follow [Configure an EV Charger](/ev-charger) to choose the correct phases and current limit for your car and installation. Current commands use whole amps from 6 to 32 A; pausing uses the charging switch.
3. In **Setup → Charging current**, turn on **Control charging through this car**. Manage either the car or its physical charger: turn off **Power-limit control** for the other device.
4. Create a Homey API key with **Flow** permission using [Homey's API-key guide](https://support.homey.app/hc/en-us/articles/8178797067292-Create-and-use-API-Keys-on-Homey-Pro). Enter the key and select **Save key and enable**. If a key is already verified, select **Use built-in control**. PELS cannot create this key for you. One key works for all supported cars and chargers on this Homey.

If you already have a current-setting Flow, remove that action and select **Check again** before enabling built-in control. Keep unrelated Flows. Setup is complete when the page says **Built-in current control is selected**. If you add a current-setting Flow later, PELS cannot stop it, and the two would override each other: the page then says **Built-in current control is paused**, PELS leaves the current to the Flow, and built-in control resumes on its own once you remove that action and choose **Check again**. You can replace or remove the saved key under **Manage API key**.

### Charging at home

Control requires a stationary vehicle connected for AC charging at Homey's configured location. A car that falls asleep while charging is paused stays under control: when PELS starts charging again, Tesla Car & Energy wakes the car first. Keep **Wake up to send commands** on in the Car device's settings (it is on by default); with it off, PELS cannot start a sleeping car. While the car is offline, PELS sends it nothing. With a **Location & navigation** device, PELS checks that the car is within 100 m of that location; two of them for one car block control. Without one, PELS treats every stationary AC session as charging at home, so a session at work or at a friend's AC charger also counts toward your home's power. PELS then recommends adding the device; you can dismiss the recommendation. Moving away, disconnecting or becoming unavailable revokes the confirmed session. Control returns as soon as the car again reports that state, including after a restart while it stays parked. Keep Homey's location accurate.

Tesla commands depend on the vehicle and its connection to Tesla. PELS prepares the current limit before starting a paused car and confirms running adjustments through reported current and power. Commands may be delayed or fail, and this cannot provide fast overload protection. Avoid another service independently controlling the same charging session, including reward or charging-schedule services that compete with PELS.


## Tessie

Use Tessie for home AC charging when you want PELS to control the Tesla itself. In **PELS → Settings → Devices**, enable **Managed by PELS** and **Power-limit control** for the Tessie car. Configure the phases it uses at home and the maximum current for the installation. In **Setup → Charging current**, turn on **Control charging through this car** and select **Use built-in control**. Remove any Homey Flow actions that start, stop or set the charging amps on the same car. Direct charging control uses no Homey API key.

PELS sends the car a requested current in whole amps from 6 A, up to the lower of the configured maximum and the limit Tessie reports. It sends a separate command to pause or resume charging. The wall charger still sets what it can supply, and the car may draw less than the requested current. PELS waits for the car to report the prepared current before resuming. Tessie must report that the car is parked, plugged in and at Homey's location.

If PELS already controls a charger such as an Easee, select the Tessie car in that charger's **Car** section. Tessie supplies battery level and the configured battery charge limit. With control enabled on both devices, PELS waits for a settled match, for the charger to report the planned current, and for enough metered headroom to cover the increase in draw. It then raises Tessie's amp setting to the maximum reported by the car, even if it was set lower in the Tesla app. From there the physical charger sets the charging rate and pauses or resumes the session. This handoff uses a charger with direct, per-device current control.

If charging was paused in the car, resume it there once. The wall charger controls the current it offers, and the car decides when to take it.

Save a lower **Charging current limit** for the car under **Car** if you want PELS to enforce that limit through the charger. A Tesla Power Connect device can monitor the Wall Connector while PELS controls the car through Tessie.
