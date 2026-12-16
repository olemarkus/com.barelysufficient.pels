/** A start PELS sent that the car has not answered, on a car PELS can wake. */
export type UnansweredCarStart = {
  chargerId: string;
  carId: string;
  /**
   * When the car last drew power in this connection, or was plugged in if it
   * never did. Moves only once the car charges or is unplugged, so it names the
   * stretch one wake budget covers.
   */
  idleSinceMs: number;
};

export type CarWakeSource = { unansweredStarts(): readonly UnansweredCarStart[] };

/** Ask a car to wake through its own app. It changes none of the car's settings. */
export type CarWakeCommand = { kind: 'car_wake'; deviceId: string };
