// Ban vs cleanup deletions. Run: node --test supabase/functions/admin-user-management/deletion.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDeletionMode, deletionRecord } from './deletion.ts';

const INDEX = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

test('only "ban" and "cleanup" are accepted; anything else, including nothing, is refused', () => {
  assert.equal(parseDeletionMode('ban'), 'ban');
  assert.equal(parseDeletionMode('cleanup'), 'cleanup');
  for (const v of [undefined, null, '', 'BAN', 'block', true, 1, {}]) assert.equal(parseDeletionMode(v), null, String(v));
});

test('ban → source deleted_from_supabase; cleanup → deleted_cleanup; email normalised; reason kept or defaulted', () => {
  const at = new Date('2026-12-04T09:00:00Z');
  assert.deepEqual(deletionRecord('ban', '  Bad.Guy@Example.TEST ', ' fake bookings ', at),
    { email: 'bad.guy@example.test', blocked_reason: 'fake bookings', source: 'deleted_from_supabase', blocked_at: at.toISOString() });
  assert.deepEqual(deletionRecord('cleanup', 'x@example.test', '', at),
    { email: 'x@example.test', blocked_reason: 'Cleanup deletion by admin', source: 'deleted_cleanup', blocked_at: at.toISOString() });
  assert.equal(deletionRecord('ban', 'x@example.test', undefined, at).blocked_reason, 'Banned by admin');
});

test('delete-user checks the choice BEFORE deleting the account, and writes through deletionRecord', () => {
  const block = INDEX.slice(INDEX.indexOf("action === 'delete-user'"), INDEX.indexOf("action === 'block-email'"));
  assert.ok(block.indexOf('parseDeletionMode(') > 0 && block.indexOf('parseDeletionMode(') < block.indexOf('auth.admin.deleteUser('));
  assert.ok(block.includes('deletionRecord(mode,'));
  assert.ok(!block.includes("source: 'deleted_from_supabase'"), 'no hard-coded ban source left');
});

test('sign-up (check-email) is refused only by an admin ban', () => {
  const block = INDEX.slice(INDEX.indexOf("action === 'check-email'"), INDEX.indexOf("action === 'check-availability'"));
  assert.ok(block.includes(".eq('kind', 'admin_ban')"));
});
