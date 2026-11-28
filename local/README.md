# Local Neon backend

This directory is a localhost-only replacement for the Supabase backend. The
storefront, customer auth and the existing edge functions keep speaking the
same Supabase URLs; the gateway translates them to Neon Postgres, local files
and locally-run functions.

- Gateway: `http://localhost:54321` (`/rest/v1`, `/auth/v1`, `/storage/v1`, `/functions/v1`)
- Storefront: `http://localhost:5173` (`npm run dev:neon`)
- Database: Neon Postgres (URL from `.env.neon.local`)
- Files: `local/storage/` (exported from the Supabase buckets)
- Payments: demo mode only. No Razorpay keys and no live orders.

Nothing here is deployed. The production site stays on Supabase.

## First run

1. `npm install`
2. Create `.env.neon.local` in the repo root (git-ignored) with:

   ```dotenv
   DATABASE_URL=postgresql://...            # Neon connection string
   LOCAL_SUPABASE_URL=http://localhost:54321
   LOCAL_ANON_KEY=local-anon-key
   LOCAL_SERVICE_ROLE_KEY=local-service-role-key
   LOCAL_JWT_SECRET=local-jwt-secret
   ADMIN_SESSION_SECRET=local-admin-session-secret
   VITE_SUPABASE_URL=http://localhost:54321
   VITE_SUPABASE_ANON_KEY=local-anon-key
   VITE_SITE_URL=http://localhost:5173
   PAYMENT_DEMO_MODE=true
   CHECKOUT_ORIGIN=http://localhost:5173
   ```

3. `npm run neon:import` — applies `local/schema.sql` and loads the exported
   rows from `local/data/` (the export is produced by `npm run neon:export`,
   which requires `SUPABASE_ACCESS_TOKEN` and only reads Supabase).
4. `npm run dev:neon` — starts the gateway (or reuses an existing healthy one)
   and Vite in `neon.local` mode.

`npm run neon:server` starts only the gateway if you want Vite separately.

## Safety notes

- `.env.neon.local`, `local/data/`, `local/storage/`, `local/.build/` and
  `local/_test-*.mjs` are git-ignored. The last group contains throwaway
  verification scripts; none of them touch Supabase.
- Browser roles are scoped by table: customers can read only their own profile,
  addresses and orders; product reads and feedback inserts are anonymous;
  admin tables are service-role only.
- `decrement_variant_stock` is the only RPC exposed, and only to the service
  role, so stock is changed by the payment/admin functions, never by the browser.
