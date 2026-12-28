---
title: "Appliances: Start the Dishwasher at the Cheapest Time"
description: How PELS starts a Home Connect or AEG dishwasher once, at the cheapest start before it should be ready.
---

# Appliances

PELS schedules your selected dishwasher program when you turn on remote start. It looks for the cheapest start that gives the whole program time to finish by your **Ready by** target. It works with Home Connect and AEG dishwashers whose Homey app offers remote start.

## Setting it up

1. Open **Settings → Devices**, find your dishwasher under **Appliances**, and open its page.
2. Turn on **Let PELS start this appliance** and set **Ready by**.
3. If PELS asks for an API key, create one with **Flow** permission in the **Homey Web App → Settings → API Keys**, then save it on the dishwasher's page in PELS.
4. Select a program on the dishwasher and turn on remote start. This gives PELS one run to schedule. For the next run, turn remote start off and on again on the machine.

The dishwasher's page and Devices row show the run status and any action needed, such as updating the appliance's Homey app or getting the machine ready. The Devices row also has a switch to let PELS start the dishwasher. Turning off **Let PELS start this appliance** cancels a planned run. If PELS already started the program, it resumes any pause it made and leaves the program to finish.

## What the status means

- **Waiting for electricity prices** means PELS needs more prices to choose a start for the full program. Scheduled starts and finish targets include the date.
- **Ready by** is your finish-time target. Changing it while a run waits moves the plan. If the planned program duration makes the target too close, PELS starts as soon as it can and warns that the program may finish late.
- With **Simulation mode** on, PELS shows the simulated start and sends no start command. A simulated start uses the current remote-start offer. To run the program through PELS, turn off **Simulation mode** under **Settings**, then turn remote start off and on again on the machine.
- **Running** also appears for a program you started yourself. **Paused by PELS** means PELS will resume the program. If the page says to resume it on the machine, PELS leaves the program to you, including after you resume it.

## Power limits and pauses

- **Maximum power** is the highest power the dishwasher draws, in watts. Set it to have PELS wait for enough available power at the cheapest start. While waiting, the status reads **Starts when there is room under your limit**. PELS reserves that power for a few minutes after the start. Once waiting any longer would push the expected finish past **Ready by**, PELS starts even if it is still waiting for electricity prices or available power. A resume of PELS's own pause also waits for available power. Leave the field empty to start without waiting for power. This setting is hidden when you choose **Use prices without a meter**.
- **Pause when nothing else can be limited** is available for AEG dishwashers. PELS pauses the program only when other devices are already limited as far as possible and the home is still over its limit, at most once an hour. It resumes its own pause when there is room, or by the end of the next hour, so a paused program can finish after **Ready by**. Turning the pause switch off resumes a program PELS is holding.

PELS learns the program duration from runs it observes. It never stops a program or turns the dishwasher off.
