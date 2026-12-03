// profiles.phone_verified is written by the phone-otp Edge Function only; the
// database refuses it from the browser (migration 20261203160000). A client
// write would now fail the WHOLE statement — the name or number saved with it
// would be lost too — so none may come back. Reads are fine.
//
// Run: node --test tests/frontend/phoneVerifiedWrites.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const SRC = join(ROOT, 'src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

// `phone_verified: <value>` or `phone_verified = …` / `.phone_verified = …`
// in an object literal or assignment. A type declaration (`phone_verified:
// boolean;`) is not a write.
const WRITE = /\bphone_verified\b\s*(?::(?!\s*boolean\b)|=(?!=))/;

test('no browser code writes profiles.phone_verified', () => {
  const offenders: string[] = [];
  for (const f of files(SRC)) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\*|\/\*)/.test(line)) return; // block / JSDoc comment
      const code = line.replace(/\/\/.*$/, '');
      if (WRITE.test(code)) offenders.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `phone_verified is server-only:\n${offenders.join('\n')}`);
});

test('the pattern catches the writes that used to exist', () => {
  for (const line of [
    "        phone_verified: phoneVerified,",
    "  const payload = verified ? { phone: pending, phone_verified: true } : { phone: pending };",
    "      updatePayload.phone_verified = true;",
  ]) assert.ok(WRITE.test(line), line);
  for (const line of [
    "  phone_verified: boolean;",
    "      .select('first_name, last_name, phone, phone_verified')",
    "  if (profile?.phone_verified) return false;",
    "    setPhoneVerified(!!data.phone_verified);",
    "  verified: u.phone_verified === true,",
  ]) assert.ok(!WRITE.test(line), line);
});
