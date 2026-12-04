// What an admin "delete user" writes to blocked_emails. The admin must choose:
//
//   ban      the person may never book or register again with this email
//            (source deleted_from_supabase → kind admin_ban)
//   cleanup  housekeeping (unconfirmed, duplicate, test account): the email is
//            recorded, but blocks nothing (source deleted_cleanup → kind
//            admin_cleanup) and does not lift an existing ban
//
// There is no default: a request without a valid choice is refused, so no
// deletion can become a ban by accident. The trigger blocked_emails_kind
// (migration 20261204130000) derives kind from source; this module only
// chooses the source.
//
// Pure — no Deno, no Supabase — so it runs under `node --test`.

export type DeletionMode = 'ban' | 'cleanup';

export interface BlocklistRow {
  email: string;
  blocked_reason: string;
  source: 'deleted_from_supabase' | 'deleted_cleanup';
  blocked_at: string;
}

export function parseDeletionMode(value: unknown): DeletionMode | null {
  return value === 'ban' || value === 'cleanup' ? value : null;
}

export function deletionRecord(mode: DeletionMode, email: string, reason: string | undefined, now: Date = new Date()): BlocklistRow {
  const r = (reason ?? '').trim();
  return {
    email: email.toLowerCase().trim(),
    blocked_reason: r || (mode === 'ban' ? 'Banned by admin' : 'Cleanup deletion by admin'),
    source: mode === 'ban' ? 'deleted_from_supabase' : 'deleted_cleanup',
    blocked_at: now.toISOString(),
  };
}

export const MODE_REQUIRED_ERROR =
  'Choose whether this deletion is a ban or a cleanup (reload the admin panel if you do not see the choice).';
