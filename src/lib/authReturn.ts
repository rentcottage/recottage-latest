// Where to send someone after an OAuth sign-in (Google, Facebook) that started
// from a listing's booking widget.
//
// Email login happens inside the page, so the chosen dates simply stay. OAuth
// leaves the site, comes back to /auth/callback and used to land on /profile,
// losing the listing and the dates. Before handing off, the widget remembers
// the listing with its dates and guests; /auth/callback takes it back.
//
// Kept in localStorage, not in the OAuth redirect URL: OAuth always returns
// to the browser that started it, and the redirect URL must match Supabase's
// allow-list exactly.
//
// Only a listing path with checkIn / checkOut / guests is ever stored or
// returned, rebuilt from validated parts — never an arbitrary URL, so this
// cannot become an open redirect.

const KEY = 'rc_auth_return';
/** Long enough for a Google sign-in; short enough not to surprise a later, unrelated login. */
export const AUTH_RETURN_TTL_MS = 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GUESTS = /^[1-9]\d?$/;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface ListingReturn {
  propertyId: string;
  checkIn?: string;
  checkOut?: string;
  guests?: string;
}

/** `/property/<id>?checkIn=…&checkOut=…&guests=…`, or null if the parts are not valid. */
export function listingReturnPath({ propertyId, checkIn, checkOut, guests }: ListingReturn): string | null {
  if (!UUID.test(propertyId)) return null;
  const q = new URLSearchParams();
  if (checkIn && DATE.test(checkIn)) q.set('checkIn', checkIn);
  if (checkOut && DATE.test(checkOut)) q.set('checkOut', checkOut);
  if (guests && GUESTS.test(guests)) q.set('guests', guests);
  const qs = q.toString();
  return `/property/${propertyId.toLowerCase()}${qs ? `?${qs}` : ''}`;
}

/** Re-validates a stored path by parsing and rebuilding it. */
export function safeListingPath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/property/') || path.startsWith('//')) return null;
  const [pathname, search = ''] = path.split('?', 2);
  const id = pathname.slice('/property/'.length);
  if (id.includes('/')) return null;
  const q = new URLSearchParams(search);
  return listingReturnPath({
    propertyId: id,
    checkIn: q.get('checkIn') ?? undefined,
    checkOut: q.get('checkOut') ?? undefined,
    guests: q.get('guests') ?? undefined,
  });
}

export function rememberAuthReturn(target: ListingReturn, storage: Storage = localStorage, now = Date.now()): void {
  const path = listingReturnPath(target);
  if (!path) return;
  try { storage.setItem(KEY, JSON.stringify({ path, at: now })); } catch { /* storage full / disabled */ }
}

export function forgetAuthReturn(storage: Storage = localStorage): void {
  try { storage.removeItem(KEY); } catch { /* ignore */ }
}

/** Reads and clears the remembered listing; null if none, expired or invalid. */
export function takeAuthReturn(storage: Storage = localStorage, now = Date.now()): string | null {
  let raw: string | null = null;
  try { raw = storage.getItem(KEY); } catch { return null; }
  forgetAuthReturn(storage);
  if (!raw) return null;
  try {
    const { path, at } = JSON.parse(raw) as { path?: unknown; at?: unknown };
    if (typeof at !== 'number' || now - at > AUTH_RETURN_TTL_MS || now < at) return null;
    return safeListingPath(path);
  } catch {
    return null;
  }
}
