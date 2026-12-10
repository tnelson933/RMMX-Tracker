export interface RegistrationTransponderRequirement {
  requireTransponder: boolean | null | undefined;
  transponderRentalEnabled: boolean | null | undefined;
  /** The event's timing technology; missing = RM TrackR (older callers). */
  timingTechnology?: string | null;
}

/**
 * "Require transponder (or RFID tag #) for check-in" also asks riders at
 * registration, but only on an RM TrackR-only event: there a rider can enter
 * their number, rent or buy one. RFID stickers are handed out at the gate,
 * and with both technologies a sticker will do, so those events only check
 * at check-in.
 */
export function requiresTransponderAtRegistration(event: RegistrationTransponderRequirement): boolean {
  if (!event.requireTransponder) return false;
  const tech = event.timingTechnology;
  return tech == null || tech === "active_transponder" || tech === "mylaps";
}

export interface RegistrationTransponderSelection {
  transponderNumber: string | null | undefined;
  rentTransponder: boolean | null | undefined;
  /** Buying an RM TrackR the event offers (already checked against its purchase options). */
  buyTransponder?: boolean | null;
}

export function isRegistrationTransponderRequirementSatisfied(
  event: RegistrationTransponderRequirement,
  selection: RegistrationTransponderSelection,
): boolean {
  if (!requiresTransponderAtRegistration(event)) return true;

  const hasPersonalTransponder = Boolean(selection.transponderNumber?.trim());
  const hasAvailableRental = Boolean(
    selection.rentTransponder && event.transponderRentalEnabled,
  );

  // A rider renting or buying one gets it from the organizer at check-in.
  return hasPersonalTransponder || hasAvailableRental || Boolean(selection.buyTransponder);
}