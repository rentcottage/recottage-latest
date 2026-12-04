import { createClient } from 'npm:@supabase/supabase-js@2';
import { gate } from './gate.ts';
import { parseDeletionMode, deletionRecord, MODE_REQUIRED_ERROR } from './deletion.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-password',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonErr('Method not allowed', 405);
  }

  // Use service role key — required for admin auth operations
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  );

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonErr('Invalid JSON body');
  }

  const { action } = body as { action?: string };

  // ── Admin authorization ─────────────────────────────────────────────────────
  // Sensitive actions AND the `verify-admin` login check require the
  // server-side admin secret, which is NOT shipped in the client bundle. Only
  // `check-email` and `check-availability` (the public signup flow) are
  // reachable without it.
  //
  // The gate lives in gate.ts on top of _shared/adminAuth.ts: header-only
  // password (a password in the body is ignored), SHA-256 constant-time
  // comparison with no length check, fail closed, one generic 401, and the
  // client-keyed 10-in-15-minutes throttle shared with admin-read and
  // admin-host-actions.
  const denied = await gate(req, action, {
    db: supabase,
    adminPassword: Deno.env.get('ADMIN_PANEL_PASSWORD'),
    jsonErr,
  });
  if (denied) return denied;

  // The login check the admin gate calls: reaching this line already means the
  // password was correct, so there is nothing left to compare.
  if (action === 'verify-admin') {
    return jsonOk({ success: true });
  }

  // ── Fetch all users ────────────────────────────────────────────────────────
  if (action === 'fetch-users') {
    const { data: authData, error: authErr } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    if (authErr) return jsonErr('Failed to fetch users', 500);

    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, full_name, first_name, last_name, phone, phone_verified, role, created_at');

    const profileMap = new Map((profiles ?? []).map((p: Record<string, unknown>) => [p.id, p]));

    const users = authData.users.map((u) => {
      const profile = profileMap.get(u.id) as Record<string, unknown> | undefined;
      return {
        id: u.id,
        email: u.email ?? '',
        full_name: (profile?.full_name as string) ?? (u.user_metadata?.full_name as string) ?? '',
        phone: (profile?.phone as string) ?? '',
        phone_verified: !!profile?.phone_verified,
        role: (profile?.role as string) ?? 'customer',
        provider: u.app_metadata?.provider ?? 'email',
        created_at: u.created_at,
        last_sign_in_at: u.last_sign_in_at ?? null,
        confirmed: !!u.email_confirmed_at,
      };
    });

    return jsonOk({ success: true, users });
  }

  // ── Delete user + block email ──────────────────────────────────────────────
  if (action === 'delete-user') {
    const { userId, email, reason, mode: rawMode } = body as {
      userId?: string;
      email?: string;
      reason?: string;
      mode?: unknown;
    };

    if (!userId || !email) return jsonErr('Missing userId or email');
    // Ban or cleanup — no default, so a deletion is never a ban by accident.
    const mode = parseDeletionMode(rawMode);
    if (!mode) return jsonErr(MODE_REQUIRED_ERROR);

    // 1. Delete from Supabase Auth (service role required)
    const { error: deleteErr } = await supabase.auth.admin.deleteUser(userId);
    if (deleteErr) {
      console.error('[delete-user] Auth delete error:', deleteErr);
      return jsonErr(`Failed to delete user: ${deleteErr.message}`, 500);
    }

    // 2. Delete profile row
    await supabase.from('profiles').delete().eq('id', userId);

    // 3. Record the deletion in blocked_emails. Ban → blocks booking and
    // sign-up; cleanup → recorded, blocks nothing, never lifts a ban (the
    // trigger blocked_emails_kind enforces both).
    const { error: blockErr } = await supabase.from('blocked_emails').upsert(
      deletionRecord(mode, email, reason),
      { onConflict: 'email' }
    );

    if (blockErr) {
      console.error('[delete-user] Block email error:', blockErr);
      // User was deleted but blocking failed — still return partial success
      return jsonOk({ success: true, blocked: false, warning: 'User deleted but email blocking failed' });
    }

    return jsonOk({ success: true, blocked: mode === 'ban', mode });
  }

  // ── Block email only (without deleting user) ──────────────────────────────
  if (action === 'block-email') {
    const { email, reason } = body as { email?: string; reason?: string };
    if (!email) return jsonErr('Missing email');

    const { error: blockErr } = await supabase.from('blocked_emails').upsert(
      {
        email: email.toLowerCase().trim(),
        blocked_reason: reason?.trim() || 'Blocked by admin',
        source: 'manual_block',
        blocked_at: new Date().toISOString(),
      },
      { onConflict: 'email' }
    );

    if (blockErr) return jsonErr('Failed to block email', 500);
    return jsonOk({ success: true });
  }

  // ── Unblock email ─────────────────────────────────────────────────────────
  if (action === 'unblock-email') {
    const { email } = body as { email?: string };
    if (!email) return jsonErr('Missing email');

    const { error } = await supabase
      .from('blocked_emails')
      .delete()
      .eq('email', email.toLowerCase().trim());

    if (error) return jsonErr('Failed to unblock email', 500);
    return jsonOk({ success: true });
  }

  // ── Fetch blocked emails ──────────────────────────────────────────────────
  if (action === 'fetch-blocked') {
    const { data, error } = await supabase
      .from('blocked_emails')
      .select('*')
      .order('blocked_at', { ascending: false });

    if (error) return jsonErr('Failed to fetch blocked emails', 500);
    return jsonOk({ success: true, blocked: data ?? [] });
  }

  // ── Check if email is blocked (used by frontend before sign-up) ───────────
  if (action === 'check-email') {
    const { email } = body as { email?: string };
    if (!email) return jsonErr('Missing email');

    // Only an admin ban stops sign-up; cleanup and bounce rows do not.
    const { data } = await supabase
      .from('blocked_emails')
      .select('email, blocked_reason')
      .eq('email', email.toLowerCase().trim())
      .eq('kind', 'admin_ban')
      .maybeSingle();

    return jsonOk({ blocked: !!data, reason: data?.blocked_reason ?? null });
  }

  // ── Is this email / phone already taken? (used by the public signup flow) ──
  // Auth keeps emails unique on its own, but nothing guarded the phone number,
  // and with email-confirmation enabled Supabase deliberately hides "already
  // registered" from the client — so the browser cannot tell on its own that a
  // signup is a duplicate. Answering here, with the service role, is what lets
  // registration fail loudly instead of silently doing nothing.
  //
  // The database indexes added by db/registration-uniqueness.sql remain the
  // real guarantee; this check exists to produce a useful message before the
  // account is created.
  if (action === 'check-availability') {
    const { email, phone } = body as { email?: string; phone?: string };

    let emailTaken = false;
    if (email && email.trim()) {
      // listUsers() has no exact-email lookup, so use the filter and compare
      // ourselves — a partial match on another address must not count.
      const target = email.trim().toLowerCase();
      const { data, error } = await supabase.auth.admin.listUsers({ perPage: 200 });
      if (error) return jsonErr('Could not verify the email address', 500);
      emailTaken = data.users.some((u) => (u.email ?? '').toLowerCase() === target);
    }

    let phoneTaken = false;
    if (phone && phone.trim()) {
      // phone_in_use() applies the same normalization as the unique index, so
      // "+995 555 …" and "555…" are recognised as the same line.
      const { data, error } = await supabase.rpc('phone_in_use', { p: phone.trim() });
      if (error) {
        console.error('[check-availability] phone_in_use error:', error);
        return jsonErr('Could not verify the phone number', 500);
      }
      phoneTaken = !!data;
    }

    return jsonOk({ success: true, emailTaken, phoneTaken });
  }

  return jsonErr('Unknown action');
});
