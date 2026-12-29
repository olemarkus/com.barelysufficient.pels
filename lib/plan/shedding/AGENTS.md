# Shedding Planner

`lib/plan/shedding/` is the sole owner of selecting devices to limit for grid import, capacity, daily budget, and hourly budget. `lib/plan/planDevices.ts` materializes its `shedSet`, reasons, and step targets; it does not select additional devices. Execution and transport remain outside this module.

## Candidate and step decisions

- Offer only devices with positive measured draw and an action that reduces demand. A zero-draw candidate offers no relief and must not receive a speculative shed command. A preemptive need to keep a device off belongs in admission, not shedding. A temperature restriction requests less demand without promising an electrical target: ordinary pacing may give it the existing bounded opportunity to respond, but urgent selection banks no temperature relief.
- For a stepped device, price every reachable lower rung with `resolveSteppedShedLadder`; rejecting the next rung because it frees nothing must not hide a deeper useful rung. `set_step` stops at the deepest non-off-classified rung; `turn_off` may include the off rung. Use `isSteppedLoadOffStep` for that classification.
- `resolveStepChangeKw` is the common price of a step transition. It prices every rung at its nameplate `planningPowerW`, never the learned step power: the learned figure is at or below nameplate, so on the target side it can only under-reserve a climb or over-credit a descent. A single-phase EV amp ladder retains nameplate descent targets: a car drawing below its current cap may continue at the same draw after a small reduction. Other EV descents scale the target nameplate by the measured-to-nameplate ratio, capped at one, so a single-phase car on a three-phase preset remains a useful limiting candidate. Ordinary loads retain nameplate descent targets. A descent cannot credit more than measured draw. A climb's current side is the smaller of measured draw and the current rung's nameplate, and 0 without a positive reading, so a climb never commits less than the target's nameplate minus what is measurably flowing. Determine direction from profile order, with an observed-off device at position zero. Learned step power belongs to smart-task energy planning.
- An unmetered relay with last-resort control may be switched off after ordinary limiting is exhausted and its pending relief had time to settle. Choose one relay, lowest last-resort priority first, then wait for another whole-home reading after the command settles or times out. Credit no relief for the cut. The one-time meter-outage pass can switch off all eligible last-resort relays.
- Choose a stepped rung when the ranked candidate is spent, using the deficit still open at that turn. The chosen `shedStepTargets` rung is the delivered rung; materialization does not recompute it. Ranking may use the maximum available relief, but not a rung that has not yet been chosen. Bank relief before asking whether the deficit remains.
- The start-policy hold applies only while Power-limit control is off. Readers of the active policy use `startPolicyInForce`; the stored `startPolicy` records the owner's choice and is used to detect its withdrawal. Power limiting being turned on pauses, rather than erases, that choice.

## Evidence and reporting

- Record a reason through `candidateSkipLog.ts` when a controlled device is excluded from candidate gathering. An uncommandable device is outside candidate scope.
- A binary device whose app refused PELS's stop is no candidate until its refusal backoff ends (15, 30, then 60 minutes, owned by `admission/binaryCommandReachability.ts`), and no hold or restore swap sends it a stop meanwhile. While it stays on, the restore lane keeps it rather than parking it as off, and a stepped device keeps moving its step both ways: shedding offers its lower active steps and no off step. Retrying it cannot succeed, and its banked relief would keep the shortfall from opening. A refusal is Homey answering the write with a device error (`isDeviceRefusal`); a PELS-side guard, a transport or gateway failure, a Z-Wave relay that sent no acknowledgement (`TRANSMIT_COMPLETE_NO_ACK`) and a Z-Wave command Homey could not send (`TRANSMIT_COMPLETE_FAIL`) are not refusals and keep their own retry.
- A stepped device that refused its last step down (`refusedStepId`) stays a candidate and is asked again, but `isReliefRefused` banks nothing on it, so the next ranked device covers the deficit, and it neither counts as actionable load nor holds the shortfall shut. An unacknowledged relay off follows the same rule.
- A reading that does not yet show a shed's relief is not evidence for deeper shedding. For 30 s after each shed decision, `pendingRelief.ts` credits the relief that decision banked: in full while the device's own meter shows it still drawing above the decided state, and until the whole-home reading has fallen by half of it once delivered. The reading's fall is laid against the oldest decisions first, so a lagging meter that shows only an earlier step does not retire a later one. A decision past its window credits nothing but keeps its claim on the fall while a newer one stands, and a decision the reading has seen takes the fall it claimed with it (the committed latch's reading is lowered by it), so each decision is measured only against the fall it alone can claim. Held devices stay at their decided rung, and only the residual is shed. A held stepped device's deeper rungs are priced net of its draw above the decided rung, never from the meter alone. Each decision keeps its own stamp, so a later residual shed never extends an earlier one. A held device chosen again after delivering gets a new decision beside the old one, which keeps its stamp; one that has not delivered has the new relief added to its newest decision on that decision's stamp, and an older unconfirmed command banks nothing and escalates. An EV charger drawing over its held rung by less than 5% of that rung, and less than half the gap to the rung above, has landed: that excess is mains voltage. The allowance decides only whether it landed; deeper rungs reuse the decision-time scaled target draw; a step echo must not change that scale before power responds. Other ladders get no allowance. A device that leaves the snapshot drops out of the credit. A same-sample rebuild holds decisions in their window and adds nothing. Use `PlanEngineState.shedPlanLatch`, not the final plan's merged shed set, for this module's own credit. This is bookkeeping about the planner's decisions, not settle: it reads no settle tolerance or timing off a device.
- The whole-home sum cannot tell a lagging meter from a new load that masks a delivered shed, and a device meter that lags its own off reads as undelivered, so in both cases a new load is under-answered until the window ends. That is accepted: under an hourly-average cap it costs a few watt-hours, while cutting the next device costs comfort or charge.
- An exact native relay NO_ACK withdraws the matching decision's usable credit on the next meter verdict. Its bounded historical claim still protects unrelated credits from an overlapping fall. A failed relay that still reports ON keeps its restrictive posture while the relevant pressure persists. A new eligible meter decision may retry it after the executor's deadline and credits zero prospective relief for that retry. A repeat against reported OFF requires a separate meter permission for pressure remaining after the other options. See `notes/state-management/zwave-relay-shed-recovery.md`.
- `shedReliefAudit.ts` logs each decision's credited relief beside the whole-home and device meters a minute later (`shed_relief_observed`, with `soleDecision` for lines no other shed or restore overlapped, and `otherDevicesSteady` for lines where no other device's own reading moved past 0.2 kW or went missing). Only a switch-off that is both is handed back as the device's fall. It is observation for the logs only: no decision reads it.

## Declining to shed is not deciding there is no overshoot

- `shedActionable` controls whether this cycle selects new devices. `actionable` controls the shedding-active latch. When selection is deferred but overshoot remains, keep the latch active so already limited devices do not resume into the breach. An empty new `shedSet` is not a release decision.

See `notes/state-management/actuation-clocks-and-settle.md` for timing and `lib/plan/AGENTS.md` for planner-wide boundaries.

## Grid import pressure

A breached grid target bypasses period grace and recent-resume grace. The
shared pending-relief window credits only undelivered relief under grid
pressure. Delivered relief is retired on the next aggregate observation even
when unmanaged demand masks its fall; period pacing retains its aggregate
confirmation policy. Restoration keeps the shared timing gates and clear
band, bounded to 10% of the grid target for low-power connections.

Grid pressure and draw above the actual-cap projection spend only electrical
relief. Temperature restrictions are still requested in ranking order, but
cannot stop the selection of direct controls. A historical demand credit is
retired permanently when urgent pressure arrives, including after a target
echo. A pending temperature command cannot conceal actual-cap shortfall.
The withdrawn latch retains its bounded historical claim on aggregate falls
while newer electrical credits need ordering; it contributes no usable credit
and cannot become eligible again.

An urgent cycle sizes new cuts against the largest capacity-pace, grid, or actual-cap deficit,
bounded by the binding deficit, before subtracting pending electrical relief.
It does not turn a larger daily-pace deficit into an urgent electrical cut;
the next meter-driven build decides the remaining pace pressure. An exhausted
period retains its own full-import target or shed-everything directive.
