# Appliance programs

PELS starts a dishwasher's program at a cheap time and, on an appliance whose
app offers it, pauses the program as a last resort. Two integrations read
their apps by public capabilities and run their Flow action cards on the
owner's Homey API key:

| App | Reads | Start | Pause and resume |
| --- | --- | --- | --- |
| Home Connect (`homey:app:com.home-connect`, driver `dishwasher`) | `remote_control_start_allowed`, `bshc_string.progress`, `bshc_string.remaining_time` | `remote_start` | none |
| Electrolux/AEG (`homey:app:com.electrolux-aeg.ocp`, driver `dishwasher`) | `measure_applianceState`, `measure_remoteControl`, `measure_timeToEnd` | `execute_dishwasher_command` with `what: START` | the same card with `PAUSE` and `RESUME` |

Neither machine is a managed device. On both apps `onoff` follows the
machine's power, and on AEG setting it off stops the program, so the adapters
read it under a read-only id of PELS's own (`pels_appliance_machine_power`,
where a live `onoff` report goes too) and never as a control. PELS never
writes it, and never stops a program. For the same reason neither is offered
under Add a device as a switch to limit, as a last resort or with a metering
socket (`hasGenericSetupControls`). A Home Connect machine that is off
reads as idle and offers no remote start; a power reading PELS cannot accept
makes it unreadable.

## Readings

- Home Connect has no program-state capability. Progress `N%` and remaining
  `M:SS` (or `Loading...` as a run starts) show a program; both read `null`
  when it finishes, which reads as the end of cycle, as does `100%`. A
  percentage alone does not show that a program still runs, so only a change
  in it does. A remote start is offered only on a selected program that has
  not begun (`0%` with an `M:SS` remaining time) while remote start is
  allowed and the machine is on. An owner's stop leaves the last percentage, so PELS cannot tell
  it from a program in progress: a Home Connect session the owner stops ends
  on the clock net, and a finished one as `cycle_end`.
- AEG reports `Idle`, `Off`, `Ready To Start`, `Running`, `Paused`,
  `Delayed Start`, `End Of Cycle` and `Alarm`, and remote control `Enabled`,
  `Disabled` or `Temporary Locked`. A remote start is offered when remote
  control is `Enabled` and the machine is `Ready To Start`. A program that
  goes from `Running` or `Paused` to `Idle`, `Off` or `Ready To Start`
  without `End Of Cycle` was stopped by the owner (`owner_stopped`).
- A value the integration does not know is rejected at the read rule, so the
  last accepted reading stays; a field that was never read makes the
  appliance unreadable, and PELS waits.
- Appliances join the live capability subscription, so a program change
  reaches PELS between full device reads. It never triggers a plan rebuild.

## Sessions

A session is one program run. Outside one PELS sends nothing.

- **Arming.** When the owner offers a remote start at the machine, PELS arms
  one run, ready by the appliance's ready-by time of day. The owner's switch
  (Home Connect `remote_control_start_allowed`, AEG remote control `Enabled`)
  may stay on across programs, so one stretch of it on arms one run: it does
  not arm another after the end of cycle, and a program the owner runs while
  it is on spends it, also when PELS sees it only as Home Connect progress
  past 0%. Only a reading with the switch off opens the next. The state is
  persisted, so a restart never arms or starts twice. A change to the
  appliance's Ready by moves a run that waits for its start
  (`appliance_ready_by_changed`, logged once), counted from the change: a
  latest start already past starts the program at once.
- **Switch-off.** Turning off `appliance_settings.enabled` cancels an armed
  run (`cancelled`; the switch's stretch stays spent) and ends PELS's control
  of a program PELS started (`disabled`), after it resumes its own pause if
  one is in force. A program the owner started stays a pause-only session.
  Turning off the pause switch resumes PELS's pause in force and ends no
  session.
- **Start.** A program can heat several times, at times PELS does not know,
  so PELS prices the whole program as a flat load over its length. Each tick
  prices every start between now and the latest start, ready-by less the
  program length, by the average price from that start to the program's end,
  waits while prices do not cover every such window, and takes the cheapest
  (the earliest of equal ones). The program length is fixed when the session
  arms: the longer of the longest program PELS has seen on the appliance and
  the machine's own reading of the selected program in the reading that
  shows it ready (Home Connect `bshc_string.remaining_time`, AEG
  `measure_timeToEnd`), else 180 minutes. The longest program grows only
  from a run seen through to its end of cycle from a start PELS saw (its own
  start, or the machine going from ready to running), less the time PELS
  held it paused; an owner stop, the clock net or a program first seen
  mid-run teaches nothing. With a Maximum power set and the home metered, a
start at the cheapest time goes only once the planner admits it (see
[Room under the limit](#room-under-the-limit)); without one, or under
price-only control, it goes at the cheapest time. At the latest start
PELS starts whatever prices and capacity say. `appliance_start_sent` says
  why: `cheapest`, `capacity_room` (the cheapest start, after a plan found
  no room for that request; a request no plan has refused, such as the new
  one a Ready by change makes, reads `cheapest`) or `latest_start`. A plan
  is logged
  (`appliance_start_planned`) only when its start time or reason changes, and
  never stored, so a capacity hold logs once and writes nothing. A start is spent before
  it is sent: a missing answer is never retried, and an app that refuses it
  ends the session.
- **Pause** (AEG only, per-appliance switch, default off). Only when the
  plan's last-resort lane may escalate and has no last-resort relay left to
  cut: every limitable device is at its floor and the home is still over its
  limit. At most one pause per clock hour of the home's time zone per
  appliance, across sessions: the hour is kept on the appliance's own record,
  and a refused pause spends it. The last-resort read counts only while the
  plan belongs to the current capacity period.
  PELS resumes only its own pauses:
  when the home is no longer past its last resort and, with a Maximum power,
  the planner admits the resume, and in any case by the
  end of the hour after the pause hour. With pause on, the limit outranks
  ready-by. AEG reads its cloud every few minutes, so a `Running` reading in
  the first 10 minutes after a pause is no answer. At the end of that window
  PELS marks the readings afresh: a `Paused` reading after it is still its
  own pause, and only a change from the marked readings shows the pause did
  not take. PELS then pauses no more in that program, but still sends the
  resume of this pause by its deadline. A refused pause leaves the program to
  the owner; a refused resume ends the session. Each logs
  `appliance_pause_not_applied` with its reason (`ran_on` or the delivery,
  such as `refused`). `appliance_pause_sent` and `appliance_resume_sent`
  carry `last_resort`, `room`, `hour_limit`, `pause_unconfirmed` or
  `release`. A pause PELS sent is never left without a resume: PELS resumes
  it before it gives up the authority to hold it (`release`), as the clock
  net and the switch-off end the session, and at the next tick once the
  appliance's pause switch is off, readable or not; that session then runs
  on as one PELS does not pause. The resume deadline holds while the machine
  cannot be read.
- **Owner actions.** An owner pause or stop ends PELS's control. A program
  the owner paused stays the owner's after they resume it: PELS opens no
  session on it until the machine reads idle, end of cycle or ready to start
  again. The same holds after a refused or unconfirmed resume, the clock net
  and the switch-off. A program the owner starts on a pause-enabled appliance opens a
  session that PELS may only pause and resume.
- **Simulation.** The same decisions and log events, with no card run. A
  simulated start ends the session; after a simulated pause the program runs
  on, so no resume follows. The resume of a real pause still goes out when
  Simulation mode comes on mid-pause.

## Room under the limit

With `appliance_settings.maximumW` set, PELS assumes the appliance may draw
that much for the whole run, and admits its start, and the resume of its own
pause, as it admits turning a last-resort device back on
(`decideLastResortStart`, `lib/plan/restore/lastResort.ts`), with no planner
device of its own:

- After each tick the appliance owner hands the planner the requests it
  stands on, the whole set, replacing the last (`ApplianceAdmission.submit`,
  `lib/ports/appliance.ts`): a start whose cheapest time is now, or the
  resume of a confirmed pause while the home is not past its last resort,
  and only while the command could leave PELS (ready, or a simulated start).
  A request names its session (`sinceMs`: the arming for a start, the pause
  for a resume), so a verdict answers that request and no earlier one. A
  tick that fails, stops early or is dropped while another runs hands over
  what it reached, or nothing.
- The next build's restore pass judges them (`lib/plan/restore/applianceAdmission.ts`,
  which holds the order): in a pass that may restore at all, before the
  last-resort relay target, an above-limit relay and ordinary restores; a
  resume before a start, then the earlier session, then the appliance id;
  at most one admitted per build. It needs a meter reading after the
  session began and after the last restore, no other device's recovery
  unconfirmed, no pending swap, and room for the full maximum plus the
  restore buffer on every live axis (capacity, grid, daily budget, the
  lowest phase), after every startup reserve. A resume within five minutes
  of its pause needs the raised requirement of a device limited just now.
  With no limit on at all there is nothing to judge against, and it is
  admitted. It never sheds another device to make room, and while it waits
  it holds nothing.
- An admitted request holds every other restore that build, as a
  last-resort start does (`reserved_for_start`). The plan carries the
  verdicts (`DevicePlan.applianceVerdicts`), and the next tick starts or
  resumes on an admitted one (`lib/plan/applianceGridRead.ts`). No measured
  plan for this period reads as no room.
- The hold is bounded, in one place (`APPLIANCE_ADMISSION_GRANT_MS`,
  `lib/plan/applianceAdmissionInbox.ts`, two ticks): a submission counts for
  that long after it arrived, and a request is admitted for at most that
  long in one unbroken run of builds that admit it. A build that does not
  admit it ends the run, so a request that waits again for room can be
  admitted afresh. A request that was admitted for the whole bound and
  never went out (a start given back unsent, say) then reads not admitted
  until the owner has left it out for that long; within its session that
  leaves it to its latest start, or a resume to its hour limit.
- A start or resume that may have reached the machine (`sent` or `unknown`)
  on an appliance with a Maximum power, outside price-only control, is recorded with
  the executor (`recordApplianceStart`), also when the latest start or the
  hour limit sent it regardless: its maximum stays reserved for one restore
  cooldown, which cannot end early, and other restores wait for a reading
  taken after it, as after a last-resort start. Nothing is debited for the
  rest of the run: the meter shows it.

A clock net ends a session that outlives its program, and the pauses PELS
held, by three hours, or that never started within an hour of its latest
start, or of its arming when it armed later.

## Owner setup

A command needs the Homey API key with Flow permission, and the card in the
appliance's app. A card missing from the shared card inventory's last read
has it read again, at most once a minute (the inventory's own `resolve`), so
an app installed or updated since PELS last looked is found within a tick or
two; until then, and while the card stays missing, the need is `app_action`.
While a need stands PELS logs `appliance_command_blocked` with the
setup need once and keeps the command unspent. A command that is ready but
never leaves PELS (the previous action still in flight, the key not ready or
refused by Homey, this Homey's address unknown) logs
`appliance_command_unsent` once and is not spent. Either way the stored record is the one the
command was decided on, so nothing is rewritten tick after tick.

## Settings UI

Settings → Devices lists each appliance PELS reads in an Appliances group
after the class groups, from `/ui_devices` (`appliances`, whole-home reads
only; a scoped read clears them). An appliance is not a managed device: the
settings UI reads it beside the devices in the same refresh, and the planner
sees only its start and resume requests. The appliance owner resolves each
entry (`ApplianceController.readForUi`): whether the machine can pause, what
the owner must set up first (`need`: a Homey API key, Flow permission, the
app's start card, remote start at the machine, a machine not ready to start,
a switch to turn off and on again because this stretch already armed a run,
or an appliance PELS cannot read now), and one status:

- `idle`, or `done` for 12 hours after an end of cycle. For 12 hours after a
  run that never ran, `idle` carries why (`not_started`, `start_refused`,
  `cancelled` when the offer was withdrawn or the switch turned off, or
  `simulated_start` when Simulation mode sent no command) and when. Neither last outcome shows over a program at the machine: with no
  session of PELS's, a program the reading shows running (`running`, or Home
  Connect progress it offers no start on while remote start is on) reads
  `running`, and one paused at the machine reads `paused` with `by:
  'machine'` (`Paused`): the owner's pause, which PELS does not resume. With remote start off, Home Connect progress
  cannot be told from a selected program that has not begun, so it reads as
  no program. A Home Connect program the owner stopped part-way leaves its
  progress, which reads `running` until the machine shows another program,
  ends or is switched off: with no session there is no clock net.
- `armed` carries the ready-by target and the latest start decision. It can
  be choosing, waiting for electricity prices to cover the possible runs,
  waiting for room under the limit, or showing the cheapest start. Armed
  start and target labels include the date in the home's time zone.
- `starting` means PELS sent the start and the machine has yet to confirm
  it. `running` also covers a pause the machine has yet to confirm. A run
  PELS started carries its target and a late-finish warning when the
  target has passed or the start plus its planned duration and confirmed
  pause time exceeds the target at minute precision. A machine that cannot
  show an owner stop also shows the time PELS sent the start.
- `paused` with `by: 'pels'` (`Paused by PELS`, with `Resumes when there is room` under
  it: a confirmed pause of PELS's, and while its resume is on its way) or
  `by: 'machine'` (`Paused`, with `Resume it on the machine` under it: a
  pause PELS did not send, which it does not resume).
- `unavailable` while PELS cannot read its own session record.

The field is absent until the post-startup wiring runs the owner, so an empty
list means no appliance was found, and the group is left out. Each row shows
the status at the card's supporting size, what the machine needs only while
its switch is on, `Waiting for an update from this appliance.` while it has no
reading (whatever the switch; the payload cannot tell a device Homey reports
unavailable from one without a reading, so the row has no Unavailable chip),
and no power figure. The row's switch (in the Managed column) writes
`appliance_settings.enabled`, never `managed_devices`; Limit and Price show
the `—` placeholder of a column that does not apply. The row cells and chevron
come from `deviceCardCells.ts`, shared with the class groups.

The row opens the appliance's device page in the device overlay. The panel is
marked `data-appliance-page`, which hides every section of a managed device,
including Report a problem (its form lists runtime devices only), and shows
one appliance section in the device page's grammar: the status as the hero
headline with the need as its subline, the Homey API key block directly under
the hero while the switch is on and the key or its Flow permission is missing
(the hero then states no need, as the block does), and one settings card with
the start switch, Ready by, Maximum power (not under price-only control,
where no room is checked) and the pause switch (only on a machine that can
pause). With the switch off the page, like the row, asks for nothing. No device id is current
while it is open, so the device repaints pass it by; it repaints on each
appliances read and closes once its appliance is gone.

The page writes `appliance_settings` (the whole entry, with `maximumW` only
while it is set, refused unless `isWritableApplianceSettings` accepts the
map). Maximum power is a text field with a numeric keypad, because a number field
reads text it cannot parse (such as `1,5`) as empty. It saves on change; only
an emptied field clears it, and a value that is not digits for a positive
whole number of watts saves nothing and puts the field in its error state.

The owner ticks every 30 seconds, and at once on an `appliance_settings`
write (the settings handler's `onApplianceSettingsObserved`; a write that
lands while a tick runs waits for the next). An open page learns of a change
through the existing `devices_updated` push, which makes it read
`/ui_devices` again: a tick that changes what the settings UI shows of any
appliance (its status, or the need its reading and record give) sends it
once, and a tick that changes nothing sends none. The comparison never asks
a command's readiness, which can read the card inventory, so a need that
only the Homey API key, its Flow permission or the app's card changes
reaches an open page on its next devices read: the key block's own refresh,
the push after a device refresh, or a reload.

## Log events

`appliance_session_armed`, `appliance_ready_by_changed`, `appliance_start_planned`, `appliance_start_sent`,
`appliance_pause_sent`, `appliance_resume_sent`, `appliance_pause_confirmed`,
`appliance_pause_not_applied`, `appliance_program_running`,
`appliance_session_ended` (with its reason), `appliance_command_blocked`, `appliance_command_unsent`,
`appliance_command_unanswered`, `appliance_settings_unreadable`,
`appliance_sessions_unavailable`, `appliance_tick_failed`, and the key
owner's `appliance_action_failed`.

## Settings keys

`appliance_settings` and `appliance_sessions`; see
[settings key ownership](settings-key-ownership.md).
