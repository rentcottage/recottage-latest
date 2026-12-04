// Georgian numbers, as the SMS gateway wants them. Pure (no Supabase), so
// tests and the international helpers can import it; src/lib/otp.ts re-exports.

/** Normalize a Georgian number to the gateway format: 995 + 9 digits. Returns null if invalid. */
export function normalizeGeoPhone(input: string): string | null {
  let d = (input ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('995')) {
    // already country-coded
  } else if (d.length === 10 && d.startsWith('0')) {
    d = '995' + d.slice(1);
  } else if (d.length === 9) {
    d = '995' + d;
  }
  return /^995\d{9}$/.test(d) ? d : null;
}

/** Pretty form: +995 555 12 34 56 */
export function formatGeoPhone(normalized: string): string {
  const m = /^995(\d{3})(\d{2})(\d{2})(\d{2})$/.exec(normalized);
  return m ? `+995 ${m[1]} ${m[2]} ${m[3]} ${m[4]}` : `+${normalized}`;
}
