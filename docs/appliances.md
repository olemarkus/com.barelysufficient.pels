---
title: "Appliances: Start the Dishwasher at the Cheapest Time"
description: How PELS starts a Home Connect or AEG dishwasher once, at the cheapest start before it should be ready.
---

# Appliances

PELS starts a dishwasher's program once, at the cheapest time before it should be ready: the start where the whole program, from start to finish, costs least. It works with Home Connect and AEG dishwashers whose Homey app offers a remote start, and runs their Flow actions through your Homey API key.

## Setting it up

Open **Settings → Devices**. Each dishwasher PELS finds is listed under **Appliances**, after your other devices. The switch on its row lets PELS start it. The line under its name says what PELS is doing, such as `Starts 02:15 · Ready by 07:00`, `Running` or `Paused by PELS · Resumes when there is room`. It reads `Running` also for a program you started yourself. `Paused` shows on a dishwasher whose app reports a pause, for a program paused at the machine, which PELS does not resume. While the switch is on, a second line says what to set up first when PELS cannot start the machine: a Homey API key with Flow permission, an update of the dishwasher's app in Homey, a program selected and remote start on, or remote start turned off and on again for the next run.

Open the dishwasher to see its page. It shows the same lines at the top, the Homey API key when that is what is missing, and its settings:

- **Let PELS start this appliance.** When you turn on remote start on the machine, PELS starts the program once, at the cheapest time before the **Ready by** time. Turning it off cancels a planned run. On a program PELS started, it ends PELS's part: PELS resumes its own pause first, and leaves the program to finish.
- **Ready by** is used each time you turn on remote start on the machine. Change it while a run waits, and PELS plans that run for the new time. If the new time is too close for the program to finish, PELS starts it at once.
- **Maximum power** is the highest power the dishwasher draws, in watts. With it set, PELS waits at the cheapest time for room for that amount under your limit before it starts the program, and keeps that room for a few minutes after the start. Without room, it still starts in time for **Ready by**. The resume of PELS's own pause waits for the same room. Leave it empty and PELS starts at the cheapest time without waiting for room. The field is not shown after you choose **Use prices without a meter**.
- **Pause when nothing else can be limited**, on an AEG dishwasher. PELS pauses the program only when every other device is already limited and your home is still over your limit, at most once an hour. It resumes its own pause when there is room, at the latest by the end of the next hour, so a paused program can finish after **Ready by**. Turning it off while PELS holds a pause resumes the program at once.

While PELS waits for room, the line reads `Starts when there is room under your limit`. At the latest start PELS starts the program regardless. PELS learns how long the program takes from the runs it sees.

PELS never stops a program and never turns the machine off. PELS leaves a program you pause yourself alone until it ends, also after you resume it.
