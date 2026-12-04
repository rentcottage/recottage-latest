// Can this visitor book right now? Decided when the booking widget opens, so
// nobody picks dates and passes a captcha only to be refused at the last step.
//
// The rule mirrors the server's, which is the one that counts: bog-payment
// books only a customer with a booking identity (bookingIdentity, shared with
// the server rule case for case): 'sms' — profiles.phone_verified, written only
// by phone-otp after a correct SMS code — or, since phase 3, 'email' — an
// email-method account with a full non-Georgian number, which may pay by card
// only (EMAIL_METHOD_CARD_ONLY). Otherwise PHONE_NOT_VERIFIED, 403.
//
// Pure — no Supabase, no React — so tests/frontend can import it.

import { bookingIdentity } from './intlPhone.ts';

export type BookingEligibility =
  /** Not known yet (session / profile still loading). */
  | { status: 'checking' }
  | { status: 'signed_out' }
  /** `identity` 'email' = card payment only. */
  | { status: 'eligible'; identity?: 'sms' | 'email' }
  /** Signed in, no number on the profile. */
  | { status: 'phone_missing' }
  /**
   * Signed in with a number that is not yet a booking identity. `georgian`:
   * true → verify it by SMS; false → an international number, confirmed
   * through the account's email (phone-otp set-international).
   */
  | { status: 'phone_unverified'; phone: string; georgian: boolean };

export interface EligibilityProfile {
  phone?: string | null;
  phone_verified?: boolean | null;
  verification_method?: string | null;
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
  const identity = bookingIdentity(profile);
  if (identity) return { status: 'eligible', identity };
  const phone = (profile?.phone ?? '').trim();
  if (!phone) return { status: 'phone_missing' };
  return { status: 'phone_unverified', phone, georgian: normalizeGeoPhone(phone) !== null };
}

/** The states in which the widget shows the fix-it notice instead of the captcha. */
export function needsAction(e: BookingEligibility): e is Exclude<BookingEligibility, { status: 'checking' } | { status: 'eligible' }> {
  return e.status === 'signed_out' || e.status === 'phone_missing' || e.status === 'phone_unverified';
}
