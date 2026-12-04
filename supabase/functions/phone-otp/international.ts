// The email path (phase 3): a guest with a NON-Georgian number books with
// their confirmed account email plus a full international number, stored
// unverified, verification_method = 'email'. Georgian (+995) numbers always
// go through SMS — this module refuses them, and so does the database
// (constraint profiles_email_method_not_georgian, migration 20261204150000).
//
// Rules for the number:
//   · written in full international form: '+' (or '00') and the country code.
//     Nothing without it is guessed — a foreign 5xx… typed bare must never
//     become a Georgian number, nor the other way round;
//   · valid for its country by libphonenumber (format/length, not ownership);
//   · not Georgian: any +995…, valid or not, is refused here.
// The result is E.164 ('+' and digits), which is exactly what the database's
// phone_key() makes of it (its '+' branch: '+' || digits) — so the uniqueness
// check sees the same key the server validated.
//
// Pure — the libphonenumber parser is passed in (npm: specifier under Deno,
// node_modules under `node --test`).

export interface ParsedPhone {
  isValid(): boolean;
  countryCallingCode: string;
  country?: string;
  number: string;
}
export type ParsePhone = (text: string) => ParsedPhone | undefined;

export type InternationalError = 'NOT_INTERNATIONAL' | 'INVALID_NUMBER' | 'GEORGIAN_NUMBER';

export type InternationalResult =
  | { ok: true; e164: string; country: string | null }
  | { ok: false; code: InternationalError; error: string };

export const INTERNATIONAL_ERRORS: Record<InternationalError, string> = {
  NOT_INTERNATIONAL: 'Enter the full international number, starting with + and the country code.',
  INVALID_NUMBER: 'This does not look like a valid phone number for that country.',
  GEORGIAN_NUMBER: 'Georgian (+995) numbers are verified by SMS.',
};

function fail(code: InternationalError): InternationalResult {
  return { ok: false, code, error: INTERNATIONAL_ERRORS[code] };
}

export function classifyInternational(input: unknown, parse: ParsePhone): InternationalResult {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw || raw.length > 40) return fail(raw ? 'INVALID_NUMBER' : 'NOT_INTERNATIONAL');

  // '00' is the international prefix: 0044… = +44…
  const compact = raw.replace(/[\s().\-]/g, '');
  const text = compact.startsWith('00') ? '+' + compact.slice(2) : compact;
  if (!text.startsWith('+')) return fail('NOT_INTERNATIONAL');
  if (!/^\+\d+$/.test(text)) return fail('INVALID_NUMBER');

  // Georgian first, valid or not: +995 never takes this path.
  if (text.startsWith('+995')) return fail('GEORGIAN_NUMBER');

  const n = parse(text);
  if (!n || !n.isValid()) return fail('INVALID_NUMBER');
  if (n.countryCallingCode === '995' || n.country === 'GE') return fail('GEORGIAN_NUMBER');
  if (!/^\+[1-9]\d{6,14}$/.test(n.number)) return fail('INVALID_NUMBER');

  return { ok: true, e164: n.number, country: n.country ?? null };
}

export type EmailPathRefusal =
  | 'NOT_SIGNED_IN'
  | 'EMAIL_NOT_CONFIRMED'
  | 'NO_PROFILE'
  | 'SMS_VERIFIED_ACCOUNT';

/**
 * Who may take the email path. The account must be signed in with a
 * CONFIRMED email (from auth.users — profiles.email is user-writable), and
 * must not currently hold an SMS-verified number: an SMS-verified account is
 * never switched to the email method by this action.
 */
export function emailPathRefusal(
  user: { id?: string | null; email?: string | null; email_confirmed_at?: string | null } | null,
  profile: { phone_verified?: boolean | null } | null,
): EmailPathRefusal | null {
  if (!user?.id) return 'NOT_SIGNED_IN';
  if (!user.email || !user.email_confirmed_at) return 'EMAIL_NOT_CONFIRMED';
  if (!profile) return 'NO_PROFILE';
  if (profile.phone_verified) return 'SMS_VERIFIED_ACCOUNT';
  return null;
}

export const EMAIL_PATH_REFUSALS: Record<EmailPathRefusal, { status: number; error: string }> = {
  NOT_SIGNED_IN: { status: 401, error: 'Not signed in.' },
  EMAIL_NOT_CONFIRMED: { status: 403, error: 'Confirm your email address first, then add your phone number.' },
  NO_PROFILE: { status: 404, error: 'Finish creating your profile first.' },
  SMS_VERIFIED_ACCOUNT: { status: 409, error: 'This account already has a Georgian number verified by SMS.' },
};
