// Client helpers for the phone-otp Edge Function (Citynet SMS).
// The function is public (verify_jwt = false), so we call it with a plain fetch,
// the same way checkEmailBlocked() calls admin-user-management.

import { supabase } from './supabase';
import { normalizeGeoPhone, formatGeoPhone } from './geoPhone';

export { normalizeGeoPhone, formatGeoPhone };

const OTP_FN_URL = `${import.meta.env.VITE_PUBLIC_SUPABASE_URL}/functions/v1/phone-otp`;

/**
 * Send the signed-in user's access token along. The function is public, so it
 * derives the caller's identity from this header rather than from the body —
 * anything the body says about who you are is unverifiable.
 */
async function authHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * True for the "number already belongs to another account" refusal, from the
 * phone-otp function (409) or from the signup pre-check (PHONE_TAKEN_MESSAGE in
 * useAuth). Both arrive as English text; callers show the translation
 * account.phoneVerifyModal.phoneTakenError instead.
 */
export function isPhoneTakenError(message: string | null | undefined): boolean {
  return !!message && /already registered to another account/i.test(message);
}

interface SendResult { ok: boolean; error?: string; cooldownSec?: number; expiresInSec?: number }
interface VerifyResult {
  ok: boolean;
  error?: string;
  remaining?: number;
  /**
   * Returned only when nobody is signed in (the signup flow). Proves this
   * visitor passed the SMS check, so the account created next can bind the
   * verification to itself via attachPhoneVerification().
   */
  claimToken?: string;
}

export async function sendPhoneOtp(phone: string): Promise<SendResult> {
  try {
    const res = await fetch(OTP_FN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', phone }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? 'Could not send the code. Please try again.', cooldownSec: data.cooldownSec };
    }
    return { ok: true, expiresInSec: data.expiresInSec };
  } catch {
    return { ok: false, error: 'Network error. Please check your connection and try again.' };
  }
}

export async function verifyPhoneOtp(phone: string, code: string, userId?: string): Promise<VerifyResult> {
  try {
    const res = await fetch(OTP_FN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(userId ? await authHeaders() : {}) },
      body: JSON.stringify({ action: 'verify', phone, code, userId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? 'Invalid code.', remaining: data.remaining };
    }
    return { ok: true, claimToken: data.claimToken };
  } catch {
    return { ok: false, error: 'Network error. Please try again.' };
  }
}

/**
 * Bind a just-passed SMS verification to the account that was just created.
 * Runs while the account still has no session (email confirmation pending),
 * which is why it presents the claim token instead of an access token.
 * Best-effort: failing here only means the user may be asked to verify again.
 */
export async function attachPhoneVerification(
  phone: string,
  claimToken: string,
  userId: string,
): Promise<boolean> {
  try {
    const res = await fetch(OTP_FN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'attach', phone, claimToken, userId }),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && data.ok === true;
  } catch {
    return false;
  }
}

/**
 * Redeem a verification made before this account had a session — the case where
 * the user proved their number at signup, then confirmed the email on another
 * device or simply logged in. The server knows which number this account bound
 * at signup, so no phone is passed. Returns the number that was confirmed, or
 * null when there is nothing to claim (the normal case).
 */
export async function claimPhoneVerification(): Promise<string | null> {
  try {
    const headers = await authHeaders();
    if (!('Authorization' in headers)) return null;
    const res = await fetch(OTP_FN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ action: 'claim' }),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && data.ok ? (data.phone as string) : null;
  } catch {
    return null;
  }
}

export type InternationalPhoneResult =
  | { ok: true; phone: string; country: string | null }
  | { ok: false; code: string; error: string };

/**
 * Phase 3 email path: save a non-Georgian number on the signed-in account,
 * confirmed by the account's (confirmed) email instead of an SMS. phone-otp
 * checks it with the same classifyInternational() the picker used, stores it
 * as E.164 and sets verification_method 'email'. Such a guest may book, card
 * payment only. Codes: NOT_SIGNED_IN, EMAIL_NOT_CONFIRMED, NO_PROFILE,
 * SMS_VERIFIED_ACCOUNT, NOT_INTERNATIONAL, INVALID_NUMBER, GEORGIAN_NUMBER,
 * PHONE_IN_USE, NETWORK.
 */
export async function setInternationalPhone(phone: string): Promise<InternationalPhoneResult> {
  try {
    const headers = await authHeaders();
    if (!('Authorization' in headers)) return { ok: false, code: 'NOT_SIGNED_IN', error: 'Not signed in.' };
    const res = await fetch(OTP_FN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ action: 'set-international', phone }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return { ok: true, phone: String(data.phone), country: data.country ?? null };
    return { ok: false, code: String(data.code ?? 'ERROR'), error: String(data.error ?? 'Could not save the phone number.') };
  } catch {
    return { ok: false, code: 'NETWORK', error: 'Network error. Please try again.' };
  }
}
