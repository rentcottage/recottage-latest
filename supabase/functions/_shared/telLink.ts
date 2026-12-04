// One tel: formatter for every place that links a phone number.
//
// Numbers are stored in many shapes (hosts' especially: '5xx xx xx xx',
// '995…', '+995 …', '0…', '00995…'). A tel: link must carry the full
// international number, or a guest dialling from abroad reaches nobody — the
// old host email linked 'tel:995…' with no '+'.
//
// Same reading as the database's phone_key() (20261204140000): every Georgian
// shape → +995 + 9 digits; '+' or '00' numbers kept whole; anything else is
// NOT guessed — no link (the number is still shown as text).
// Returns 'tel:+<digits>' — only '+' and digits, safe to put in an href as-is.

export function telE164(raw: unknown): string | null {
  const t = String(raw ?? '').trim();
  const d = t.replace(/\D/g, '');
  if (!d) return null;
  let e164: string | null = null;
  if (t.startsWith('+')) e164 = '+' + d;
  else if (d.startsWith('00') && d.length > 2) e164 = '+' + d.slice(2);
  else if (d.length === 12 && d.startsWith('995')) e164 = '+' + d;
  else if (d.length === 9) e164 = '+995' + d;
  else if (d.length === 10 && d.startsWith('0')) e164 = '+995' + d.slice(1);
  if (!e164 || !/^\+[1-9]\d{6,14}$/.test(e164)) return null;
  if (e164.startsWith('+995') && e164.length !== 13) return null; // Georgian: exactly 9 digits after 995
  return e164;
}

export function telHref(raw: unknown): string | null {
  const e164 = telE164(raw);
  return e164 ? `tel:${e164}` : null;
}
