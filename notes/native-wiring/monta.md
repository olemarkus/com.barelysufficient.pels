# Monta charging control

The Monta EV Charger app exposes `connected` for plug state, `charger_state`
for charge-point activity and `evcharger_charging` to start or stop charging.
PELS waits for `charger_state` to confirm activity because a switch write
does not confirm that charging started or stopped. The app supplies no
charging power or current target.

PELS may start on a connected, available charge point. It may stop a session
after it has started and observed that session. An external session remains
visible as measured background load. After PELS loses the device connection
or restarts, its previous start receipt is gone, so a charge already running
continues under Monta's control.
