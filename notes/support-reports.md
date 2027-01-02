# Problem reports

The reporting owner in `lib/diagnostics/` prepares an immutable incident snapshot
when the user selects **Send report**, and the settings UI sends it straight away.
The UI shows the user's own description, not the captured report, which is not
written for people to read.

The only other senders are the daily report and reports on specific events, each only
when the owner turned it on (Settings → Advanced → Diagnostics reports: the
`daily_diagnostics_report` and `event_diagnostics_reports` settings; off by default,
offered on every install). Homey files every report as submitted by the user, and the
switch is what makes that true of a report nobody pressed Send for (owner, 2026-10-25).
There is no analytics collection. A report says which it is: `trigger` is `owner`,
`daily` or `event`.

Reports contain the description, incident time, selected home/device, an explicitly
selected slice of persisted device activity, the device events PELS kept, PELS's
kept log, and allowlisted current readouts.
Activity is the state and reason PELS presented; it is not an actuator audit trail.
The default window starts an hour before the incident, the wider one 24 hours
before it, and both run to capture: owners report after the fact, and what followed
the incident, such as a car reporting its plug-in hours late, is often what explains
it. Activity keeps the preceding recorded state for each device. A report's
activity row leaves out the row id, the recording session and the tone, which
follows the state: the section lists each recording session once, so a restart
still shows.
Current readouts retain their timestamps and are separate from incident history.
Daily reports include the two-letter country code when PELS can resolve Homey's
configured location against country boundaries on the hub. Only the country code
is added to the report.

Device events (`lib/diagnostics/deviceEventStore.ts`) are what PELS observed and
decided about a device, in its structured-log event's shape, kept beside the
activity history in the userdata database for 7 days and 200 events per device. A
device report includes every kept event about the device and its related devices
(the cars that may pair with a charger, or the chargers that selected a car),
whatever the report window. A missed car link is explained by a plug-in and a timeout
that may lie hours before the reported time. A report carries at most 300 of them,
about 150 KiB, keeping those nearest the incident and stating how many it left out. The car link records
plug-ins and unplugs on both sides, each wait to identify the connected car, the
timeout with the cars it waited for and why past matches did not decide, and a
selected car that reported its plug-in after the window. A charger or car report
also carries the current car link (`Current car link`).
Power-limit setting changes keep the previous and
new accepted values per device, including the configured limiting action and
its heating and cooling limits when applicable.
A Main device report carries the device's smart task (`Current smart task`): the
stored task; `plan`, its recorded plan (decision, learned rate, the latest revision's
reason and bookings, and whether it booked the capture hour); and `lastCycle`, the
smart-task controller's latest per-cycle decision (`planned`, `idle` with its hold
cause, or `inactive` with the reason code naming the missing precondition). The
controller keeps only that flat record per live task
(`lib/objectives/deferredObjectives/smartTaskCycleRecord.ts`), read through the Main
home scope. `exists: false` is evidence, not an omission: a device held by "Only PELS
starts this device" without a task is off by design. A task store read that cannot
tell is an unavailable section. The task states its `savedPermissions` (each with its
`always` or `at_risk` mode) and the schedule that created it; `plan.hourlyBookings`
sums the bookings per UTC hour, sharing an interval over the hours it spans, a 0 kWh booking included; `lastCycle.permissionsInForce`
names the permissions the producer applied that cycle. `Smart task runs` carries the
device's five newest finalized runs from the plan history: target, start and final
value, outcome, needed and delivered energy, cost, the recorded primary blocker and
contributors with the longest 24 blocked intervals, whether the history classed the
miss as budget-only, and `hours` rows of booked beside delivered energy per hour.
`Smart task schedules` carries the device's task schedules with the permissions each
grants. A Main report about the whole app carries every saved task
(`Current smart tasks`), the runs that finalized in its window (the newest 12) and
every task schedule. It also carries `Learned device rates`: for each device with a
learned profile, task or no task, the kWh/unit smart tasks are sized from, the
accepted and refused sample counts, the up to 64 windows of the last 14 days it rests
on (`sampleColumns` names their fields), and `rejections`, a lifetime tally by reason
of refused samples and dropped windows with the energy each dropped window had summed.
Two reasons are windows no sample refusal counts: `objective_profile_powerless_sub_interval`
(a stretch without power reset the window) and `objective_profile_unpowered_progress`
(the value moved while nothing was drawn, so the window learned no rate). Per-car
profiles are not included. These sections are bounded (about 40 KB at most) and are kept
whole: the log gives way first when a report must fit its size limit. `Current device plan` adds whether PELS
may command the device and which standing hold (start policy, charge target) keeps it
off. The smart-task page opens a report on its device with **Report a problem**, in
every page state, a task that failed to load or already ended included.
Unavailable history or current sections remain visible omissions. Area reports
never substitute Main's data where the selected area's read is unavailable.

The message is PELS-authored. Homey also attaches the app's log, but only its last
100 stdout and 100 stderr lines (seen on a Homey Pro, 2026-10-25), a few minutes on
a busy install. Evidence for anything older has to be in the message.

So PELS keeps its own log (`lib/diagnostics/logTailStore.ts`): every info, warning and
error line, never debug, in the userdata database for up to 48 hours and 10,000 lines,
trimmed every 100 writes rather than with each line.
The info level writes a few hundred kilobytes a day; the opt-in debug topics can write
megabytes an hour. A flood is cut at 20 lines of one event for one device per hour,
and overflow checkpoints record the cut count as it doubles and when the hour ends.
Rebuild completions, realtime capability changes, and sustained hard-cap alert
dispatches get a cumulative allowance of 17, 18, 19, and 20 rows as the hour
progresses. Rebuilds and capability changes reserve the last available slot for a
failed rebuild or a change that PELS did not classify as an echo of its own write.
Temperature target reassertions keep up to four examples per device and command
purpose per UTC hour, with one slot opening each quarter. A daily report keeps
these examples and the matching overflow counts. The overflow key appends the
purpose to the device key. For completed hours covered by the report, add the
retained examples to the overflow count. Overflow is bucketed by UTC hour, so a
checkpoint can include events outside a partial report hour and can lag the
latest drops. Report trimming can remove examples.
Each example gives the latest contrary value and the delay to the first contrary
report. A matching report counts only when the contest record saw it as an
independent device report before the first contrary one.
Lines are written as they happen because Homey exits the process before
`onUninit` runs. The recorder applies saved quotas and overflow checkpoints before
replaying buffered startup lines at their original times. Lines and checkpoints
wait for the active transaction to finish before they are written.
A report carries the kept lines of its window, read newest first up to 2 MiB
so the app never builds more in memory than that, and says how many older ones it
left out. It folds an unchanged call-rate, Flow-conflict or device-health summary
into the line that first reported it, with the last timestamp and a count of retained
occurrences; a changed summary starts a new line. If the report has to trim a summary,
its first timestamp determines the trim order and its entire count contributes to the
size omission total. A busy home's day is about 1 MiB. A daily report about the whole
app (`supportReportLogSelection` in `lib/diagnostics/supportReportLog.ts`) also leaves
out each command PELS sent, its acknowledgement and a stepped device's reported level
(`DAY_REPORT_OMITTED_LOG_EVENTS`): its activity already records the states they led
to, and on a busy home those lines alone pushed the morning out of the daily report
(2026-10-26). It leaves out a capability change Homey reported for PELS's own write
(`pelsEcho`, `omitsOwnEchoes`); a change nobody commanded stays. Periodic readings
(`DAY_REPORT_HOURLY_LOG_EVENTS`: the app's memory footprint, the periodic status, and a
device reading withheld and recovered) keep the first line of each key in each UTC
hour, enough to follow a trend. It names what it left out and thinned. A report about
one device, or the hour before an incident, keeps every line.
Every report lists the devices on the Homey (`Current Homey devices`, at most 500): id,
name, class, the providing app (`ownerUri`), driver, availability, and whether PELS
manages it, read from Homey at capture. A log names a device by id only, and why a write
fails often depends on the app behind it. A failed read is a visible omission.
The inventory and the selected `Homey device` in a device support request reuse one
fresh bulk read at capture. Each device carries `deviceSettings` from that read.
An empty settings object is `none`, a missing or unreadable object is `unavailable`,
and an available object carries only allowlisted values with their known units.
An absent or unset field has no entry. A present field with an unreadable value is
marked `invalid`. The allowlist covers Homey's common energy settings and settings
whose meaning the device integration can verify, such as a thermostat's sensor
mode and floor minimum or a charger's configured current.
A car also carries `carReadings`: the values and times its app reports for the cable,
charging and battery level, under the app's own capability ids and before PELS reads
them. A reading the app never filled is `null`. The car's location is not included.
The inventory also carries the advertised target temperature range, the current Homey
value, and its last-updated time when reported. In incident and device reports these
can be compared with the temperature command and its outcome in the kept log. The
settings describe the capture time.
`Installed Homey app versions` records the installed version of every app on the
Homey when Homey exposes it, including apps without devices. Supported integrations also include the firmware
versions their devices publish in Homey. These readings describe the time of capture.
Every report also states the app's memory (`App memory`): Homey's own reading from the
app's `/usage` route (RSS, PSS, shared pages, swap), read fresh at capture or the last
accepted one with its age; the process's page faults and peak RSS; and V8's heap and
compiled code. Homey's memory warning acts on that RSS, which the app sandbox cannot
read itself, and reports from many homes are compared on it, low use included. Without
a Homey reading the section keeps V8's view and the omission says so.
`Homey memory` states the Homey's model, total and free memory, uptime and reboot reason,
picked field by field because the same answer holds network names and addresses. A report
about the whole app adds two histories Homey keeps in Insights at five-minute steps, over
the report's window and at most 48 hours back: the Homey's memory (`homeyMemoryLog`, free
memory on a Homey Pro (Early 2023)) and the app's RSS (`appMemoryLog`). A report after a
stop so holds the hours before it. A step Homey has no value for is `null`; the last one may
still be under way. Five-minute values can miss a shortage that lasts seconds. The Homey's
figures are in MB of 1,000,000 bytes, like its log; the app's log is in MB of 1,048,576, like
`App memory`. A field the model does not provide is `null`, and a read that gave nothing says why.
The current collector does not dump credentials or raw Homey devices into
the message, and of stdout only the structured lines it kept. New sections require explicit field
selection at their diagnostic projection, rather than serializing an owner object.

The authenticated prepare/read/send endpoints operate on report identifiers. Send
requires explicit consent and transmits the saved message, without recapturing
state. Homey's owner-authenticated manager API receives `{message}` at the app's
`crashlog` endpoint. Only App Store installations can submit; for others the UI
offers Copy report, naming the developer's support address (the manifest's `support`
email) as its destination. It shows the text only when the clipboard is unavailable. No new Homey API key is required. The public
[Homey manager API](https://athombv.github.io/node-homey-api/HomeyAPIV2.ManagerApps.html#getAppStd)
documents the optional `message` string, without a size limit.

The description is limited to 1,500 characters and expected behavior to 800.
The message is a plain-text header a person can read, then the evidence, then a
closing marker:

```
PELS PROBLEM REPORT V2
Type: daily, app
Description: <what the owner wrote>
Expected: <when given>
Data (gzip, base64):
<the report document as gzipped JSON, base64, on one line>
END PELS REPORT <id>
```

What the owner wrote can span lines, so a reader takes the data from the line before
the closing marker. That marker holds the report identifier, and gzip's checksum
shows a cut.

The message limit is 512 KiB of UTF-8 bytes, measured after compression. Homey
documents no limit, but on 2026-10-24 it delivered 256 KiB and 512 KiB reports intact
while a 1 MiB report got a log id and was never delivered, so a larger report would
look sent and be lost. A day of evidence compresses to well under the limit. A report
that would still outgrow it leaves out its oldest ordinary log lines first, then its
oldest warnings and errors, and says how many. An owner's report still too large
without any log is rejected, and no other evidence is cut: the owner can choose one
device or a shorter window. Nobody can do that for the daily report or a report on an
event, so they then leave out their oldest activity too, and say how many.

Only the message keeps the evidence. The settings page gets the report's id,
description and subject name, and the message for Copy report.

At most four reports are retained in memory for 15 minutes. Preparing another
report can evict an older draft or finished report, but never an in-flight or
uncertain submission. One submission can run at a time, with a minute between
dispatches; the minute starts with a report Homey may have taken, so one it refused
can be sent again at once. Repeated sends of an existing identifier return its original outcome.
Timeouts and lost responses are uncertain and never automatically retried. Status
checks read PELS's saved outcome; they do not query Homey's received-report store.
App restart expires drafts and submission status. Logs record report identifiers,
sizes, and outcomes, never report content.

## The daily report

A report about the whole app, the activity of every device and every kept device
event and log line since the last report through capture, with the problem text
saying it was sent because the owner turned it on (`SupportReportService.sendDaily`).
`lib/diagnostics/dailyReportSchedule.ts` checks every hour, first 15 minutes after
start so a report never captures a half-started app.

Most homes send one every 43 hours, covering the last 48 hours (`two_days`). A home
with a home battery, or whose batteries are not read yet, sends one every 19 hours,
covering 24 hours (`day`). So does every home for its first reports at a new app
version: the first report after an update is due no later than 19 hours after the last
one, and it and the next one are each followed by the 19-hour interval. A report that
follows more than 24 hours without one covers two days. Each interval is set half an
hour short, so the report goes out on the hourly check 19 or 43 hours on, and an
uncertain one is never sent again. Neither shares a factor with 24, and both move the
report 5 hours earlier in the day, so 24 reports cover every hour: the report's current
state and its newest log lines, which a size limit keeps over the oldest, are seen at
every time of day, not always at the hour the app happened to start. The kept log
holds 48 hours and at most 10,000 lines (`logTailStore.ts`), so a two-day report of a
busy home can start a few hours late; one read stays within the 2 MiB log budget.

When the next one is due, and the last report sent (its time, app version and how many
went out at that version), live in the userdata database and are written before
sending, as if the report goes out, so a restart mid-send or a failed write afterwards
never sends it twice; a write that fails before sending sends nothing. A report that
did not go out restores the last one sent. A due time more than two days ahead was
written while the clock ran ahead, so it counts as due; two days also cover the 23.5
hours earlier versions wrote, so an update right after a report does not send another.
One Homey refused or that could not be prepared tries again 3 hours later. An install
that cannot send at all (anything but an App Store install) captures nothing and checks
again after the full interval. The switch is read again once the report is prepared,
so turning it off meanwhile sends nothing.

For solar homes, the **Solar forecast accuracy** section includes completed local
days ending within the report window. From 20:00 local time, PELS saves the first
available forecast for tomorrow from each source (Homey Energy and PELS's learned
forecast), regardless of the source chosen for planning. It keeps up to seven
forecast days in live storage and expires them even when capture is off. Backups
written before expiry can contain those snapshots. At report capture PELS
matches the forecasts to measured generation by UTC hour. Missing or incomplete
hours stay missing, and each hour with usable actuals carries its available
net-power evidence. The report gives
matched-hour errors and a daily total error when every hour is matched. In
time zones where local midnight falls between UTC hour boundaries, only the
matched-hour errors are available.

## Reports on specific events

A report about the device an event concerns, from an hour before the event through
capture, saying what happened (`SupportReportService.sendOnEvent`). The events that send
one, and what each report is about, are listed in `REPORTED_EVENTS` in
`lib/diagnostics/eventReportSchedule.ts`; a new event is one entry there. Today they are:

- `ev_car_link_unmatched`, a charger whose window closed with no car identified, reported
  about the charger as of its plug-in. Not when every car it could have is at another
  charger (`car_linked_elsewhere`, `explained_at_another_charger`).
- `device_control_contested`, a device that kept reporting another value after PELS set
  one of its settings (its target temperature, on/off state or stepped level): PELS set it,
  the device reported another value, and PELS set it again, at least 4 times on one setting
  within an hour. It is reported about that device as of the first of those rounds, with
  `commanded` and `observed`, the values of the latest round. A report is the device's own:
  the live feed's switch and setpoint events that are not Homey's echo of PELS's write
  (`lib/device/transport/ownCapabilityWrites.ts`), and the step the device or its Flow
  reports. Homey does not say who set a value, so a thermostat that cannot go down to
  PELS's 5 °C and reports 7 °C is counted like a Flow that sets 23 °C, and the event names
  no cause. A retry with no report in between is no round. `ControlContestRecord`
  (`lib/executor/controlContest.ts`) records it. A command the plan no longer asks for, one
  for a device that left the plan of the home that sent it (a device the owner stopped
  managing, say), and one whose command session ended are forgotten, so a later send of it
  is a new command. The same record answers `/ui_devices`'s `controlContest` for each
  managed device from the round that brings its rounds in the last hour to the threshold
  until its latest round is an hour old, so a device that reports another value every 15
  minutes keeps one contest; the settings UI then lists a recommendation and shows a
  notice above Managed by PELS on the device page, with both values. PELS keeps setting
  the device, waiting longer before each re-send the device undoes in a row
  (`reassertHoldUntilMs`), so it does not fight whatever moves the setting back. A turn-on
  waits on the planner's failed-start back-off instead
  (`lib/plan/admission/binaryCommandReachability.ts`).

The schedule checks every 5 minutes from 17 minutes after start (two minutes off the daily
report's hourly check), over the device events kept in the last 30 minutes, so a report
also carries what followed its event. One report per event and device a day, and at most
6 attempts a day in all. What was sent lives in the
userdata database and is written before sending, so a restart or a charger that keeps
failing never sends one twice; one that could not go out (busy, refused, unprepared) is
tried again on a later check while its event is in the lookback. An uncertain one is
never sent again. The switch is read again once the report is prepared.
