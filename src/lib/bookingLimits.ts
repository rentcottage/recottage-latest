// Messages for the booking abuse limits that bog-payment's create-order can
// return (migration supabase/migrations/*_booking_abuse_limits.sql):
//
//   403 ACCOUNT_BLOCKED                     the account's email is blocklisted
//   429 BOOKING_RATE_LIMITED  {retry_at}    too many bookings this hour (account or IP)
//   429 BOOKING_PAUSED        {retry_at}    3 card payments abandoned within 24 h
//   409 UNPAID_LIMIT          {limit}       already holding the max unpaid bookings (3 SMS / 1 email)
//
// Every message says what happened, that nothing was charged, and what the
// guest can do next — a guest must never see the bare code.
//
// Pure — no React, no Supabase — so tests/frontend can import it.

import type { Lang } from '../i18n/config';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const LOCALES: Record<string, string> = { en: 'en-GB', ka: 'ka-GE', ru: 'ru-RU' };

/** The guest's own local date and time, e.g. "4 Dec 2026, 15:30". */
export function formatRetryTime(iso: string, lang: Lang | string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  try {
    return new Intl.DateTimeFormat(LOCALES[lang] ?? 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** The translated message for a limit refusal, or null if `code` is not one. */
export function bookingLimitMessage(
  code: string,
  data: { retry_at?: string; limit?: number },
  t: Translate,
  lang: Lang | string,
): string | null {
  const base = 'property.detail.';
  // Without a usable time the message still has to make sense: "in an hour"
  // is the honest upper bound for the rate limit; a day for the pause.
  const time = (fallbackHours: number) =>
    formatRetryTime(data.retry_at ?? '', lang) ?? formatRetryTime(new Date(Date.now() + fallbackHours * 3_600_000).toISOString(), lang) ?? '';
  switch (code) {
    case 'ACCOUNT_BLOCKED':
      return t(base + 'accountBlocked');
    case 'BOOKING_RATE_LIMITED':
      return t(base + 'bookingRateLimited', { time: time(1) });
    case 'BOOKING_PAUSED':
      return t(base + 'bookingPaused', { time: time(24) });
    case 'UNPAID_LIMIT':
      // 1 = email-method account (card holds count, so card is no way out);
      // more = SMS account (card payment is never blocked by this limit).
      return data.limit === 1
        ? t(base + 'unpaidLimitOne')
        : t(base + 'unpaidLimitMany', { limit: typeof data.limit === 'number' ? data.limit : 3 });
    default:
      return null;
  }
}
