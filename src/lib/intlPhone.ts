// Phone numbers from anywhere (phase 3). Georgian numbers are verified by SMS,
// as before; any other country's number is checked for form only and confirmed
// through the account's email (phone-otp `set-international`).
//
// The decision "is this number acceptable for the email path" is NOT made
// here: classifyInternational() is the very function the phone-otp Edge
// Function runs (supabase/functions/phone-otp/international.ts, imported, not
// copied), with the same pinned libphonenumber-js (1.13.18, /max metadata).
// The library is loaded only when a non-Georgian number is checked, so pages
// that never see one never download it.
//
// Pure apart from that dynamic import — tests/frontend/intlPhone.test.ts.

import { PHONE_COUNTRIES, MAIN_COUNTRY_FOR_CODE } from './phoneCountries.ts';
import { normalizeGeoPhone, formatGeoPhone } from './geoPhone.ts';
import {
  classifyInternational,
  type InternationalError,
  type ParsedPhone,
} from '../../supabase/functions/phone-otp/international.ts';

export const DEFAULT_COUNTRY = 'GE';

/** What a phone field holds: the picked country and what was typed after it. */
export interface PhoneEntry {
  country: string;
  national: string;
}

export type PhoneParse = (text: string, defaultCountry?: string) => ParsedPhone | undefined;

export type ResolvedPhone =
  /** Georgian: '995' + 9 digits, the SMS gateway format (normalizeGeoPhone). */
  | { ok: true; kind: 'georgian'; value: string }
  /** Anything else: E.164 ('+' and digits), exactly what set-international stores. */
  | { ok: true; kind: 'international'; value: string; country: string | null }
  | { ok: false; code: 'EMPTY' | 'INVALID_GEORGIAN' | InternationalError };

const CALLING_CODE = new Map(PHONE_COUNTRIES.map(([iso, code]) => [iso, code]));
const CODES = new Set(PHONE_COUNTRIES.map(([, code]) => code));

export function callingCodeOf(iso: string): string {
  return CALLING_CODE.get(iso) ?? '995';
}

export function isKnownCountry(iso: string): boolean {
  return CALLING_CODE.has(iso);
}

/**
 * The number on file, split back into the picker's two parts. Every Georgian
 * shape → GE; '+…' / '00…' → its calling code's country (the main one for a
 * shared code: +1 → US); anything else stays as typed under Georgia, as before.
 */
export function entryFromStored(stored: string | null | undefined): PhoneEntry {
  const raw = (stored ?? '').trim();
  if (!raw) return { country: DEFAULT_COUNTRY, national: '' };
  const geo = normalizeGeoPhone(raw);
  if (geo && (!/^(\+|00)/.test(raw) || /^(\+|00)\s*\(?995/.test(raw))) {
    return { country: 'GE', national: formatGeoPhone(geo).replace(/^\+995 /, '') };
  }
  if (/^(\+|00)/.test(raw)) {
    const digits = raw.replace(/\D/g, '').replace(/^00/, '');
    for (const len of [3, 2, 1]) {
      const code = digits.slice(0, len);
      if (CODES.has(code)) {
        const country = MAIN_COUNTRY_FOR_CODE[code] ?? PHONE_COUNTRIES.find(([, c]) => c === code)![0];
        return { country, national: digits.slice(len) };
      }
    }
  }
  return { country: DEFAULT_COUNTRY, national: raw };
}

let parserPromise: Promise<PhoneParse> | null = null;
/** libphonenumber-js/max, the same build and version the Edge Function uses. */
export function loadPhoneParser(): Promise<PhoneParse> {
  parserPromise ??= import('libphonenumber-js/max').then((m) => m.parsePhoneNumberFromString as unknown as PhoneParse);
  return parserPromise;
}

let examplesPromise: Promise<(iso: string) => string> | null = null;
/**
 * A sample mobile number of `iso`, written the way that country writes it
 * nationally ('07400 123456' for GB) — the placeholder once a country is
 * picked. Loaded with the parser, so only when a non-Georgian country is chosen.
 */
export function loadExampleNumber(): Promise<(iso: string) => string> {
  examplesPromise ??= Promise.all([import('libphonenumber-js/max'), import('libphonenumber-js/mobile/examples')])
    .then(([lib, ex]) => (iso: string) => {
      try {
        return lib.getExampleNumber(iso as never, ex.default)?.formatNational() ?? '';
      } catch {
        return '';
      }
    });
  return examplesPromise;
}

/**
 * Check a phone entry. Georgian → SMS path (gateway format). Any other number
 * → the email path's rules, decided by the server's own classifyInternational().
 * A +995 number typed under another country is still Georgian.
 */
export async function resolvePhone(entry: PhoneEntry, loadParser: () => Promise<PhoneParse> = loadPhoneParser): Promise<ResolvedPhone> {
  const typed = (entry.national ?? '').trim();
  if (!typed) return { ok: false, code: 'EMPTY' };
  const explicit = /^(\+|00)/.test(typed);
  const looksGeorgian = entry.country === 'GE' || /^(\+|00)\s*\(?995/.test(typed);
  if (looksGeorgian && (entry.country === 'GE' || explicit)) {
    const g = normalizeGeoPhone(typed);
    if (g) return { ok: true, kind: 'georgian', value: g };
    if (entry.country === 'GE' && !explicit) return { ok: false, code: 'INVALID_GEORGIAN' };
  }
  const parse = await loadParser();
  // Typed without a country code: read it as a number of the picked country,
  // so a trunk prefix (UK 07911…) is handled the way that country writes it.
  let text = typed;
  if (!explicit) {
    const n = parse(typed, entry.country);
    text = n?.number ?? `+${callingCodeOf(entry.country)}${typed.replace(/\D/g, '')}`;
  }
  const r = classifyInternational(text, (t) => parse(t));
  if (!r.ok) return { ok: false, code: r.code };
  return { ok: true, kind: 'international', value: r.e164, country: r.country };
}

/**
 * The booking identity rule, written exactly as bog-payment's bookingIdentity()
 * (tests/frontend/intlPhone.test.ts runs both over the same cases): 'sms' if the
 * number was verified by SMS; 'email' for an email-method account holding a
 * full non-Georgian international number; otherwise none.
 */
export function bookingIdentity(profile: {
  phone_verified?: boolean | null;
  verification_method?: string | null;
  phone?: string | null;
} | null | undefined): 'sms' | 'email' | null {
  if (!profile) return null;
  if (profile.phone_verified === true) return 'sms';
  if (profile.verification_method === 'email') {
    const p = String(profile.phone ?? '').replace(/[\s().\-]/g, '');
    if (/^\+\d{7,15}$/.test(p) && !p.startsWith('+995')) return 'email';
  }
  return null;
}

/** A full international number that may take the email path (form only; the server decides). */
export function isInternationalStored(phone: string | null | undefined): boolean {
  const p = String(phone ?? '').replace(/[\s().\-]/g, '');
  return /^\+\d{7,15}$/.test(p) && !p.startsWith('+995');
}

/** How a stored number is shown: Georgian grouped as before, others '+<code> <rest>'. */
export function displayPhone(stored: string | null | undefined): string {
  const raw = (stored ?? '').trim();
  if (!raw) return '';
  if (/^\+\d+$/.test(raw) && !raw.startsWith('+995')) {
    const e = entryFromStored(raw);
    return `+${callingCodeOf(e.country)} ${e.national}`;
  }
  const g = normalizeGeoPhone(raw);
  return g ? formatGeoPhone(g) : raw;
}

/** 🇬🇪 from 'GE'. */
export function flagOf(iso: string): string {
  return /^[A-Z]{2}$/.test(iso) ? String.fromCodePoint(...[...iso].map((c) => 0x1f1a5 + c.charCodeAt(0))) : '';
}

const nameCache = new Map<string, Intl.DisplayNames | null>();
/** The country's name in the page language (Intl), or its code if the browser cannot say. */
export function countryName(iso: string, lang: string): string {
  if (!nameCache.has(lang)) {
    try { nameCache.set(lang, new Intl.DisplayNames([lang], { type: 'region' })); } catch { nameCache.set(lang, null); }
  }
  try { return nameCache.get(lang)?.of(iso) ?? iso; } catch { return iso; }
}

/** Picker options: Georgia first, then every other country by its name in `lang`. */
export function countryOptions(lang: string): Array<{ iso: string; code: string; label: string }> {
  const all = PHONE_COUNTRIES.map(([iso, code]) => ({ iso, code, name: countryName(iso, lang) }));
  const ge = all.find((o) => o.iso === 'GE')!;
  const rest = all.filter((o) => o.iso !== 'GE').sort((a, b) => a.name.localeCompare(b.name, lang));
  return [ge, ...rest].map(({ iso, code, name }) => ({ iso, code, label: `${flagOf(iso)} ${name} (+${code})` }));
}
