// bog-payment — Bank of Georgia checkout, callback and payment-status sync.
// Free of Deno globals and network imports so it can be unit-tested
// (handler.test.ts); index.ts wires in the Supabase client, fetch, env and clock.
//
// Inside createHandler(), `Deno.env`, `fetch`, `createClient` and the clock are
// local bindings backed by the injected dependencies.
//
// SECURITY MODEL
//   create-order  identity comes ONLY from the verified session (auth.getUser,
//                 confirmed email); body customer_id / user_email are ignored.
//                 The booker must be SMS-verified (phone_verified) or
//                 email-method (verification_method = 'email', non-Georgian
//                 number) — bookingIdentity(). Email-method guests pay by
//                 card only: anything else → 403 EMAIL_METHOD_CARD_ONLY.
//   callback      body is never trusted: the BOG receipt is re-fetched and must
//                 belong to this booking (stored order id / external_order_id)
//                 and match its amount and currency before any state change.
//   verify        same receipt consistency check before a paid sync.
//   mark-failed   only mirrors a TERMINAL BOG failure; in-progress, unknown or
//                 unreachable leave the booking untouched.
//   internal-*    x-internal-key compared in constant time; idempotent.
//
// DOUBLE-BOOKING PREVENTION (migration *_booking_no_overlap.sql)
//   create-order  inserts through create_booking_checked() (per-property lock,
//                 blocks + overlapping bookings checked, expired 20-minute
//                 payment holds released) BEFORE any BOG order exists;
//                 a conflict → 409 {"error":"DATES_UNAVAILABLE"}.
//   callback /    a verified payment is applied through apply_paid_status();
//   verify        if the dates were taken meanwhile the booking is rejected
//                 (canceled_by = system), refunded once through the same
//                 idempotent refund path as internal-refund, and the guest and
//                 admin are emailed.
//   Errors returned to clients are generic; logs carry no keys, raw provider
//   responses or personal data.
import { findActivePromoForLocation, applyPromoDiscount } from '../_shared/promos.ts';
import { findActiveOfferForStay, applyOfferToTotal, freeNightsFor } from '../_shared/hostOffers.ts';
import { loadPromoContext, promoNoticeBlock, promoRows, type PromoContext } from '../_shared/promoEmail.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export interface BogPaymentDeps {
  /** Service-role Supabase client. */
  db: Db;
  /** Network access (BOG, Resend, hCaptcha). */
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Environment/secret lookup. */
  env: (name: string) => string | undefined;
  /** Epoch milliseconds. */
  now?: () => number;
  /** Verifies a user access token (auth.getUser). null for anon/service/invalid tokens. */
  getUserFromToken: (token: string) => Promise<AuthUser | null>;
}

export interface AuthUser { id: string; email: string | null; emailConfirmed: boolean }

/** Documented BOG terminal failure (`rejected`) plus the failure keys the status mapper already handles. */
export const BOG_TERMINAL_FAILURE_STATUSES = ['rejected', 'failed', 'error', 'cancelled', 'canceled', 'abandoned', 'expired'];

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** Constant-time comparison of two secrets (hashed first, so length is not leaked). */
export async function secretsEqual(provided: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256(provided), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * A BOG receipt may only change a booking if it is that booking's order:
 * the order id matches the one stored at create-order (or, if none was stored,
 * BOG's external_order_id is this booking), and a completed payment is for the
 * booking's amount in GEL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
/**
 * How the booker proved who they are, from their own profile row (read with
 * the service role; users cannot write either column — migrations
 * 20261203160000 and 20261204150000):
 *   'sms'    phone_verified — a Georgian number that passed SMS. Every
 *            payment method, as before.
 *   'email'  verification_method = 'email': confirmed account email (checked
 *            on the session for every booking) + a full non-Georgian number.
 *            CARD ONLY (control 1).
 *   null     neither → PHONE_NOT_VERIFIED, as before.
 * 'sms' wins whenever the flag is set, so an SMS-verified account is never
 * treated as email, and 'email' is only honoured on a stored '+' number that
 * is not +995 (the database refuses anything else; this is the second check).
 */
export function bookingIdentity(profile: { phone_verified?: boolean | null; verification_method?: string | null; phone?: string | null } | null): 'sms' | 'email' | null {
  if (!profile) return null;
  if (profile.phone_verified === true) return 'sms';
  if (profile.verification_method === 'email') {
    const p = String(profile.phone ?? '').replace(/[\s().\-]/g, '');
    if (/^\+\d{7,15}$/.test(p) && !p.startsWith('+995')) return 'email';
  }
  return null;
}

export function receiptMatchesBooking(receipt: Record<string, any>, booking: Record<string, any>, bogOrderId: string, requirePaidAmount: boolean): boolean {
  const stored = booking.payment_transaction_id ? String(booking.payment_transaction_id) : '';
  const receiptOrderId = receipt.order_id != null ? String(receipt.order_id) : '';
  const external = receipt.external_order_id != null ? String(receipt.external_order_id) : '';
  if (!bogOrderId) return false;
  if (receiptOrderId && receiptOrderId !== bogOrderId) return false;
  if (external && external !== String(booking.id)) return false;
  if (stored) {
    if (stored !== bogOrderId) return false;
  } else if (external !== String(booking.id)) {
    return false;
  }
  if (requirePaidAmount) {
    const units = receipt.purchase_units ?? {};
    const currency = units.currency_code ?? units.currency;
    if (currency != null && String(currency).toUpperCase() !== 'GEL') return false;
    const amount = Number(units.request_amount ?? units.transfer_amount ?? units.total_amount);
    const expected = Number(booking.total_price);
    if (!isFinite(amount) || !isFinite(expected) || Math.abs(amount - expected) > 0.01) return false;
  }
  return true;
}

export function createHandler(deps: BogPaymentDeps): (req: Request) => Promise<Response> {
const fetch = deps.fetch;
const nowMs = deps.now ?? (() => Date.now());
const Deno = {
  env: {
    get: (name: string): string | undefined => deps.env(name),
  },
};
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const createClient = (_url: string, _key: string): Db => deps.db;


// ── BOG API constants ────────────────────────────────────────────────────
const BOG_AUTH_URL = 'https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token';
const BOG_ORDERS_URL = 'https://api.bog.ge/payments/v1/ecommerce/orders';
const SITE_URL = 'https://rentcottage.ge';
const COMPANY_EMAIL = 'info.rentcottage@gmail.com';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? '';
const FROM_EMAIL = 'bookings@rentcottage.ge';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// ── hCaptcha verification ────────────────────────────────────────────────────
async function verifyHCaptcha(token: string): Promise<boolean> {
  const secret = Deno.env.get('HCAPTCHA_SECRET_KEY');
  if (!secret) {
    console.error('[hCaptcha] HCAPTCHA_SECRET_KEY secret is not set');
    return false;
  }
  try {
    const body = new URLSearchParams();
    body.set('secret', secret);
    body.set('response', token);
    const res = await fetch('https://hcaptcha.com/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json() as { success: boolean };
    return data.success === true;
  } catch (e) {
    console.error('[hCaptcha] verification request failed');
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// HOST EMAIL PRIVACY POLICY — PERMANENT RULE — DO NOT MODIFY WITHOUT EXPLICIT REQUEST
//
// Hosts MUST NOT receive customer personal details in any email notification.
// All host-facing emails are in Georgian.
// Admin emails (to COMPANY_EMAIL) remain in English with full details.
// ═══════════════════════════════════════════════════════════════════════════════

function jsonOk(data: unknown) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
function jsonErr(msg: string, status = 400) {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function readBogCredentials(): { clientId: string; secretKey: string; missingVars: string[] } {
  const sanitize = (v: string) => v.replace(/[\r\n\t]/g, '').trim();
  const clientId  = sanitize(Deno.env.get('Test Public Key')  ?? '');
  const secretKey = sanitize(Deno.env.get('Test Secret Key') ?? '');
  const missingVars: string[] = [];
  if (!clientId)  missingVars.push('"Test Public Key" is missing or empty in Supabase secrets');
  if (!secretKey) missingVars.push('"Test Secret Key" is missing or empty in Supabase secrets');
  return { clientId, secretKey, missingVars };
}

async function getBogToken(): Promise<{ token: string | null; errorDetail: string }> {
  const { clientId, secretKey, missingVars } = readBogCredentials();
  if (missingVars.length > 0) {
    const msg = `BOG credentials missing: ${missingVars.join(' | ')}. Go to Supabase → Settings → Edge Functions → Secrets and save both "Test Public Key" and "Test Secret Key" with those exact names.`;
    console.error('[getBogToken] BOG credentials are not configured');
    return { token: null, errorDetail: msg };
  }
  const formBody = new URLSearchParams();
  formBody.set('grant_type', 'client_credentials');
  const basicAuth = btoa(`${clientId}:${secretKey}`);
  try {
    const res = await fetch(BOG_AUTH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${basicAuth}`,
      },
      body: formBody.toString(),
    });
    const responseText = await res.text();
    if (!res.ok) {
      const detail = `BOG auth failed HTTP ${res.status}: ${responseText} | endpoint=${BOG_AUTH_URL} | client_id_len=${clientId.length} client_secret_len=${secretKey.length}`;
      console.error(`[getBogToken] BOG auth failed: HTTP ${res.status}`);
      return { token: null, errorDetail: detail };
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(responseText);
    } catch {
      return { token: null, errorDetail: `BOG auth HTTP OK but response not valid JSON: ${responseText}` };
    }
    if (data.access_token) {
      return { token: String(data.access_token), errorDetail: '' };
    }
    return { token: null, errorDetail: `BOG auth HTTP OK but no access_token field in response: ${responseText}` };
  } catch (e) {
    return { token: null, errorDetail: `BOG auth network exception: ${String(e)}` };
  }
}

interface BogOrderResult {
  id: string;
  _links?: { redirect?: { href?: string } };
}
interface BogOrderCreateResult { order: BogOrderResult | null; errorDetail: string; }

async function createBogOrder(
  token: string,
  shopOrderId: string,
  totalAmount: number,
  callbackUrl: string,
  successUrl: string,
  failUrl: string,
  productDescription: string,
): Promise<BogOrderCreateResult> {
  const amount = Number(totalAmount.toFixed(2));
  const payload = {
    callback_url: callbackUrl,
    external_order_id: shopOrderId,
    // Minutes (BOG: 2–1440, default 15). Unpaid orders expire before our
    // 20-minute date hold is released.
    ttl: 15,
    application_type: 'web',
    redirect_urls: { success: successUrl, fail: failUrl },
    purchase_units: {
      currency: 'GEL',
      total_amount: amount,
      basket: [
        {
          product_id: shopOrderId,
          description: productDescription,
          quantity: 1,
          unit_price: amount,
        },
      ],
    },
  };
  try {
    const res = await fetch(BOG_ORDERS_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en',
      },
      body: JSON.stringify(payload),
    });
    const responseText = await res.text();
    if (!res.ok) return { order: null, errorDetail: `BOG order creation failed: HTTP ${res.status} — ${responseText} — payload sent: ${JSON.stringify(payload)}` };
    return { order: JSON.parse(responseText) as BogOrderResult, errorDetail: '' };
  } catch (e) {
    return { order: null, errorDetail: `BOG order creation exception: ${String(e)}` };
  }
}

async function bogCapturePayment(token: string, bogOrderId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.bog.ge/payments/v1/payment/authorization/approve/${bogOrderId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${text}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e) }; }
}

async function bogReleasePayment(token: string, bogOrderId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.bog.ge/payments/v1/payment/authorization/cancel/${bogOrderId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${text}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e) }; }
}

async function bogRefundPayment(token: string, bogOrderId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.bog.ge/payments/v1/payment/refund/${bogOrderId}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${text}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e) }; }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getBogOrderDetails(token: string, bogOrderId: string): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(`https://api.bog.ge/payments/v1/receipt/${bogOrderId}`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (!res.ok) {
      console.error(`[getBogOrderDetails] HTTP ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    console.error('[getBogOrderDetails] request failed');
    return null;
  }
}

async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM_EMAIL, to, subject, html }),
    });
  } catch (e) {
    console.error('[sendEmail] request failed');
  }
}

function emailWrapper(content: string) {
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:580px;margin:0 auto;color:#111"><div style="background:#e53e3e;padding:28px 36px;border-radius:12px 12px 0 0"><h1 style="color:#fff;margin:0;font-size:24px;font-weight:700;letter-spacing:-0.3px">RentCottage.Ge</h1></div><div style="background:#fff;border:1px solid #e5e7eb;border-top:none;padding:36px;border-radius:0 0 12px 12px">${content}<hr style="border:none;border-top:1px solid #e5e7eb;margin:28px 0"><p style="color:#9ca3af;font-size:12px;margin:0">© 2025 RentCottage.Ge · rentcottage.ge</p></div></div>`;
}

function bookingTable(rows: [string, string][]) {
  return `<table style="width:100%;border-collapse:collapse;margin:24px 0;font-size:14px">${rows.map(([label, value], i) => `<tr style="background:${i % 2 === 0 ? '#f9fafb' : '#fff'}"><td style="padding:12px 16px;font-weight:600;border:1px solid #e5e7eb;color:#374151;width:38%">${label}</td><td style="padding:12px 16px;border:1px solid #e5e7eb;color:#111">${value}</td></tr>`).join('')}</table>`;
}

function mapBogPaymentStatus(bogStatus: string): { paymentStatus: string; defaultBookingStatus: string } {
  switch (bogStatus?.toLowerCase()) {
    case 'completed':
      return { paymentStatus: 'paid', defaultBookingStatus: 'pending_host_approval' };
    case 'rejected':
    case 'failed':
    case 'error':
      return { paymentStatus: 'payment_failed', defaultBookingStatus: 'payment_failed' };
    case 'cancelled':
    case 'canceled':
    case 'abandoned':
    case 'expired':
      return { paymentStatus: 'canceled', defaultBookingStatus: 'payment_failed' };
    case 'refunded':
      return { paymentStatus: 'refunded', defaultBookingStatus: 'cancelled' };
    default:
      return { paymentStatus: 'pending_payment', defaultBookingStatus: 'pending_payment' };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function logEvent(supabase: any, bookingId: string, eventType: string, fromStatus: string | null, toStatus: string, changedBy: string, note?: string) {
  try {
    await supabase.from('booking_status_logs').insert({
      booking_id: bookingId,
      event_type: eventType,
      from_status: fromStatus ?? null,
      to_status: toStatus,
      changed_by: changedBy,
      note: note ?? null,
    });
  } catch (_e) { /* non-fatal */ }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildAutoConfirmCustomerPayAtPropertyHtml(booking: Record<string, any>): string {
  return emailWrapper(`
    <h2 style="color:#16a34a;margin-top:0">Booking Confirmed! 🎉</h2>
    <p style="color:#374151;line-height:1.6">Hi <strong>${booking.user_name ?? 'there'}</strong>,</p>
    <p style="color:#374151;line-height:1.6">Great news — your booking for <strong>${booking.property_title}</strong> has been <strong>automatically confirmed</strong>! No further approval is needed. We look forward to your stay.</p>
    ${bookingTable([
      ['Booking ID', String(booking.id)],
      ['Cottage', String(booking.property_title)],
      ['Location', String(booking.property_location ?? '—')],
      ['Check-in', String(booking.check_in)],
      ['Check-out', String(booking.check_out)],
      ['Guests', String(booking.guests)],
      ['Total Price', '₾' + String(booking.total_price)],
      ['Payment Method', 'Pay at Property (on arrival)'],
      ['Booking Status', 'Confirmed ✅'],
    ])}
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:16px;margin:20px 0;font-size:14px;color:#166534;">
      <strong>Payment:</strong> You will pay when you arrive at the property. No upfront payment required.
    </div>
    <div style="text-align:center;margin:24px 0">
      <a href="${SITE_URL}/profile" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">View My Bookings</a>
    </div>`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildDatesUnavailableRefundHtml(booking: Record<string, any>): string {
  return emailWrapper(`
    <h2 style="color:#dc2626;margin-top:0">Your dates are no longer available</h2>
    <p style="color:#374151;line-height:1.6">Hi <strong>${booking.user_name ?? 'there'}</strong>,</p>
    <p style="color:#374151;line-height:1.6">We're sorry — while your payment was being confirmed, the dates you chose at <strong>${booking.property_title}</strong> were booked by someone else, so we could not complete your booking.</p>
    <p style="color:#374151;line-height:1.6"><strong>A full refund has been issued</strong> to your card. Banks usually show it within 5–10 business days.</p>
    ${bookingTable([
      ['Booking ID', String(booking.id)],
      ['Cottage', String(booking.property_title)],
      ['Check-in', String(booking.check_in)],
      ['Check-out', String(booking.check_out)],
      ['Refund', 'Full amount'],
    ])}
    <div style="text-align:center;margin:24px 0">
      <a href="${SITE_URL}" style="display:inline-block;background:#e53e3e;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">Find other dates</a>
    </div>`);
}

// ─── Agency booking notice (host-facing) ─────────────────────────────────────
// Bookings placed by an approved travel agency on behalf of their client. The
// host is told which agency it came from so they know who they are dealing with.
// Business name only — no agency staff or customer personal details.
function agencyNoticeBlock(agencyName: string | null): string {
  if (!agencyName) return '';
  return `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:14px;margin:20px 0;font-size:14px;color:#1e40af;">
      <strong>🏢 ჯავშანი ტურისტული სააგენტოსგან</strong><br>
      ეს ჯავშანი განათავსა ტურისტულმა სააგენტომ <strong>${agencyName}</strong> თავისი კლიენტის სახელით.
    </div>`;
}

/** Table row naming the agency, appended to the booking details. */
function agencyRows(agencyName: string | null): [string, string][] {
  return agencyName ? [['ჯავშნის წყარო', `ტურისტული სააგენტო — ${agencyName}`]] : [];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildAutoConfirmHostPayAtPropertyHtml(booking: Record<string, any>, hostFirstName: string, agencyName: string | null = null, promo: PromoContext | null = null): string {
  return emailWrapper(`
    <h2 style="color:#16a34a;margin-top:0">ახალი ჯავშანი ავტომატურად დადასტურდა ✅</h2>
    <p style="color:#374151;line-height:1.6">გამარჯობა <strong>${hostFirstName}</strong>,</p>
    <p style="color:#374151;line-height:1.6">თქვენი ობიექტის <strong>${booking.property_title}</strong> ახალი ჯავშანი <strong>ავტომატურად დადასტურდა</strong>.</p>
    ${agencyNoticeBlock(agencyName)}
    ${promoNoticeBlock(promo)}
    ${bookingTable([
      ['ჯავშნის ID', String(booking.id)],
      ['კოტეჯი', String(booking.property_title)],
      ['ჩასვლის თარიღი', String(booking.check_in)],
      ['გასვლის თარიღი', String(booking.check_out)],
      ['სტუმრების რაოდენობა', String(booking.guests)],
      ...promoRows(promo),
      [promo ? 'ჯამური ფასი (ფასდაკლებით)' : 'ჯამური ფასი', '₾' + String(booking.total_price)],
      ['გადახდის მეთოდი', 'ადგილზე გადახდა (ჩასვლისას)'],
      ['ჯავშნის სტატუსი', 'დადასტურებულია ✅'],
      ...agencyRows(agencyName),
    ])}
    <div style="text-align:center;margin:24px 0">
      <a href="${SITE_URL}/host-dashboard" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">ჰოსტის პანელში ნახვა</a>
    </div>`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildAutoConfirmCustomerBogHtml(booking: Record<string, any>): string {
  return emailWrapper(`
    <h2 style="color:#16a34a;margin-top:0">Payment Successful — Booking Confirmed! 🎉</h2>
    <p style="color:#374151;line-height:1.6">Hi <strong>${booking.user_name ?? 'there'}</strong>,</p>
    <p style="color:#374151;line-height:1.6">Your payment was <strong>successful</strong> and your booking has been <strong>automatically confirmed</strong>!</p>
    ${bookingTable([
      ['Booking ID', String(booking.id)],
      ['Cottage', String(booking.property_title)],
      ['Location', String(booking.property_location ?? '—')],
      ['Check-in', String(booking.check_in)],
      ['Check-out', String(booking.check_out)],
      ['Guests', String(booking.guests)],
      ['Total Price', '₾' + String(booking.total_price)],
      ['Payment Method', 'Pay Now (Bank of Georgia)'],
      ['Payment Status', 'Paid ✅'],
      ['Booking Status', 'Confirmed ✅'],
    ])}
    <div style="text-align:center;margin:24px 0">
      <a href="${SITE_URL}/profile" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">View My Bookings</a>
    </div>`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildAutoConfirmHostBogHtml(booking: Record<string, any>, hostFirstName: string, agencyName: string | null = null, promo: PromoContext | null = null): string {
  return emailWrapper(`
    <h2 style="color:#16a34a;margin-top:0">ახალი გადახდილი ჯავშანი ავტომატურად დადასტურდა ✅</h2>
    <p style="color:#374151;line-height:1.6">გამარჯობა <strong>${hostFirstName}</strong>,</p>
    <p style="color:#374151;line-height:1.6">თქვენი ობიექტის <strong>${booking.property_title}</strong> ახალი <strong>გადახდილი ჯავშანი</strong> <strong>ავტომატურად დადასტურდა</strong>.</p>
    ${agencyNoticeBlock(agencyName)}
    ${promoNoticeBlock(promo)}
    ${bookingTable([
      ['ჯავშნის ID', String(booking.id)],
      ['კოტეჯი', String(booking.property_title)],
      ['ჩასვლის თარიღი', String(booking.check_in)],
      ['გასვლის თარიღი', String(booking.check_out)],
      ['სტუმრების რაოდენობა', String(booking.guests)],
      ...promoRows(promo),
      [promo ? 'ჯამური ფასი (ფასდაკლებით)' : 'ჯამური ფასი', '₾' + String(booking.total_price)],
      ['გადახდის მეთოდი', 'ონლაინ გადახდა (საქართველოს ბანკი)'],
      ['გადახდის სტატუსი', 'გადახდილია ✅'],
      ['ჯავშნის სტატუსი', 'დადასტურებულია ✅'],
      ...agencyRows(agencyName),
    ])}
    <div style="text-align:center;margin:24px 0">
      <a href="${SITE_URL}/host-dashboard" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">ჰოსტის პანელში ნახვა</a>
    </div>`);
}

// ── Main handler ─────────────────────────────────────────────────────────
// ── Double-booking helpers ─────────────────────────────────────────────────
const DATES_UNAVAILABLE_NOTE = 'DATES_UNAVAILABLE_AFTER_PAYMENT';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isDatesConflict(err: any): boolean {
  return Boolean(err) && (err.code === '23P01' || /DATES_UNAVAILABLE/.test(String(err.message ?? '')));
}

function datesUnavailable() {
  return jsonErr('DATES_UNAVAILABLE', 409);
}

// ── Booking abuse limits (migration *_booking_abuse_limits.sql) ──────────────
// create_booking_checked() refuses with one of these codes; DETAIL carries
// JSON ({"retry_at"} or {"limit"}). Each becomes its own response so the page
// can tell the guest what happened and when to try again — never a bare code.
const LIMIT_RESPONSES: Record<string, number> = {
  ACCOUNT_BLOCKED: 403,
  BOOKING_RATE_LIMITED: 429,
  BOOKING_PAUSED: 429,
  UNPAID_LIMIT: 409,
};

// Not a limit: control 1's backstop in the bookings trigger (20261204150000).
// create-order refuses first; this only maps the database's own refusal.
const CARD_ONLY_CODE = 'EMAIL_METHOD_CARD_ONLY';

function bookingLimitResponse(err: any): Response | null {
  if (!err) return null;
  if (new RegExp(`\\b${CARD_ONLY_CODE}\\b`).test(String(err.message ?? ''))) {
    return new Response(JSON.stringify({ error: CARD_ONLY_CODE }), {
      status: 403,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
  const code = Object.keys(LIMIT_RESPONSES).find((c) => new RegExp(`\\b${c}\\b`).test(String(err.message ?? '')));
  if (!code) return null;
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(String(err.details ?? '{}')); } catch { /* no detail */ }
  const body: Record<string, unknown> = { error: code };
  if (typeof detail.retry_at === 'string') body.retry_at = new Date(detail.retry_at).toISOString();
  if (typeof detail.limit === 'number') body.limit = detail.limit;
  // The scope (account vs IP) is not sent: the guest's next step is the same.
  return new Response(JSON.stringify(body), {
    status: LIMIT_RESPONSES[code],
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/**
 * HMAC-SHA256 of the client IP (first hop of x-forwarded-for, as Supabase's
 * edge saw it — the same source _shared/adminAuth.ts uses), keyed with the
 * BOOKING_IP_PEPPER secret. The raw IP is never stored or logged; without the
 * pepper the hash cannot be reversed by hashing all 2^32 IPv4 addresses.
 * Returns null when the pepper is not configured — the booking still goes
 * through, without the per-IP limit, and the gap is logged loudly.
 */
async function clientIpHash(req: Request, pepper: string | undefined): Promise<string | null> {
  if (!pepper) {
    console.error('[create-order] BOOKING_IP_PEPPER is not set: per-IP booking limit and IP record are OFF');
    return null;
  }
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'unknown';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip)));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ═══════════════════════════════════════════════════════════════════════════
// TEST HATCH — NOT A FEATURE. Lets the owner's own test accounts run real
// test bookings (BOG test cards, repeated pay-at-property requests) without
// tripping the abuse limits. Account ids come ONLY from the
// BOOKING_LIMITS_TEST_HATCH_ACCOUNTS secret (comma-separated uuids), never
// from a user-writable column such as profiles.role. Skips the rate,
// abandoned and unpaid limits — never the admin blocklist. Every use is
// logged here and recorded in public.booking_limit_test_hatch_uses.
// Empty or unset secret = hatch closed for everyone.
// ═══════════════════════════════════════════════════════════════════════════
function testHatchSkipsLimits(customerId: string, secret: string | undefined): boolean {
  if (!secret) return false;
  const ids = secret.split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x));
  const hit = ids.includes(customerId.toLowerCase());
  if (hit) console.warn(`[create-order] TEST HATCH used: abuse limits skipped for test account ${customerId}`);
  return hit;
}

/**
 * The single capture / release / refund implementation (used by internal-* and
 * by the paid-conflict path). Idempotent: an already refunded, released or
 * captured booking never reaches BOG again.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function performBogAction(supabase: any, bookingId: string, action: 'internal-capture' | 'internal-release' | 'internal-refund'): Promise<{ status: number; body: Record<string, unknown> }> {
  const { data: booking } = await supabase.from('bookings').select('id, payment_transaction_id, payment_status, payment_method').eq('id', bookingId).maybeSingle();
  if (!booking) return { status: 404, body: { error: 'Booking not found' } };
  if (booking.payment_method !== 'pay_now' || !booking.payment_transaction_id) {
    return { status: 200, body: { success: true, skipped: 'not_online_payment' } };
  }

  // Idempotent: never ask BOG to refund / release / capture twice.
  const alreadyDone: Record<string, string[]> = {
    'internal-refund': ['refund_pending', 'refunded'],
    'internal-release': ['canceled'],
    'internal-capture': ['paid'],
  };
  if (alreadyDone[action].includes(String(booking.payment_status))) {
    return { status: 200, body: { success: true, skipped: 'already_done', paymentStatus: booking.payment_status } };
  }

  const { token } = await getBogToken();
  if (!token) return { status: 500, body: { error: 'Payment provider unavailable' } };

  const orderId = String(booking.payment_transaction_id);
  let result: { ok: boolean; error?: string };
  let newPaymentStatus = booking.payment_status as string;

  if (action === 'internal-capture') {
    result = await bogCapturePayment(token, orderId);
    if (result.ok) newPaymentStatus = 'paid';
  } else if (action === 'internal-release') {
    result = await bogReleasePayment(token, orderId);
    if (result.ok) newPaymentStatus = 'canceled';
  } else {
    result = await bogRefundPayment(token, orderId);
    if (result.ok) newPaymentStatus = 'refund_pending';
  }

  if (!result.ok) {
    const httpStatus = /^HTTP (\d{3})/.exec(String(result.error ?? ''))?.[1] ?? 'network';
    console.error(`[${action}] BOG call failed (${httpStatus})`);
    await logEvent(supabase, bookingId, `bog_${action}_failed`, booking.payment_status, booking.payment_status, 'system', `BOG request failed (${httpStatus})`);
    return { status: 500, body: { error: 'Payment provider request failed' } };
  }

  await supabase.from('bookings').update({ payment_status: newPaymentStatus }).eq('id', bookingId);
  await logEvent(supabase, bookingId, `bog_${action}_ok`, booking.payment_status, newPaymentStatus, 'system');
  return { status: 200, body: { success: true, paymentStatus: newPaymentStatus } };
}

/** Applies a verified payment under the per-property lock. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function applyPaid(supabase: any, bookingId: string, updates: Record<string, unknown>): Promise<{ result: 'applied' | 'conflict' | 'noop' | 'error'; booking: Record<string, any> | null }> {
  const { data, error } = await supabase.rpc('apply_paid_status', { p_booking_id: bookingId, p_updates: updates });
  if (error || !data || typeof data.result !== 'string') {
    console.error('[apply_paid_status] failed');
    return { result: 'error', booking: null };
  }
  return { result: data.result, booking: data.booking ?? null };
}

/** Paid, but the dates were taken meanwhile: booking already rejected by apply_paid_status → refund once + emails. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handlePaidDatesConflict(supabase: any, booking: Record<string, any>, source: 'bog_callback' | 'verify'): Promise<string> {
  const bookingId = String(booking.id);
  const refund = await performBogAction(supabase, bookingId, 'internal-refund');
  const refunded = refund.status === 200;
  await logEvent(supabase, bookingId, 'paid_dates_unavailable', 'pending_payment', 'rejected', source,
    refunded ? 'Dates became unavailable before the payment was confirmed; booking rejected and full refund requested'
             : 'Dates became unavailable before the payment was confirmed; booking rejected; REFUND FAILED — manual refund required');
  await sendEmail(String(booking.user_email), `Dates no longer available — full refund issued – ${booking.property_title}`, buildDatesUnavailableRefundHtml(booking));
  await sendEmail(COMPANY_EMAIL, `ACTION CHECK: paid booking rejected — dates unavailable (${refunded ? 'refund requested' : 'REFUND FAILED'})`,
    emailWrapper(`<h2 style="color:#dc2626;margin-top:0">Paid booking rejected — dates were no longer available</h2>${bookingTable([
      ['Booking ID', bookingId],
      ['Cottage', String(booking.property_title)],
      ['Check-in', String(booking.check_in)],
      ['Check-out', String(booking.check_out)],
      ['Detected by', source],
      ['Refund', refunded ? 'Requested automatically (BOG)' : 'FAILED — refund manually in BOG'],
    ])}`));
  return String((refund.body.paymentStatus as string | undefined) ?? booking.payment_status ?? 'paid');
}

return async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
  const url    = new URL(req.url);
  const action = url.searchParams.get('action');

  // ── ACTION: mark-failed ───────────────────────────────────────────────────
  if (req.method === 'GET' && action === 'mark-failed') {
    const bookingId = url.searchParams.get('booking_id');
    if (!bookingId) return jsonErr('Missing booking_id');
    const { data: booking } = await supabase
      .from('bookings')
      .select('id, status, payment_status, payment_transaction_id, payment_method, total_price')
      .eq('id', bookingId)
      .maybeSingle();
    if (!booking) return jsonErr('Booking not found', 404);

    // pay_at_property bookings never go through BOG — skip BOG check
    if (booking.payment_method === 'pay_at_property') {
      return jsonOk({ bookingId, updated: false, paymentStatus: booking.payment_status, bookingStatus: booking.status, skipped: 'pay_at_property' });
    }

    if (booking.payment_status === 'pending_payment' && booking.status === 'pending_payment') {
      // Only BOG's own terminal answer may fail a booking. In progress, unknown,
      // unreachable or no order yet → untouched (the guest may still be paying).
      const unchanged = () => jsonOk({ bookingId, updated: false, paymentStatus: booking.payment_status, bookingStatus: booking.status });
      if (!booking.payment_transaction_id) return unchanged();
      const { token } = await getBogToken();
      if (!token) return unchanged();
      const orderDetails = await getBogOrderDetails(token, String(booking.payment_transaction_id));
      if (!orderDetails || !receiptMatchesBooking(orderDetails, booking, String(booking.payment_transaction_id), false)) return unchanged();
      const bogStatus = String(orderDetails.order_status?.key ?? orderDetails.status ?? '').toLowerCase();
      const mapped = mapBogPaymentStatus(bogStatus);
      if (mapped.paymentStatus === 'paid') {
        return jsonOk({ bookingId, updated: false, actualStatus: 'paid', message: 'Payment is actually successful — redirect to success page' });
      }
      if (!BOG_TERMINAL_FAILURE_STATUSES.includes(bogStatus)) return unchanged();
      const finalPaymentStatus = mapped.paymentStatus;
      const finalBookingStatus = mapped.defaultBookingStatus;
      await supabase.from('bookings').update({ payment_status: finalPaymentStatus, status: finalBookingStatus }).eq('id', bookingId).eq('status', 'pending_payment');
      await logEvent(supabase, bookingId, 'mark_failed_redirect', String(booking.status), finalBookingStatus, 'system', `User redirected to fail URL. payment_status set to: ${finalPaymentStatus}`);
      return jsonOk({ bookingId, updated: true, paymentStatus: finalPaymentStatus, bookingStatus: finalBookingStatus });
    }
    return jsonOk({ bookingId, updated: false, paymentStatus: booking.payment_status, bookingStatus: booking.status });
  }

  // ── ACTION: internal-capture / internal-release / internal-refund ────────
  // Called by booking-handler when host approves/rejects, or on cancel/expire.
  // Gated by INTERNAL_API_KEY header. Looks up booking's payment_transaction_id
  // and calls the matching BOG API.
  if (req.method === 'POST' && (action === 'internal-capture' || action === 'internal-release' || action === 'internal-refund')) {
    const headerKey = req.headers.get('x-internal-key') ?? '';
    const expectedKey = Deno.env.get('INTERNAL_API_KEY') ?? '';
    if (!(await secretsEqual(headerKey, expectedKey))) return jsonErr('Unauthorized', 401);

    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return jsonErr('Invalid JSON body'); }
    const bookingId = String(body.bookingId ?? '');
    if (!bookingId) return jsonErr('Missing bookingId');

    const r = await performBogAction(supabase, bookingId, action);
    return r.status === 200 ? jsonOk(r.body) : jsonErr(String(r.body.error), r.status);
  }

  // ── ACTION: create-order ──────────────────────────────────────────────────
  if (req.method === 'POST' && action === 'create-order') {
    // ── Step 0: Verified session — the ONLY source of the booker's identity ──
    const bearer = /^Bearer\s+(.+)$/i.exec((req.headers.get('authorization') ?? '').trim());
    let sessionUser: AuthUser | null = null;
    if (bearer) {
      try { sessionUser = await deps.getUserFromToken(bearer[1].trim()); } catch { sessionUser = null; }
    }
    if (!sessionUser || !sessionUser.id || !sessionUser.email || !sessionUser.emailConfirmed) {
      return jsonErr('Please sign in to book.', 401);
    }

    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return jsonErr('Invalid JSON body'); }

    // ── Step 1: Verify hCaptcha token ─────────────────────────────────────
    const captchaToken = body.captcha_token as string | undefined;
    if (!captchaToken) {
      return jsonErr('CAPTCHA token is required.', 400);
    }
    const captchaValid = await verifyHCaptcha(captchaToken);
    if (!captchaValid) {
      return jsonErr('CAPTCHA verification failed. Please refresh the page and try again.', 403);
    }
    const ipHash = await clientIpHash(req, Deno.env.get('BOOKING_IP_PEPPER'));

    const {
      user_name, property_id: rawPropertyId, property_title,
      property_location, check_in, check_out, guests, price_per_night,
      total_price, payment_method, corporate_id,
    } = body as Record<string, unknown>;
    // Identity from the verified session; body customer_id / user_email are ignored.
    const customer_id = sessionUser.id;
    const user_email = sessionUser.email;

    // Validate corporate_id (if provided) refers to an approved agency owned by this customer.
    // The agency name comes from the same trusted row (never from the request body)
    // so the host email can name who placed the booking.
    let resolvedCorporateId: string | null = null;
    let resolvedAgencyName: string | null = null;
    if (corporate_id && customer_id) {
      const { data: corp } = await supabase
        .from('corporate_applications')
        .select('id, status, agency_name')
        .eq('id', String(corporate_id))
        .eq('user_id', String(customer_id))
        .maybeSingle();
      if (corp && corp.status === 'approved') {
        resolvedCorporateId = String(corp.id);
        resolvedAgencyName = corp.agency_name ? String(corp.agency_name) : null;
      }
    }

    if (!user_email)     return jsonErr('Missing required field: user_email');
    if (!property_title) return jsonErr('Missing required field: property_title');
    if (!check_in)       return jsonErr('Missing required field: check_in');
    if (!check_out)      return jsonErr('Missing required field: check_out');
    if (!total_price)    return jsonErr('Missing required field: total_price');

    let totalAmount = Number(total_price);
    if (isNaN(totalAmount) || totalAmount <= 0) return jsonErr('Invalid total_price value');

    // ── Require a verified phone number before any cottage booking ──────────
    // profiles.phone_verified is set only by the phone-otp function after a real
    // SMS code match, so this can't be bypassed by skipping the client UI.
    if (!customer_id) {
      return jsonErr('You must be signed in with a verified phone number to book.', 403);
    }
    const testHatch = testHatchSkipsLimits(String(customer_id), Deno.env.get('BOOKING_LIMITS_TEST_HATCH_ACCOUNTS'));  // TEST HATCH
    // 'sms' or 'email' (phase 3) — see bookingIdentity(). The TEST HATCH never
    // changes this, nor the card-only rule below.
    let identity: 'sms' | 'email' | null = null;
    {
      const { data: renter } = await supabase
        .from('profiles')
        .select('phone_verified, verification_method, phone')
        .eq('id', String(customer_id))
        .maybeSingle();
      identity = bookingIdentity(renter ?? null);
      if (!identity) {
        return jsonErr('PHONE_NOT_VERIFIED', 403);
      }
    }

    const today = new Date(nowMs());
    today.setHours(0, 0, 0, 0);
    const checkInDate  = new Date(String(check_in)  + 'T00:00:00');
    const checkOutDate = new Date(String(check_out) + 'T00:00:00');
    if (checkInDate < today)          return jsonErr('Check-in date cannot be in the past. Please select today or a future date.');
    if (checkOutDate <= checkInDate)  return jsonErr('Check-out date must be after check-in date.');

    // ── Server-side price verification (SECURITY) ─────────────────────────────
    // Never trust the client's total_price — it is the amount we charge. Recompute
    // from the property's own pricing (× nights × guest tier, mirroring the booking
    // widget) and charge THAT. A mismatch beyond a 1 GEL tolerance means tampering
    // or stale pricing, so we reject rather than charge a surprise amount.
    //
    // PROMOS: if an active promo matches the property's location, the discounted
    // total is equally acceptable (and preferred). The client total is compared
    // against BOTH totals so a client that doesn't show promos (feature flag off,
    // cached bundle) still books at full price with no false PRICE_MISMATCH —
    // the guest is always charged exactly the amount they were shown.
    if (!rawPropertyId) return jsonErr('Missing required field: property_id', 400);
    // Canonical lowercase uuid text only: bookings.property_id is text and the
    // overlap lock/check/constraint compare it exactly.
    const property_id = typeof rawPropertyId === 'string' ? rawPropertyId.trim().toLowerCase() : '';
    if (!UUID_RE.test(property_id)) return jsonErr('Invalid property_id', 400);
    let appliedPromo: { id: string; discount_percent: number } | null = null;
    let appliedOffer: { id: string; free_nights: number; discount_percent: number | null } | null = null;
    let preDiscountTotal = 0;
    {
      const { data: pricing } = await supabase
        .from('property_applications')
        .select('price_per_night, pricing_type, guest_pricing_tiers, location')
        .eq('id', String(property_id))
        .maybeSingle();
      if (!pricing) return jsonErr('Property not found.', 404);

      const nights = Math.ceil(Math.abs(checkOutDate.getTime() - checkInDate.getTime()) / 86_400_000);
      const guestCount = Number(guests) || 1;
      let nightly = Number(pricing.price_per_night) || 0;
      const tiers = Array.isArray(pricing.guest_pricing_tiers)
        ? (pricing.guest_pricing_tiers as Array<{ min_guests: number; max_guests: number; price_per_night: number }>)
        : [];
      if (pricing.pricing_type === 'per_guest' && tiers.length > 0) {
        const tier = tiers.find((t) => guestCount >= t.min_guests && guestCount <= t.max_guests);
        nightly = Number((tier ?? tiers[tiers.length - 1]).price_per_night) || nightly;
      }
      const serverTotal = nightly * nights;
      if (serverTotal <= 0) return jsonErr('Could not determine the booking price.', 400);

      // Both discount lookups are fail-safe: any error inside = null = no
      // discount. The property's own DB row is authoritative, never the client's.
      const promo = await findActivePromoForLocation(supabase, String(pricing.location ?? property_location ?? ''));
      const offer = await findActiveOfferForStay(supabase, String(property_id), nights, String(check_in), String(check_out));

      // Promos and host offers DO NOT STACK — the guest gets whichever single
      // discount is worth more, never both. Candidates are checked cheapest
      // first, and the first one the client's total matches (±1 GEL) is the
      // one we charge, so the guest always pays exactly what they were shown.
      // Full price stays a valid candidate: a client that shows no discounts
      // (feature flag off, cached bundle) must still book without a false
      // PRICE_MISMATCH.
      const promoTotal = promo ? applyPromoDiscount(serverTotal, promo.discount_percent) : null;
      const offerTotal = offer ? applyOfferToTotal(offer, nightly, nights) : null;

      const candidates: Array<{ total: number; promo: typeof promo; offer: typeof offer }> = [
        ...(promoTotal !== null ? [{ total: promoTotal, promo, offer: null }] : []),
        ...(offerTotal !== null ? [{ total: offerTotal, promo: null, offer }] : []),
        { total: serverTotal, promo: null, offer: null },
      ].sort((a, b) => a.total - b.total);

      const matched = candidates.find((c) => Math.abs(c.total - totalAmount) <= 1);
      if (!matched) {
        return jsonErr('PRICE_MISMATCH: the price for these dates has changed. Please refresh and try again.', 400);
      }
      totalAmount = matched.total; // authoritative — overrides whatever the client sent
      appliedPromo = matched.promo;
      appliedOffer = matched.offer
        ? {
            id: matched.offer.id,
            free_nights: freeNightsFor(matched.offer, nights),
            discount_percent: matched.offer.offer_type === 'discount'
              ? Number(matched.offer.discount_percent)
              : null,
          }
        : null;
      preDiscountTotal = (matched.promo || matched.offer) ? serverTotal : 0;
    }

    const chosenMethod = String(payment_method ?? 'pay_now');

    // ── Control 1: email-method guests pay by card, nothing else ─────────────
    // Before the property's own rule, so a pay-at-property-only listing tells
    // an email-method guest why, instead of "only accepts pay-at-property".
    if (identity === 'email' && chosenMethod !== 'pay_now') {
      return jsonErr('EMAIL_METHOD_CARD_ONLY', 403);
    }

    // Reject if the property doesn't accept the chosen payment method.
    if (property_id) {
      const { data: propAccepts } = await supabase
        .from('property_applications')
        .select('accepted_payment_methods')
        .eq('id', String(property_id))
        .maybeSingle();
      const accepted = propAccepts?.accepted_payment_methods ?? 'both';
      if (accepted === 'online_only' && chosenMethod !== 'pay_now') {
        return jsonErr('This property only accepts online payment.');
      }
      if (accepted === 'pay_at_property_only' && chosenMethod !== 'pay_at_property') {
        return jsonErr('This property only accepts pay-at-property.');
      }
    }

    // ── PAY AT PROPERTY ───────────────────────────────────────────────────
    if (chosenMethod === 'pay_at_property') {
      let approvalMode   = 'manual_24h';
      let hostFirstName  = 'ჰოსტო';
      let hostEmail: string | null = null;

      if (property_id) {
        const { data: propData } = await supabase
          .from('property_applications')
          .select('booking_approval_mode, host_email, host_first_name')
          .eq('id', String(property_id))
          .maybeSingle();
        if (propData) {
          approvalMode  = propData.booking_approval_mode ?? 'manual_24h';
          hostFirstName = propData.host_first_name ?? 'ჰოსტო';
          hostEmail     = propData.host_email ?? null;
        }
      }

      const isAutoConfirm      = approvalMode === 'auto_confirm';
      const initialBookingStatus = isAutoConfirm ? 'confirmed' : 'pending_host_approval';
      const approvalDeadline   = !isAutoConfirm ? new Date(nowMs() + 24 * 60 * 60 * 1000).toISOString() : null;

      // Dates are checked and the row inserted atomically under a per-property lock.
      const { data: booking, error: dbError } = await supabase.rpc('create_booking_checked', {
        p_booking: {
          user_email, user_name: user_name ?? null, customer_id: customer_id ?? null,
          property_id: property_id ?? null, property_title,
          property_location: property_location ?? null, check_in, check_out,
          guests: Number(guests) || 1,
          price_per_night: Number(price_per_night) || null,
          total_price: totalAmount,
          status: initialBookingStatus,
          payment_status: 'pending_on_arrival',
          payment_method: 'pay_at_property',
          approval_deadline: approvalDeadline,
          corporate_id: resolvedCorporateId,
          promo_id: appliedPromo?.id ?? null,
          promo_discount_percent: appliedPromo?.discount_percent ?? null,
          pre_discount_total: (appliedPromo || appliedOffer) ? preDiscountTotal : null,
          host_offer_id: appliedOffer?.id ?? null,
          host_offer_free_nights: appliedOffer?.free_nights ?? null,
          host_offer_discount_percent: appliedOffer?.discount_percent ?? null,
        },
        p_client_ip_hash: ipHash,
        p_test_hatch_skip_limits: testHatch,  // TEST HATCH
      });

      if (isDatesConflict(dbError)) return datesUnavailable();
      { const limited = bookingLimitResponse(dbError); if (limited) return limited; }
      if (dbError || !booking) {
        console.error('[create-order] booking insert failed');
        return jsonErr('Could not create the booking. Please try again.', 500);
      }

      await logEvent(supabase, booking.id, 'created', null, initialBookingStatus, 'system',
        isAutoConfirm ? 'Pay at property — auto confirmed' : 'Pay at property — awaiting host approval');

      // Discount breakdown for the host email — read back off the stored row so
      // the email can only ever show what was actually recorded on the booking.
      const promoCtx = await loadPromoContext(supabase, booking);

      if (isAutoConfirm) {
        await sendEmail(String(user_email), `Booking Confirmed – ${property_title}`, buildAutoConfirmCustomerPayAtPropertyHtml(booking));
        const adminHtml = emailWrapper(`<h2 style="color:#16a34a;margin-top:0">New Booking Auto-Confirmed (Pay at Property) ✅</h2>${bookingTable([['Booking ID', String(booking.id)], ['Customer Name', String(user_name ?? '—')], ['Customer Email', String(user_email)], ['Cottage', String(property_title)], ['Check-in', String(check_in)], ['Check-out', String(check_out)], ['Guests', String(guests)], ['Total Price', '₾' + String(totalAmount)], ['Payment Method', 'Pay at Property'], ['Mode', 'Auto Confirm'], ['Status', 'Confirmed ✅']])}`);
        await sendEmail(COMPANY_EMAIL, `New Auto-Confirmed Booking (Pay at Property): ${property_title}`, adminHtml);
        if (hostEmail && hostEmail !== COMPANY_EMAIL) {
          await sendEmail(hostEmail, `ახალი ჯავშანი ავტომატურად დადასტურდა – ${property_title}`, buildAutoConfirmHostPayAtPropertyHtml(booking, hostFirstName, resolvedAgencyName, promoCtx));
        }
      } else {
        const adminHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">New Booking Request (Pay at Property) 🏡</h2>${bookingTable([['Booking ID', String(booking.id)], ['Customer Name', String(user_name ?? '—')], ['Customer Email', String(user_email)], ['Cottage', String(property_title)], ['Location', String(property_location ?? '—')], ['Check-in', String(check_in)], ['Check-out', String(check_out)], ['Guests', String(guests)], ['Total Price', '₾' + String(totalAmount)], ['Payment Method', 'Pay at Property (on arrival)'], ['Booking Status', 'Pending Host Approval ⏳'], ['Approval Deadline', approvalDeadline ?? '—']])}`);
        await sendEmail(COMPANY_EMAIL, `New Booking Request (Pay at Property): ${property_title}`, adminHtml);
        const customerHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">Booking Request Received! ✅</h2><p style="color:#374151;line-height:1.6">Hi <strong>${user_name ?? 'there'}</strong>,</p><p style="color:#374151;line-height:1.6">Your booking request has been <strong>successfully received</strong> and is now awaiting host approval. The host has <strong>24 hours</strong> to review your request.</p>${bookingTable([['Booking ID', String(booking.id)], ['Cottage', String(property_title)], ['Location', String(property_location ?? '—')], ['Check-in', String(check_in)], ['Check-out', String(check_out)], ['Guests', String(guests)], ['Total Price', '₾' + String(totalAmount)], ['Payment Method', 'Pay at Property (on arrival)'], ['Booking Status', 'Awaiting Host Approval ⏳']])}<div style="background:#fef9c3;border:1px solid #fde68a;border-radius:8px;padding:16px;margin:20px 0;font-size:14px;color:#92400e;"><strong>What happens next?</strong> The host will review your request within 24 hours. Once approved, you will receive a confirmation email. Payment will be collected when you arrive at the property.</div><div style="text-align:center;margin:24px 0"><a href="${SITE_URL}/profile" style="display:inline-block;background:#e53e3e;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">View My Bookings</a></div>`);
        await sendEmail(String(user_email), `Booking Request Received – ${property_title}`, customerHtml);
        if (hostEmail && hostEmail !== COMPANY_EMAIL) {
          const hostHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">ახალი ჯავშნის მოთხოვნა — საჭიროა მოქმედება 🏡</h2><p style="color:#374151;line-height:1.6">გამარჯობა <strong>${hostFirstName}</strong>,</p><p style="color:#374151;line-height:1.6">თქვენ გაქვთ <strong>ახალი ჯავშნის მოთხოვნა</strong> ობიექტისთვის <strong>${property_title}</strong>. თქვენ გაქვთ <strong>24 საათი</strong> მის დასადასტურებლად ან უარსაყოფად.</p>${agencyNoticeBlock(resolvedAgencyName)}${promoNoticeBlock(promoCtx)}${bookingTable([['ჯავშნის ID', String(booking.id)], ['კოტეჯი', String(property_title)], ['ჩასვლის თარიღი', String(check_in)], ['გასვლის თარიღი', String(check_out)], ['სტუმრების რაოდენობა', String(guests)], ...promoRows(promoCtx), [promoCtx ? 'ჯამური ფასი (ფასდაკლებით)' : 'ჯამური ფასი', '₾' + String(totalAmount)], ['გადახდის მეთოდი', 'ადგილზე გადახდა (ჩასვლისას)'], ['დადასტურების ბოლო ვადა', approvalDeadline ?? '—'], ...agencyRows(resolvedAgencyName)])}<div style="background:#fef9c3;border:1px solid #fde68a;border-radius:8px;padding:16px;margin:20px 0;font-size:14px;color:#92400e;"><strong>საჭიროა მოქმედება:</strong> თქვენ გაქვთ 24 საათი ამ ჯავშნის დასადასტურებლად ან უარსაყოფად.</div><div style="text-align:center;margin:24px 0"><a href="${SITE_URL}/host-dashboard" style="display:inline-block;background:#d97706;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">გადადით მასპინძლის პანელში და დაადასტურეთ ან უარყავით ჯავშანი</a></div>`);
          await sendEmail(hostEmail, `ახალი ჯავშნის მოთხოვნა — საჭიროა მოქმედება (24 სთ): ${property_title}`, hostHtml);
        }
      }

      return jsonOk({ success: true, bookingId: booking.id, payAtProperty: true });
    }

    // ── PAY NOW — Bank of Georgia ─────────────────────────────────────────
    // Booking (and its 20-minute date hold) is created BEFORE any BOG order.
    const { data: booking, error: dbError } = await supabase.rpc('create_booking_checked', {
      p_booking: {
        user_email, user_name: user_name ?? null, customer_id: customer_id ?? null,
        property_id: property_id ?? null, property_title,
        property_location: property_location ?? null, check_in, check_out,
        guests: Number(guests) || 1,
        price_per_night: Number(price_per_night) || null,
        total_price: totalAmount,
        status: 'pending_payment',
        payment_status: 'pending_payment',
        payment_method: 'pay_now',
        corporate_id: resolvedCorporateId,
        promo_id: appliedPromo?.id ?? null,
        promo_discount_percent: appliedPromo?.discount_percent ?? null,
        pre_discount_total: (appliedPromo || appliedOffer) ? preDiscountTotal : null,
        host_offer_id: appliedOffer?.id ?? null,
        host_offer_free_nights: appliedOffer?.free_nights ?? null,
        host_offer_discount_percent: appliedOffer?.discount_percent ?? null,
      },
      p_client_ip_hash: ipHash,
      p_test_hatch_skip_limits: testHatch,  // TEST HATCH
    });

    if (isDatesConflict(dbError)) return datesUnavailable();
    { const limited = bookingLimitResponse(dbError); if (limited) return limited; }
    if (dbError || !booking) {
      console.error('[create-order] booking insert failed');
      return jsonErr('Could not create the booking. Please try again.', 500);
    }
    await logEvent(supabase, booking.id, 'payment_initiated', null, 'pending_payment', 'system');

    const { token } = await getBogToken();
    if (!token) {
      await supabase.from('bookings').update({ status: 'payment_failed', payment_status: 'payment_failed' }).eq('id', booking.id);
      return jsonErr('Online payment is temporarily unavailable. Please try again later.', 500);
    }

    const fnUrl       = `${Deno.env.get('SUPABASE_URL')}/functions/v1/bog-payment`;
    const callbackUrl = `${fnUrl}?action=callback`;
    const successUrl  = `${SITE_URL}/payment/success?booking_id=${booking.id}`;
    const failUrl     = `${SITE_URL}/payment/failed?booking_id=${booking.id}`;

    const { order: bogOrder, errorDetail: orderErr } = await createBogOrder(
      token, booking.id, totalAmount, callbackUrl, successUrl, failUrl,
      `${String(property_title)} — ${check_in} to ${check_out}`,
    );

    if (!bogOrder?.id) {
      await supabase.from('bookings').update({ status: 'payment_failed', payment_status: 'payment_failed' }).eq('id', booking.id);
      const httpStatus = /HTTP (\d{3})/.exec(orderErr)?.[1] ?? 'network';
      console.error(`[create-order] BOG order creation failed (${httpStatus})`);
      await logEvent(supabase, booking.id, 'payment_failed', 'pending_payment', 'payment_failed', 'system', `BOG order creation failed (${httpStatus})`);
      return jsonErr('Online payment is temporarily unavailable. Please try again later.', 500);
    }

    // The order id must be stored before the guest can pay: callbacks and
    // verify only accept the stored order.
    const { error: txErr } = await supabase.from('bookings').update({ payment_transaction_id: bogOrder.id }).eq('id', booking.id);
    if (txErr) {
      await supabase.from('bookings').update({ status: 'payment_failed', payment_status: 'payment_failed' }).eq('id', booking.id);
      console.error('[create-order] could not store the BOG order id');
      return jsonErr('Online payment is temporarily unavailable. Please try again later.', 500);
    }
    const checkoutUrl = bogOrder._links?.redirect?.href ?? null;

    if (!checkoutUrl) {
      await supabase.from('bookings').update({ status: 'payment_failed', payment_status: 'payment_failed' }).eq('id', booking.id);
      await logEvent(supabase, booking.id, 'payment_failed', 'pending_payment', 'payment_failed', 'system', 'No checkout URL from BOG');
      return jsonErr('Online payment is temporarily unavailable. Please try again later.', 500);
    }

    return jsonOk({ checkoutUrl, bookingId: booking.id, bogOrderId: bogOrder.id });
  }

  // ── ACTION: callback ──────────────────────────────────────────────────────
  // BOG may POST to either /bog-payment?action=callback or /bog-payment (some
  // gateways strip query strings). Detect by body shape too: the canonical
  // BOG callback payload has `event: 'order_payment'`.
  let bogCallbackBody: Record<string, unknown> | null = null;
  if (req.method === 'POST' && action !== 'create-order' && !action?.startsWith('internal-')) {
    try {
      const peek = await req.clone().json();
      if (peek && typeof peek === 'object' && (peek.event === 'order_payment' || peek.body || peek.order_id)) {
        bogCallbackBody = peek;
      }
    } catch { /* not JSON, ignore */ }
  }

  if (req.method === 'POST' && (action === 'callback' || bogCallbackBody)) {
    let rawBody: Record<string, unknown>;
    if (bogCallbackBody) {
      rawBody = bogCallbackBody;
    } else {
      try { rawBody = await req.json(); } catch { return new Response('ok', { status: 200, headers: corsHeaders }); }
    }

    // BOG wraps the payment details inside { event, zoned_request_time, body: {...} }
    const innerBody = (rawBody.body && typeof rawBody.body === 'object')
      ? rawBody.body as Record<string, unknown>
      : rawBody;
    const body = innerBody;

    const bogOrderId      = String(body.order_id ?? body.id ?? '');
    const externalOrderId = String(body.external_order_id ?? body.shop_order_id ?? '');
    if (!bogOrderId) return new Response('ok', { status: 200, headers: corsHeaders });

    let bookingRow: Record<string, unknown> | null = null;
    if (externalOrderId) {
      const { data } = await supabase.from('bookings').select('*').eq('id', externalOrderId).maybeSingle();
      bookingRow = data;
    }
    if (!bookingRow) {
      const { data } = await supabase.from('bookings').select('*').eq('payment_transaction_id', bogOrderId).maybeSingle();
      bookingRow = data;
    }
    if (!bookingRow) return new Response('ok', { status: 200, headers: corsHeaders });

    if (['confirmed', 'cancelled', 'rejected', 'cancelled_by_host'].includes(String(bookingRow.status))) {
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    // Anyone can POST here. The body only says WHICH order to look at; it can
    // never name a different order for a booking that already has one.
    const storedOrderId = bookingRow.payment_transaction_id ? String(bookingRow.payment_transaction_id) : '';
    if (storedOrderId && storedOrderId !== bogOrderId) {
      console.error('[callback] order id does not match the booking — ignored');
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    // ── CRITICAL: Always verify with BOG API — never trust callback body alone ──
    const { token } = await getBogToken();
    if (!token) {
      console.error('[callback] BOG token unavailable — callback not applied');
      // Return 200 to prevent BOG retrying with same unverified data, but do NOT update booking
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    const orderDetails = await getBogOrderDetails(token, bogOrderId);
    if (!orderDetails) {
      console.error('[callback] BOG receipt unavailable — callback not applied');
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    // Use BOG API response as the only source of truth — ignore callback body status
    const verifiedStatus = String(orderDetails.order_status?.key ?? orderDetails.status ?? '');
    const verifiedPaid = mapBogPaymentStatus(verifiedStatus).paymentStatus === 'paid';
    if (!receiptMatchesBooking(orderDetails, bookingRow, bogOrderId, verifiedPaid)) {
      console.error('[callback] BOG receipt does not match the booking — callback not applied');
      await logEvent(supabase, String(bookingRow.id), 'bog_callback_mismatch', String(bookingRow.status), String(bookingRow.status), 'bog_callback', 'BOG receipt did not match this booking (order, reference, amount or currency); no change made');
      return new Response('ok', { status: 200, headers: corsHeaders });
    }
    if (verifiedPaid && bookingRow.payment_status === 'paid') {
      // Duplicate delivery of an already-applied payment: no second update or emails.
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    const bogStatus = verifiedStatus;

    const { paymentStatus, defaultBookingStatus } = mapBogPaymentStatus(bogStatus);
    const prevStatus = String(bookingRow.status);

    if (paymentStatus !== 'paid') {
      // In progress / unknown: no information, and never re-occupy dates here.
      if (defaultBookingStatus === 'pending_payment') return new Response('ok', { status: 200, headers: corsHeaders });
      await supabase.from('bookings').update({
        payment_status: paymentStatus,
        status: defaultBookingStatus,
        payment_transaction_id: bogOrderId,
      }).eq('id', bookingRow.id);
      await logEvent(supabase, String(bookingRow.id), `bog_callback_${paymentStatus}`, prevStatus, defaultBookingStatus, 'bog_callback', `BOG API verified status: ${bogStatus}, order: ${bogOrderId}`);
      return new Response('ok', { status: 200, headers: corsHeaders });
    }

    // Agency booking? Name the agency in the host email. Read from the stored
    // booking (corporate_id was validated at create-order), never from the callback.
    let callbackAgencyName: string | null = null;
    if (bookingRow.corporate_id) {
      const { data: corp } = await supabase
        .from('corporate_applications')
        .select('agency_name')
        .eq('id', String(bookingRow.corporate_id))
        .maybeSingle();
      callbackAgencyName = corp?.agency_name ? String(corp.agency_name) : null;
    }

    let approvalMode    = 'manual_24h';
    let hostFirstName   = 'ჰოსტო';
    let hostEmailForProp: string | null = null;
    if (bookingRow.property_id) {
      const { data: propData } = await supabase
        .from('property_applications')
        .select('booking_approval_mode, host_email, host_first_name')
        .eq('id', String(bookingRow.property_id))
        .maybeSingle();
      if (propData) {
        approvalMode     = propData.booking_approval_mode ?? 'manual_24h';
        hostFirstName    = propData.host_first_name ?? 'ჰოსტო';
        hostEmailForProp = propData.host_email ?? null;
      }
    }

    // Discount breakdown for the host email — bookingRow is a select('*'), so it
    // already carries the promo audit columns written at create-order time.
    const callbackPromoCtx = await loadPromoContext(supabase, bookingRow);

    const isAutoConfirm     = approvalMode === 'auto_confirm';
    const finalBookingStatus = isAutoConfirm ? 'confirmed' : 'pending_host_approval';
    const approvalDeadline  = !isAutoConfirm ? new Date(nowMs() + 24 * 60 * 60 * 1000).toISOString() : null;

    const applied = await applyPaid(supabase, String(bookingRow.id), {
      payment_status: 'paid',
      status: finalBookingStatus,
      payment_transaction_id: bogOrderId,
      approval_deadline: approvalDeadline,
    });
    if (applied.result === 'conflict') {
      await handlePaidDatesConflict(supabase, applied.booking ?? bookingRow, 'bog_callback');
      return new Response('ok', { status: 200, headers: corsHeaders });
    }
    if (applied.result !== 'applied') return new Response('ok', { status: 200, headers: corsHeaders });

    await logEvent(supabase, String(bookingRow.id),
      isAutoConfirm ? 'bog_paid_auto_confirmed' : 'bog_paid_pending_approval',
      prevStatus, finalBookingStatus, 'bog_callback',
      `BOG API verified PAID for order: ${bogOrderId}, status: ${bogStatus}, approvalMode: ${approvalMode}`);

    if (isAutoConfirm) {
      await sendEmail(String(bookingRow.user_email), `Payment Successful — Booking Confirmed! – ${bookingRow.property_title}`, buildAutoConfirmCustomerBogHtml(bookingRow));
      const adminHtml = emailWrapper(`<h2 style="color:#16a34a;margin-top:0">Paid Booking Auto-Confirmed ✅</h2>${bookingTable([['Booking ID', String(bookingRow.id)], ['Customer Name', String(bookingRow.user_name ?? '—')], ['Customer Email', String(bookingRow.user_email)], ['Cottage', String(bookingRow.property_title)], ['Check-in', String(bookingRow.check_in)], ['Check-out', String(bookingRow.check_out)], ['Guests', String(bookingRow.guests)], ['Total Price', '₾' + String(bookingRow.total_price)], ['Payment Method', 'Pay Now (Bank of Georgia)'], ['Payment Status', 'Paid ✅'], ['Booking Status', 'Confirmed ✅'], ['Mode', 'Auto Confirm']])}`);
      await sendEmail(COMPANY_EMAIL, `Paid Booking Auto-Confirmed: ${bookingRow.property_title}`, adminHtml);
      if (hostEmailForProp && hostEmailForProp !== COMPANY_EMAIL) {
        await sendEmail(hostEmailForProp, `ახალი გადახდილი ჯავშანი ავტომატურად დადასტურდა – ${bookingRow.property_title}`, buildAutoConfirmHostBogHtml(bookingRow, hostFirstName, callbackAgencyName, callbackPromoCtx));
      }
    } else {
      const adminHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">Payment Received — Awaiting Host Approval ⏳</h2>${bookingTable([['Booking ID', String(bookingRow.id)], ['Customer Name', String(bookingRow.user_name ?? '—')], ['Customer Email', String(bookingRow.user_email)], ['Cottage', String(bookingRow.property_title)], ['Location', String(bookingRow.property_location ?? '—')], ['Check-in', String(bookingRow.check_in)], ['Check-out', String(bookingRow.check_out)], ['Guests', String(bookingRow.guests)], ['Total Price', '₾' + String(bookingRow.total_price)], ['Payment Method', 'Pay Now (Bank of Georgia)'], ['Payment Status', 'Paid ✅'], ['Booking Status', 'Awaiting Host Approval ⏳'], ['Approval Deadline', approvalDeadline ?? '—'], ['BOG Order ID', bogOrderId]])}`);
      await sendEmail(COMPANY_EMAIL, `Payment Received (Awaiting Host Approval): ${bookingRow.property_title}`, adminHtml);
      const customerHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">Payment Successful — Booking Request Received! ✅</h2><p style="color:#374151;line-height:1.6">Hi <strong>${bookingRow.user_name ?? 'there'}</strong>,</p><p style="color:#374151;line-height:1.6">Your payment was <strong>successful</strong> and your booking request has been <strong>received</strong>. The host has <strong>24 hours</strong> to review your request. If the host rejects or doesn't respond, your payment will be automatically refunded (usually within 5–10 business days).</p>${bookingTable([['Booking ID', String(bookingRow.id)], ['Cottage', String(bookingRow.property_title)], ['Location', String(bookingRow.property_location ?? '—')], ['Check-in', String(bookingRow.check_in)], ['Check-out', String(bookingRow.check_out)], ['Guests', String(bookingRow.guests)], ['Total Price', '₾' + String(bookingRow.total_price)], ['Payment Method', 'Pay Now (Bank of Georgia)'], ['Payment Status', 'Paid ✅'], ['Booking Status', 'Awaiting Host Approval ⏳']])}<div style="background:#fef9c3;border:1px solid #fde68a;border-radius:8px;padding:16px;margin:20px 0;font-size:14px;color:#92400e;"><strong>What happens next?</strong> The host will review your request within 24 hours.</div><div style="text-align:center;margin:24px 0"><a href="${SITE_URL}/profile" style="display:inline-block;background:#e53e3e;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">View My Bookings</a></div>`);
      await sendEmail(String(bookingRow.user_email), `Booking Request Received – ${bookingRow.property_title}`, customerHtml);
      if (hostEmailForProp && hostEmailForProp !== COMPANY_EMAIL) {
        const hostHtml = emailWrapper(`<h2 style="color:#d97706;margin-top:0">ახალი გადახდილი ჯავშნის მოთხოვნა — საჭიროა მოქმედება 🏡</h2><p style="color:#374151;line-height:1.6">გამარჯობა <strong>${hostFirstName}</strong>,</p><p style="color:#374151;line-height:1.6">ახალი <strong>გადახდილი ჯავშნის მოთხოვნა</strong> ობიექტისთვის <strong>${bookingRow.property_title}</strong>. სტუმარმა უკვე გადაიხადა.</p>${agencyNoticeBlock(callbackAgencyName)}${promoNoticeBlock(callbackPromoCtx)}${bookingTable([['ჯავშნის ID', String(bookingRow.id)], ['კოტეჯი', String(bookingRow.property_title)], ['ჩასვლის თარიღი', String(bookingRow.check_in)], ['გასვლის თარიღი', String(bookingRow.check_out)], ['სტუმრების რაოდენობა', String(bookingRow.guests)], ...promoRows(callbackPromoCtx), [callbackPromoCtx ? 'ჯამური ფასი (ფასდაკლებით)' : 'ჯამური ფასი', '₾' + String(bookingRow.total_price)], ['გადახდის სტატუსი', 'გადახდილია ✅'], ['დადასტურების ბოლო ვადა', approvalDeadline ?? '—'], ...agencyRows(callbackAgencyName)])}<div style="text-align:center;margin:24px 0"><a href="${SITE_URL}/host-dashboard" style="display:inline-block;background:#d97706;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:15px">გადადით მასპინძლის პანელში</a></div>`);
        await sendEmail(hostEmailForProp, `გადახდილი ჯავშანი — საჭიროა მოქმედება (24 სთ): ${bookingRow.property_title}`, hostHtml);
      }
    }

    return new Response('ok', { status: 200, headers: corsHeaders });
  }

  // ── ACTION: verify ────────────────────────────────────────────────────────
  // SECURITY: This is the authoritative endpoint for payment-success page.
  // For pay_now bookings: ALWAYS calls BOG API — never trusts DB status alone.
  // For pay_at_property bookings: DB status is the source of truth (no BOG involved).
  if (req.method === 'GET' && action === 'verify') {
    const bookingId = url.searchParams.get('booking_id');
    if (!bookingId) return jsonErr('Missing booking_id');

    const { data: booking, error } = await supabase
      .from('bookings')
      .select('id, property_id, status, payment_status, payment_transaction_id, payment_method, property_title, check_in, check_out, guests, total_price, property_location, rejection_note, user_email, user_name')
      .eq('id', bookingId)
      .maybeSingle();

    if (error || !booking) return jsonErr('Booking not found', 404);

    if (booking.status === 'rejected' && booking.rejection_note === DATES_UNAVAILABLE_NOTE) {
      return jsonOk({ bookingId, paymentStatus: booking.payment_status, bookingStatus: 'rejected', verified: false, source: 'dates_unavailable' });
    }

    // pay_at_property — no BOG transaction, trust DB
    if (booking.payment_method === 'pay_at_property') {
      return jsonOk({
        bookingId,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.status,
        verified: false,
        source: 'db_pay_at_property',
      });
    }

    // pay_now — MUST verify with BOG API regardless of current DB status
    if (!booking.payment_transaction_id) {
      // No transaction ID yet — payment was never initiated properly
      return jsonOk({
        bookingId,
        paymentStatus: 'payment_failed',
        bookingStatus: 'payment_failed',
        verified: false,
        source: 'no_transaction_id',
      });
    }

    const { token } = await getBogToken();
    if (!token) {
      console.error('[verify] BOG token unavailable');
      // Cannot verify — return current DB status but flag as unverified
      return jsonOk({
        bookingId,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.status,
        verified: false,
        source: 'bog_token_unavailable',
        warning: 'Could not connect to BOG to verify payment',
      });
    }

    const orderDetails = await getBogOrderDetails(token, String(booking.payment_transaction_id));
    if (!orderDetails) {
      console.error('[verify] BOG receipt unavailable');
      // Cannot verify — return current DB status but flag as unverified
      return jsonOk({
        bookingId,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.status,
        verified: false,
        source: 'bog_order_unavailable',
        warning: 'Could not retrieve order from BOG',
      });
    }

    const bogStatus = String(orderDetails.order_status?.key ?? orderDetails.status ?? '');
    const { paymentStatus, defaultBookingStatus } = mapBogPaymentStatus(bogStatus);
    if (!receiptMatchesBooking(orderDetails, booking, String(booking.payment_transaction_id), paymentStatus === 'paid')) {
      console.error('[verify] BOG receipt does not match the booking — not applied');
      return jsonOk({
        bookingId,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.status,
        verified: false,
        source: 'bog_order_mismatch',
      });
    }

    // If BOG says paid but DB doesn't reflect it yet — update DB proactively
    if (paymentStatus === 'paid' && booking.payment_status !== 'paid') {
      let approvalMode = 'manual_24h';
      if (booking.property_id) {
        const { data: propData } = await supabase
          .from('property_applications')
          .select('booking_approval_mode')
          .eq('id', String(booking.property_id))
          .maybeSingle();
        if (propData) approvalMode = propData.booking_approval_mode ?? 'manual_24h';
      }
      const isAutoConfirm = approvalMode === 'auto_confirm';
      const finalBookingStatus = isAutoConfirm ? 'confirmed' : 'pending_host_approval';
      const approvalDeadline = !isAutoConfirm ? new Date(nowMs() + 24 * 60 * 60 * 1000).toISOString() : null;

      const applied = await applyPaid(supabase, bookingId, {
        payment_status: 'paid',
        status: finalBookingStatus,
        approval_deadline: approvalDeadline,
      });
      if (applied.result === 'conflict') {
        const refundStatus = await handlePaidDatesConflict(supabase, applied.booking ?? booking, 'verify');
        return jsonOk({ bookingId, paymentStatus: refundStatus, bookingStatus: 'rejected', verified: false, source: 'dates_unavailable' });
      }
      if (applied.result !== 'applied') {
        return jsonOk({ bookingId, paymentStatus: booking.payment_status, bookingStatus: booking.status, verified: false, source: 'bog_api_live', bogStatus });
      }

      await logEvent(supabase, bookingId, 'verify_paid_sync', booking.status, finalBookingStatus, 'system',
        `verify endpoint synced: BOG status=${bogStatus}, callback was delayed`);

      return jsonOk({
        bookingId,
        paymentStatus: 'paid',
        bookingStatus: finalBookingStatus,
        verified: true,
        source: 'bog_api_live',
        bogStatus,
      });
    }

    // If status changed — sync to DB
    if (paymentStatus !== booking.payment_status && paymentStatus !== 'pending_payment') {
      await supabase.from('bookings').update({
        payment_status: paymentStatus,
        status: defaultBookingStatus,
      }).eq('id', bookingId);
      await logEvent(supabase, bookingId, `verify_${paymentStatus}`, booking.status, defaultBookingStatus, 'system',
        `BOG API live status: ${bogStatus}`);
    }

    return jsonOk({
      bookingId,
      paymentStatus,
      bookingStatus: paymentStatus === booking.payment_status ? booking.status : defaultBookingStatus,
      verified: paymentStatus === 'paid',
      source: 'bog_api_live',
      bogStatus,
    });
  }

  if (req.method !== 'GET' && req.method !== 'POST') return jsonErr('Method not allowed', 405);
  return jsonErr('Not found', 404);
};
}
