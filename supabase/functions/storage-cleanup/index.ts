import { createClient } from 'npm:@supabase/supabase-js@2';
import { createHandler } from './handler.ts';

Deno.serve(createHandler({
  db: createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''),
  cronSecret: Deno.env.get('CRON_SECRET'),
  log: (event, fields) => console.log(`[storage-cleanup] ${event}`, JSON.stringify(fields ?? {})),
}));
