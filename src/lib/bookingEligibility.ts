// Can this visitor book right now? Decided when the booking widget opens, so
// nobody picks dates and passes a captcha only to be refused at the last step.
//
// The rule mirrors the server's, which is the one that counts: bog-payment
// refuses a booking unless the signed-in customer's profiles.phone_verified is
// true (PHONE_NOT_VERIFIED, 403). Since 2026-12-03 that flag is written only by
// the phone-otp function after a correct SMS code (docs/STATE.md §1g).
//
// Pure — no Supabase, no React — so tests/frontend can import it.

export type BookingEligibility =
  /** Not known yet (session / profile still loading). */
  | { status: 'checking' }
  | { status: 'signed_out' }
  | { status: 'eligible' }
  /** Signed in, no number on the profile. */
  | { status: 'phone_missing' }
  /**
   * Signed in with a number that was never SMS-verified. `georgian` is false
   * for a number the SMS gateway cannot reach (only +995 today) — those
   * guests cannot fix it themselves until international numbers are
   * supported.
   */
  | { status: 'phone_unverified'; phone: string; georgian: boolean };

export interface EligibilityProfile {
  phone?: string | null;
  phone_verified?: boolean | null;
}

/**
 * `normalizeGeoPhone` is passed in (from src/lib/otp.ts) rather than imported,
 * to keep this module free of the Supabase client.
 */
export function eligibilityFor(
  signedIn: boolean,
  profile: EligibilityProfile | null,
  normalizeGeoPhone: (input: string) => string | null,
): BookingEligibility {
  if (!signedIn) return { status: 'signed_out' };
  if (profile?.phone_verified === true) return { status: 'eligible' };
  const phone = (profile?.phone ?? '').trim();
  if (!phone) return { status: 'phone_missing' };
  return { status: 'phone_unverified', phone, georgian: normalizeGeoPhone(phone) !== null };
}

/** The states in which the widget shows the fix-it notice instead of the captcha. */
export function needsAction(e: BookingEligibility): e is Exclude<BookingEligibility, { status: 'checking' } | { status: 'eligible' }> {
  return e.status === 'signed_out' || e.status === 'phone_missing' || e.status === 'phone_unverified';
}
