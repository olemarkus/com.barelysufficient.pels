/** Economic delivery over original booking coverage, independent of its physical draw window. */
export type TaskEnergyReservation = { deviceId: string; startMs: number; endMs: number; plannedKWh: number };

/** Nameplate room held for projected drawing, not an economic energy forecast. */
export type TaskAdmissionReservation = { startMs: number; endMs: number; admissionPowerKw: number };

export type TaskReservationsRead =
  | { kind: 'waiting' }
  | {
    kind: 'ready';
    /**
     * The deadline, in ms, of every task that governs its device's draw now: each
     * active task, also one with no bookings and one already satisfied (it holds
     * its device in the hours it did not book). Before that instant the device's
     * draw is its bookings and nothing else. A task that hands its device back to
     * normal running, such as a charger with no creditable session, is absent.
     * A device holds at most one task.
     */
    taskDeadlineMsByDeviceId: ReadonlyMap<string, number>;
    energy: readonly TaskEnergyReservation[];
    admission: readonly TaskAdmissionReservation[];
  };

export type TaskReservationSource = {
  /**
   * Managed Main-home membership is resolved by the caller. A started booking's
   * admission window moves forward from now while it remains unsatisfied;
   * economic energy retains its original coverage and is integrated by overlap.
   */
  read(nowMs: number, managedMainDeviceIds: ReadonlySet<string>): TaskReservationsRead;
};
