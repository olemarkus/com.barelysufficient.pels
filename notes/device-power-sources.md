# Device power sources

## One rule

A device's power comes from Homey: its own meter (`measure_power`), a
metering socket chosen on its page, or Homey Energy describing a draw
("Energy used when on" above 0, or Homey's own approximation). PELS never asks
for a power figure. A device with none of these has no power reading: an
on/off relay without one is limited as a last resort, or not at all.

Homey cannot clear "Energy used when on/off" once set, so 0 for both is how an
owner says "no figure". A Homey Energy value that comes only from those
settings at 0 is not a reading (`lib/device/managerEnergy.ts`).

## Expected power

The expected-power ladder (`lib/device/devicePowerEstimate.ts`) reads, in
order: a figure set by the legacy "Set expected power" Flow card, the device's
own load setting, the learned peak from its meter, Homey Energy, and a default.
A figure typed in "Power when running" (`device_expected_power_overrides`
with origin `settings`, or no origin) is on the ladder, above the load setting,
only for a device without on/off control that has a power reading (its own
meter, a metering socket or Homey Energy): there it corrects the running power
PELS learns, for example a thermostat PELS has not yet seen run at full power.
The device page shows the field for those devices, except a stepped load,
which is sized per step. Every other typed figure is not on the ladder and
stays stored, so an older version reads it again after a downgrade.

A card names no figure PELS only assumed: the default rung gets no
"≈ … kW when active" line. The device page says "PELS is learning this
device's running power" for a metered device without a learned peak.

## Conversion of typed figures

`FlowBackedDeviceState.convertTypedPowerFigures` runs once per boot, on the
first accepted device read the plan pre-pass already does
(`setup/homeRuntime/planDevicePrePass.ts`). It is cheap by design:

- one pass over the typed figures, which is empty on most installs;
- it reads only the device setup PELS already holds, with no extra Homey reads;
- no timers, confirmation passes or state between boots;
- it writes only when something converts: one write to `last_resort_devices`,
  one to `device_expected_power_overrides`.

A typed figure converts when the device is managed, has Power-limit control on, and
its setup offers last resort without a meter (no reading, a usable on/off
switch, no socket). It becomes the last-resort maximum, rounded to whole watts,
and the typed figure is removed. An existing grant keeps its own maximum. If
the grant cannot be written, the figure stays and the next boot tries again.
Each conversion is logged (`typed_power_figure_converted_to_last_resort`).

A typed figure on a relay with Power-limit control off is not converted: that would
grant control the owner did not give. The device page prefills Maximum power
from it when the owner turns Power-limit control on. A typed figure on a
device with a reading is ignored.

## Device page

The Power section starts with where the power comes from:

- "Measured by this device, now 1,500 W" / "Measured by <socket>, now 1,500 W"
- "From Homey Energy: 2,000 W when on" with "Change in Homey"
- "No power reading", with the ways to give it one: choose a metering socket,
  set "Energy used when on" in Homey, or limit it as a last resort with a
  Maximum power. A Flow figure is no reading: the line under says "A Flow sets
  its expected power to 2,000 W."

The metering-socket picker follows. Power-limit control is one switch, with one
name everywhere: an ordinary switch for a device with a reading, the
last-resort switch with Maximum power for an unmetered relay, never both. Both
save as they change. Last resort, on every surface: "Last resort: PELS turns it
off only when limiting other devices isn’t enough or the household meter stops
reporting, and turns it back on when there is room." A last-resort relay that
gains a reading keeps its grant and offers "Now measured. Use the reading to
limit it like other devices.", which removes the grant and turns ordinary power
limiting on.

## Asking for a reading

Nothing asks for setup while Power-limit control is off: PELS leaves the device
alone, and its card says "Power-limit control is off". With Power-limit control
on and no reading, the device's setup decides what is asked
(`ExternalDevicePower.isLastResortAvailable`, the same answer as the setup
entry's `lastResortAvailable`, thermostats included):

- last resort offered: the card says "No power reading. Set a Maximum power
  under Power to limit it as a last resort.", the device page shows the switch
  On with an empty Maximum power ("On · needs Maximum power"), and a
  dismissible "Set a Maximum power for <Device>" recommendation replaces the
  Devices-list triangle. Turning the switch off turns Power-limit control off.
- in a home without a whole-home meter there is no limit to hold, so last
  resort is never offered: a managed on/off device is asked for "Energy used
  when on", which its energy Smart task counts from.
- otherwise: the card, the Devices-list triangle and the Power section ask for
  "Energy used when on" in Homey and link its guide.
