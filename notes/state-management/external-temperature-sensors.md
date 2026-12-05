# External temperature sensors

An on/off load with no setpoint of its own, such as a heater behind a relay,
can be given a room sensor under **External sensors** (`device_temperature_sources`).
PELS then runs the load as a thermostat on the sensor's reading.

## One owner, at the Homey edge

`lib/device/transport/externalTemperatureSensors.ts` sits where Homey's device
reads, realtime events and writes enter transport (`DeviceHomeySdk` and
`DeviceWriteService.sendCapabilityWrite`). Above that edge the load is an
ordinary thermostat. Plan input, the planner, the executor, the actuator and the
settings UI's device page carry no fact about the binding, so temperature per
mode, price response, limiting by setback or by turning off, boost, smart tasks
and learning all treat it as they treat any thermostat.

The owner presents the bound load with:

- the load's own Homey class when PELS controls that class, so the device list
  names it as Homey does (a socket stays a socket), and class `thermostat`
  otherwise (a `light` relay). Device configuration counts a socket with a
  setpoint as a room heater (`starvationSupported`), so held-below-target
  tracking covers it as it covers any thermostat;
- `measure_temperature` from the sensor, with the sensor's own timestamp. A
  realtime sensor report is forwarded as a report on the load;
- `onoff` and `target_temperature` held by PELS, each dated when it was last
  set, and kept across restarts in the userdata database
  (`virtualThermostatStore.ts`). It is regenerable state: a lost row restarts
  the thermostat in the relay's state at 21 °C, and the plan writes the mode
  target again;
- the load's own `measure_power` and `meter_power`. Its other capabilities and
  its real `onoff` are hidden;
- `available` only while both the load and the sensor are available.

A transport write to the load's `onoff` or `target_temperature` is taken by the
owner (`takesWrite`). The owner saves the value and sends Homey's echo itself,
with the write's transaction id, before the write answers, as Homey does. The
existing echo and confirmation path therefore settles it.

The relay switch is how this thermostat carries out a write, so a write that
changes what the relay must be answers with the relay's answer, as a real
thermostat's write answers with its device's. The owner sends the switch first
and saves and echoes the value only once the relay takes it. A relay that refuses
the switch (its app answers with an error) fails the write with that error, and the
thermostat keeps what it held. A switch that gets no answer (a timeout or a lost
connection) fails the write too, but may still land: its echo stays recognised as
the owner's own, and if it comes, the write takes effect with its own echo and
transaction id, as a late Homey echo would. It is never read as a switch from
elsewhere. The actuator therefore sees a refused stop or setback exactly
as it sees one from any other device, and its backoff applies unchanged. A write
that needs no switch (a new target the room already satisfies) answers at once.

## The relay loop

The owner switches the real relay with a plain Homey write carrying its own
transaction id. The relay is on below the target by 0.5 °C, off at the target,
and as it was in between (`resolveRelaySwitch`). It is off while the thermostat
is off or the sensor reports no reading. The loop runs on every sensor reading,
thermostat write, relay report and full read. While a thermostat write waits for
its relay switch, the loop leaves the relay to that write.

The relay's echoes of the owner's own switches are recognised by their
transaction ids, all of them while several are on their way, and also when one
arrives after the write answered. A report of the state the relay already has, or
of the one the owner last switched it to, is not a switch either: many devices
report again after a command under an id of their own. Any other report of the
relay's `onoff` is a switch from elsewhere, and the thermostat turns on or off
with it, so external-off handling works as for any thermostat. A switch the live
feed missed shows on the next full read, which the owner follows the same way,
except within two minutes of its own switch, when the read may predate it.

A failed switch of the loop's own, made because the room crossed the band, is
tried again on the next event, or after a minute if none comes. A device whose on/off goes through another switch it chose
(`device_binary_switches`) is not offered a sensor, because the loop switches
`onoff`. Removing a device's sensor deletes its held state; the relay stays as
it was and the device is read as Homey lists it again.

Owner rulings (2026-11-29): an unavailable sensor turns the relay off; a relay
switched elsewhere turns the thermostat on or off; the band is fixed at 0.5 °C.

While PELS is not running, nothing switches the relay. On start, the first full
read evaluates every thermostat again.
