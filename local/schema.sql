-- TriosWorld local schema for Neon Postgres.
--
-- Adapted from supabase/migrations/*.sql for a single-tenant local backend:
--   * Supabase's auth.users is recreated locally (only the columns the app uses)
--   * RLS policies are omitted; the local gateway enforces the same access rules
--   * triggers, checks and the stock RPC are kept
--
-- This file is idempotent. It never drops existing data.

create extension if not exists pgcrypto;
create schema if not exists auth;

-- ---------------------------------------------------------------------------
-- Local auth: the subset of Supabase auth.users the application reads/writes.
-- ---------------------------------------------------------------------------
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  aud text default 'authenticated',
  role text default 'authenticated',
  email text unique,
  encrypted_password text,
  email_confirmed_at timestamptz,
  phone text unique,
  phone_confirmed_at timestamptz,
  confirmed_at timestamptz,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb default '{"provider":"email","providers":["email"]}'::jsonb,
  raw_user_meta_data jsonb default '{}'::jsonb,
  is_super_admin boolean default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  banned_until timestamptz,
  deleted_at timestamptz
);

-- Refresh tokens survive a backend restart, so a signed-in customer is not
-- silently logged out when the local server restarts.
create table if not exists auth.refresh_tokens (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create index if not exists idx_refresh_tokens_user on auth.refresh_tokens(user_id);

-- auth.uid() is kept because the original table defaults reference it. The
-- gateway injects user ids explicitly, so this is only a safety net.
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(
    coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    ),
    ''
  )::uuid
$$;

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  mobile text unique,
  full_name text not null,
  gender text check (gender in ('male', 'female', 'other', 'prefer_not_to_say')),
  avatar_url text,
  google_id text,
  password_hash text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  is_muted boolean not null default false,
  muted_reason text,
  muted_at timestamptz,
  deleted_at timestamptz
);

create index if not exists idx_profiles_mobile on public.profiles(mobile);
create index if not exists profiles_is_muted_idx on public.profiles(is_muted) where is_muted;
create index if not exists profiles_deleted_at_idx on public.profiles(deleted_at) where deleted_at is not null;
create unique index if not exists idx_profiles_google_id
  on public.profiles(google_id) where google_id is not null;

create table if not exists public.addresses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  full_name text not null,
  mobile text not null,
  pincode text not null,
  address_line text not null,
  city text not null,
  state text not null,
  is_default boolean default false,
  created_at timestamptz default now()
);

create index if not exists idx_addresses_user on public.addresses(user_id);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid default auth.uid() references auth.users(id) on delete cascade,
  order_number text unique not null,
  items jsonb not null,
  subtotal integer not null,
  shipping integer not null,
  discount integer default 0,
  total integer not null,
  status text default 'placed',
  shipping_address jsonb not null,
  payment_method text not null,
  created_at timestamptz default now(),
  customer_name text,
  customer_mobile text,
  customer_email text,
  payment_status text not null default 'pending',
  payment_provider text,
  payment_id text,
  payment_reference text,
  amount_paid integer,
  paid_at timestamptz,
  receipt_token text default replace(gen_random_uuid()::text, '-', ''),
  updated_at timestamptz default now(),
  gateway_meta jsonb not null default '{}'::jsonb,
  trashed_at timestamptz
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_payment_status_check') then
    alter table public.orders add constraint orders_payment_status_check
      check (payment_status in ('pending', 'paid', 'failed', 'expired', 'refunded'));
  end if;
end $$;

create unique index if not exists idx_orders_receipt_token on public.orders(receipt_token);
create index if not exists idx_orders_payment_status on public.orders(payment_status, created_at desc);
create index if not exists idx_orders_payment_id on public.orders(payment_id) where payment_id is not null;
create index if not exists idx_orders_customer_mobile on public.orders(customer_mobile);
create index if not exists idx_orders_user_id on public.orders(user_id, created_at desc);
create index if not exists idx_orders_created on public.orders(created_at desc);
create index if not exists idx_orders_trashed on public.orders(trashed_at) where trashed_at is not null;

create table if not exists public.order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  event text not null,
  detail jsonb,
  created_at timestamptz default now()
);

create index if not exists idx_order_events_order on public.order_events(order_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Admin
-- ---------------------------------------------------------------------------
create table if not exists public.admins (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  password_hash text not null,
  full_name text not null default 'Administrator',
  role text not null default 'owner',
  is_active boolean not null default true,
  last_login_at timestamptz,
  created_at timestamptz default now()
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'admins_role_check') then
    alter table public.admins add constraint admins_role_check
      check (role in ('owner', 'manager', 'support'));
  end if;
end $$;

create table if not exists public.admin_actions (
  id uuid primary key default gen_random_uuid(),
  admin_email text not null,
  action text not null,
  target_type text not null,
  target_id text not null,
  detail jsonb,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Feedback
-- ---------------------------------------------------------------------------
create table if not exists public.feedback (
  id uuid primary key default gen_random_uuid(),
  name text,
  mobile text,
  email text,
  rating integer check (rating is null or (rating >= 1 and rating <= 5)),
  category text not null default 'general',
  message text not null,
  order_number text,
  page text,
  status text not null default 'new',
  created_at timestamptz default now()
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'feedback_status_check') then
    alter table public.feedback add constraint feedback_status_check
      check (status in ('new', 'read', 'resolved'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'feedback_message_len') then
    alter table public.feedback add constraint feedback_message_len
      check (char_length(message) between 1 and 4000);
  end if;
end $$;

create index if not exists idx_feedback_created on public.feedback(created_at desc);
create index if not exists idx_feedback_status on public.feedback(status);

create or replace function public.feedback_force_new() returns trigger as $$
begin
  new.status := 'new';
  return new;
end;
$$ language plpgsql;

drop trigger if exists feedback_force_new_trg on public.feedback;
create trigger feedback_force_new_trg
  before insert on public.feedback
  for each row execute function public.feedback_force_new();

-- ---------------------------------------------------------------------------
-- Products
-- ---------------------------------------------------------------------------
create table if not exists public.products (
  id text primary key,
  slug text unique not null,
  name text not null,
  description text,
  price integer not null check (price >= 0),
  mrp integer check (mrp is null or mrp >= 0),
  category text not null default 'new-arrivals',
  colors jsonb not null default '[]'::jsonb,
  stock jsonb not null default '{}'::jsonb,
  image_url text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  images jsonb not null default '[]'::jsonb,
  care text,
  fit text,
  fabric text,
  badge text,
  bestseller boolean not null default false,
  new_arrival boolean not null default false
);

create index if not exists idx_products_active_created on public.products(is_active, created_at desc);

create or replace function public.reject_duplicate_product_slug()
returns trigger language plpgsql as $$
begin
  if exists (select 1 from public.products p where p.slug = new.slug and p.id <> new.id) then
    raise exception 'A product with the slug "%" already exists', new.slug
      using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists products_unique_slug on public.products;
create trigger products_unique_slug
before insert or update on public.products
for each row execute function public.reject_duplicate_product_slug();

create table if not exists public.product_overrides (
  product_id text primary key,
  price integer check (price is null or price >= 0),
  mrp integer check (mrp is null or mrp >= 0),
  stock jsonb,
  is_active boolean not null default true,
  updated_at timestamptz default now(),
  deleted_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Store settings (one row) + content
-- ---------------------------------------------------------------------------
create table if not exists public.store_settings (
  id boolean primary key default true check (id),
  shipping_fee integer not null default 79 check (shipping_fee >= 0),
  free_shipping_threshold integer not null default 1499 check (free_shipping_threshold >= 0),
  announcement text,
  updated_at timestamptz not null default now(),
  updated_by text,
  content jsonb
);

insert into public.store_settings (id, shipping_fee, free_shipping_threshold)
values (true, 79, 1499)
on conflict (id) do nothing;

create or replace function public.store_settings_singleton_guard()
returns trigger language plpgsql as $$
begin
  if (select count(*) from public.store_settings) > 1 then
    raise exception 'store_settings holds a single row; update it instead of inserting'
      using errcode = 'unique_violation';
  end if;
  return null;
end;
$$;

drop trigger if exists store_settings_singleton on public.store_settings;
create trigger store_settings_singleton
after insert or update on public.store_settings
for each row execute function public.store_settings_singleton_guard();

create or replace function public.touch_store_settings()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists store_settings_touch on public.store_settings;
create trigger store_settings_touch
before update on public.store_settings
for each row execute function public.touch_store_settings();

-- ---------------------------------------------------------------------------
-- Password reset + rate limiting (service-role only)
-- ---------------------------------------------------------------------------
create table if not exists public.password_resets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);

create index if not exists idx_password_resets_user on public.password_resets(user_id, expires_at desc);

create table if not exists public.auth_rate_limits (
  id uuid primary key default gen_random_uuid(),
  mobile text not null,
  attempted_at timestamptz default now()
);

create index if not exists idx_auth_rate_limits_mobile on public.auth_rate_limits(mobile, attempted_at);

-- ---------------------------------------------------------------------------
-- Storage objects. In hosted mode files live in Neon as bytea so Vercel's
-- read-only/ephemeral filesystem is never used for customer images.
-- ---------------------------------------------------------------------------
create table if not exists public.storage_objects (
  bucket text not null,
  name text not null,
  bytes bytea not null,
  content_type text not null default 'application/octet-stream',
  is_public boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (bucket, name)
);

create index if not exists idx_storage_objects_bucket_name
  on public.storage_objects(bucket, name);

-- ---------------------------------------------------------------------------
-- Google OAuth profile trigger (kept for parity; Google sign-in is disabled
-- locally because there is no OAuth provider)
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.phone is null then
    insert into public.profiles (id, mobile, full_name, gender, avatar_url, google_id, password_hash)
    values (
      new.id,
      null,
      coalesce(
        new.raw_user_meta_data->>'full_name',
        new.raw_user_meta_data->>'name',
        split_part(new.email, '@', 1),
        'TriosWorld Customer'
      ),
      null,
      coalesce(new.raw_user_meta_data->>'avatar_url', new.raw_user_meta_data->>'picture'),
      new.raw_user_meta_data->>'sub',
      null
    )
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_auth_user();

-- ---------------------------------------------------------------------------
-- Stock RPC (called by trios-pay / trios-admin after a paid order)
-- ---------------------------------------------------------------------------
create or replace function public.decrement_variant_stock(
  p_product_id text,
  p_color text,
  p_size text,
  p_qty integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_qty integer := greatest(0, coalesce(p_qty, 0));
  v_colors jsonb;
  v_has_color_stock boolean := false;
  v_remaining integer := 0;
begin
  if v_qty = 0 then
    return jsonb_build_object('ok', true, 'changed', false);
  end if;

  select coalesce(colors, '[]'::jsonb)
    into v_colors
    from public.products
   where id = p_product_id
     for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'product_not_found');
  end if;

  if jsonb_typeof(v_colors) = 'array' then
    select exists (
      select 1
        from jsonb_array_elements(v_colors) as c
       where c->>'name' = p_color
         and jsonb_typeof(c->'sizes') = 'object'
    ) into v_has_color_stock;
  end if;

  if v_has_color_stock then
    update public.products p
       set colors = (
         select jsonb_agg(
                  case
                    when c->>'name' = p_color
                     and jsonb_typeof(c->'sizes') = 'object'
                    then jsonb_set(
                           c,
                           array['sizes', p_size],
                           to_jsonb(greatest(
                             0,
                             coalesce((c->'sizes'->>p_size)::int, 0) - v_qty
                           )),
                           true
                         )
                    else c
                  end
                  order by ord
                )
           from jsonb_array_elements(p.colors) with ordinality as t(c, ord)
       )
     where p.id = p_product_id;

    select coalesce((c->'sizes'->>p_size)::int, 0)
      into v_remaining
      from public.products p,
           jsonb_array_elements(p.colors) as c
     where p.id = p_product_id
       and c->>'name' = p_color
     limit 1;
  else
    update public.products
       set stock = jsonb_set(
             coalesce(stock, '{}'::jsonb),
             array[p_size],
             to_jsonb(greatest(
               0,
               coalesce((stock->>p_size)::int, 0) - v_qty
             )),
             true
           )
     where id = p_product_id;

    select coalesce((stock->>p_size)::int, 0)
      into v_remaining
      from public.products
     where id = p_product_id;
  end if;

  return jsonb_build_object('ok', true, 'changed', true, 'remaining', v_remaining);
end;
$$;

-- ---------------------------------------------------------------------------
-- Colour helper (kept because the migration that introduced it used it)
-- ---------------------------------------------------------------------------
create or replace function public.color_hex_for(p_name text)
returns text language sql immutable as $$
  select case lower(coalesce(trim(p_name), ''))
    when 'black'    then '#171717'
    when 'white'    then '#ffffff'
    when 'ivory'    then '#f7f5f0'
    when 'off-white' then '#f7f5f0'
    when 'cream'    then '#efe9dc'
    when 'olive'    then '#5b5f3a'
    when 'stone'    then '#ddd8ce'
    when 'navy'     then '#1f2a44'
    when 'lime'     then '#b7ff43'
    when 'rust'     then '#9e4a2e'
    when 'sage'     then '#9caf88'
    when 'sand'     then '#d8c4a0'
    when 'beige'    then '#d8c4a0'
    when 'cobalt'   then '#2b4cb8'
    when 'blue'     then '#2b4cb8'
    when 'burgundy' then '#5e1f2a'
    when 'maroon'   then '#5e1f2a'
    when 'charcoal' then '#2d2d2d'
    when 'grey'     then '#9a9a9a'
    when 'gray'     then '#9a9a9a'
    when 'red'      then '#a5281b'
    when 'green'    then '#4a6741'
    when 'yellow'   then '#e8c33c'
    else '#171717'
  end;
$$;
