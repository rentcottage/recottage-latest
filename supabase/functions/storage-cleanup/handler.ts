// storage-cleanup — deletes photos no row uses any more. Invoked ONLY by
// Supabase Cron through ops.run_storage_cleanup() (x-cron-secret).
//
// This function decides nothing about WHAT to delete: the database re-checks
// references and returns the list (storage_cleanup_candidates) right before the
// delete, and every deleted file is logged (storage_cleanup_finish). The
// request can only name an open run, never a path.
//
// No Deno globals or network imports: unit-tested in handler.test.ts.

import { passwordMatches } from '../_shared/adminAuth.ts';

export const DELETE_BATCH = 100;

interface Candidate { bucket_id: string; name: string; bytes: number | null }

export interface Deps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  /** CRON_SECRET. Empty → every request is denied. */
  cronSecret: string | undefined;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
}

/** PostgREST returns at most 1000 rows per call, so the list is read in pages. */
export const PAGE = 1000;

export function createHandler({ db, cronSecret, log = () => {} }: Deps) {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (!(await passwordMatches(req.headers.get('x-cron-secret') ?? '', cronSecret))) {
      return json({ error: 'Unauthorized' }, 401);
    }
    const body = await req.json().catch(() => null);
    const runId = body?.run_id;
    if (!Number.isSafeInteger(runId)) return json({ error: 'run_id required' }, 400);
    // Anything but an explicit false is treated as a dry run.
    const dryRun = body.dry_run !== false;

    const found: Candidate[] = [];
    const deleted: Candidate[] = [];
    let error: string | null = null;
    try {
      for (let from = 0; ; from += PAGE) {
        const res = await db.rpc('storage_cleanup_candidates', { p_run_id: runId })
          .order('bucket_id').order('name').range(from, from + PAGE - 1);
        if (res.error) throw new Error(res.error.message);
        found.push(...res.data);
        if (res.data.length < PAGE) break;
      }
      if (!dryRun) {
        for (const bucket of new Set(found.map((c) => c.bucket_id))) {
          const files = found.filter((c) => c.bucket_id === bucket);
          for (let i = 0; i < files.length; i += DELETE_BATCH) {
            const batch = files.slice(i, i + DELETE_BATCH);
            const res = await db.storage.from(bucket).remove(batch.map((c) => c.name));
            if (res.error) throw new Error(`${bucket}: ${res.error.message}`);
            // Log what Storage says it removed, not what was asked for.
            const gone = new Set((res.data ?? []).map((o: { name: string }) => o.name));
            deleted.push(...batch.filter((c) => gone.has(c.name)));
          }
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    const done = await db.rpc('storage_cleanup_finish', {
      p_run_id: runId, p_candidates: found.length, p_deleted: deleted, p_error: error,
    });
    if (done.error) error = [error, `log: ${done.error.message}`].filter(Boolean).join('; ');
    log(error ? 'failed' : 'ok', { run_id: runId, dry_run: dryRun, candidates: found.length, deleted: deleted.length });
    return json({ run_id: runId, dry_run: dryRun, candidates: found.length, deleted: deleted.length, error }, error ? 500 : 200);
  };
}
