// Run: node --test supabase/functions/storage-cleanup/handler.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, DELETE_BATCH } from './handler.ts';

const SECRET = 'test-cron-secret';
const make = (n: number) => Array.from({ length: n }, (_, i) => ({ bucket_id: 'property-photos', name: `${i}.jpg`, bytes: 10 }));

function fake(rows: ReturnType<typeof make>, opts: { listError?: string; failBatch?: number; missing?: string } = {}) {
  const calls = { removed: [] as string[][], finish: [] as Record<string, unknown>[], rpc: 0 };
  const db = {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.rpc++;
      if (fn === 'storage_cleanup_finish') { calls.finish.push(args); return Promise.resolve({ error: null }); }
      const q = {
        order: () => q,
        range: (a: number, b: number) => Promise.resolve(opts.listError
          ? { data: null, error: { message: opts.listError } } : { data: rows.slice(a, b + 1), error: null }),
      };
      return q;
    },
    storage: { from: () => ({
      remove(names: string[]) {
        if (calls.removed.length === opts.failBatch) return Promise.resolve({ data: null, error: { message: 'boom' } });
        calls.removed.push(names);
        return Promise.resolve({ data: names.filter((n) => n !== opts.missing).map((name) => ({ name })), error: null });
      },
    }) },
  };
  return { db, calls };
}
const post = (body: unknown, secret = SECRET) =>
  new Request('https://x.test', { method: 'POST', headers: { 'x-cron-secret': secret }, body: JSON.stringify(body) });

test('wrong, missing or unset secret touches nothing', async () => {
  const { db, calls } = fake(make(3));
  for (const [req, cronSecret] of [[post({ run_id: 1, dry_run: false }, 'nope'), SECRET], [post({ run_id: 1 }, ''), undefined]] as const) {
    assert.equal((await createHandler({ db, cronSecret })(req)).status, 401);
  }
  assert.equal(calls.rpc, 0);
});

test('deletes every page in batches and logs each file', async () => {
  const { db, calls } = fake(make(2350));
  const res = await createHandler({ db, cronSecret: SECRET })(post({ run_id: 7, dry_run: false }));
  assert.equal(res.status, 200);
  assert.equal(calls.removed.flat().length, 2350);
  assert.ok(calls.removed.every((b) => b.length <= DELETE_BATCH));
  assert.equal((calls.finish[0].p_deleted as unknown[]).length, 2350);
});

test('dry run, or no dry_run given, deletes nothing', async () => {
  for (const body of [{ run_id: 1, dry_run: true }, { run_id: 1 }]) {
    const { db, calls } = fake(make(5));
    await createHandler({ db, cronSecret: SECRET })(post(body));
    assert.equal(calls.removed.length, 0);
    assert.equal(calls.finish[0].p_candidates, 5);
  }
});

test('a refused list deletes nothing and records why', async () => {
  const { db, calls } = fake(make(5), { listError: 'sweep refused' });
  assert.equal((await createHandler({ db, cronSecret: SECRET })(post({ run_id: 1, dry_run: false }))).status, 500);
  assert.equal(calls.removed.length, 0);
  assert.equal(calls.finish[0].p_error, 'sweep refused');
});

test('a failed batch still logs the files already deleted, and only confirmed ones', async () => {
  const { db, calls } = fake(make(250), { failBatch: 1, missing: '3.jpg' });
  await createHandler({ db, cronSecret: SECRET })(post({ run_id: 1, dry_run: false }));
  assert.equal((calls.finish[0].p_deleted as unknown[]).length, DELETE_BATCH - 1);
  assert.match(String(calls.finish[0].p_error), /boom/);
});

test('a path in the request is ignored; a run id is required', async () => {
  const { db, calls } = fake([]);
  assert.equal((await createHandler({ db, cronSecret: SECRET })(post({ name: 'live.jpg', dry_run: false }))).status, 400);
  assert.equal(calls.rpc, 0);
});
