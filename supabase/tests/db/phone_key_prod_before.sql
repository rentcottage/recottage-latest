-- Production's phone-key machinery as it is BEFORE 20261204140000_phone_key_international.sql,
-- copied verbatim from pg_get_functiondef / pg_get_triggerdef / pg_get_indexdef
-- on 2026-12-04. Loaded on top of bootstrap.sql + prod_structure.sql by
-- phone_key_test.py. (is_property_owner rides along from the same dump.)

CREATE OR REPLACE FUNCTION public.is_property_owner(p_property_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1
    from public.property_applications p
    join auth.users u on u.id = auth.uid()
    where p.id::text = p_property_id
      and u.email is not null
      and u.email_confirmed_at is not null
      and p.host_email is not null
      and pg_catalog.lower(p.host_email) = pg_catalog.lower(u.email)
  )
$function$;

CREATE OR REPLACE FUNCTION public.phone_key(p text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select nullif(right(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), 9), '');
$function$;

CREATE OR REPLACE FUNCTION public.enforce_unique_contact()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  new_phone text := public.phone_key(new.phone);
  old_phone text := case when tg_op = 'UPDATE' then public.phone_key(old.phone) else null end;
  new_email text := nullif(lower(btrim(coalesce(new.email, ''))), '');
  old_email text := case when tg_op = 'UPDATE' then nullif(lower(btrim(coalesce(old.email, ''))), '') else null end;
begin
  if new_phone is not null and new_phone is distinct from old_phone then
    perform pg_advisory_xact_lock(hashtext('profiles_phone:' || new_phone));
    if exists (
      select 1 from public.profiles
      where id <> new.id and public.phone_key(phone) = new_phone
    ) then
      raise exception 'This phone number is already registered to another account.'
        using errcode = '23505';
    end if;
  end if;

  if new_email is not null and new_email is distinct from old_email then
    perform pg_advisory_xact_lock(hashtext('profiles_email:' || new_email));
    if exists (
      select 1 from public.profiles
      where id <> new.id and nullif(lower(btrim(coalesce(email, ''))), '') = new_email
    ) then
      raise exception 'This email address is already registered to another account.'
        using errcode = '23505';
    end if;
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.phone_in_use(p text, exclude_user uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1
    from public.profiles
    where public.phone_key(phone) is not null
      and public.phone_key(phone) = public.phone_key(p)
      and (exclude_user is null or id <> exclude_user)
  );
$function$;

CREATE OR REPLACE FUNCTION public.protect_phone_verification()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  -- Security invoker on purpose: current_user is the role running the
  -- statement — anon/authenticated through the Data API, service_role from
  -- the Edge Functions, postgres from migrations and the SQL editor.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.phone_verified then
      raise exception 'phone_verified is set by the server only'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.phone_verified is distinct from old.phone_verified then
    raise exception 'phone_verified is set by the server only'
      using errcode = '42501';
  end if;

  if new.phone_verified
     and public.phone_key(new.phone) is distinct from public.phone_key(old.phone) then
    new.phone_verified := false;
  end if;

  return new;
end;
$function$;

CREATE TRIGGER profiles_unique_contact BEFORE INSERT OR UPDATE OF phone, email ON public.profiles FOR EACH ROW EXECUTE FUNCTION enforce_unique_contact();
CREATE TRIGGER profiles_protect_phone_verification BEFORE INSERT OR UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION protect_phone_verification();
CREATE INDEX profiles_phone_key_idx ON public.profiles USING btree (phone_key(phone)) WHERE (phone_key(phone) IS NOT NULL);
