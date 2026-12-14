# TriosWorld on Cloudflare Workers

Everything runs in one Worker at `www.triosworld.in`. There is no Vercel,
Supabase, D1 or KV at runtime.

```
browser → www.triosworld.in → Worker "triosworld"
                               ├─ static: dist/ (Workers Assets)
                               └─ API: /rest/v1, /auth/v1, /storage/v1, /functions/v1
                                        ├─ Neon Postgres (orders, auth, products)
                                        ├─ Cloudinary (product images: storage + CDN)
                                        └─ Razorpay (live payments + webhook)
```

`worker/index.mjs` serves the Supabase-compatible gateway itself. Auth is
mobile + password (bcrypt in `public.profiles`), payments are verified
server-side against Razorpay, and **all product/brand images live on
Cloudinary** (`res.cloudinary.com/leuk7ogx`, folder `triosworld/product-images`).

The legacy `public.storage_objects` table still exists for the transient
WhatsApp order screenshot (`orders/<ref>.png`), but no product image bytes are
stored in Neon anymore. Every product row points at a Cloudinary
`image/upload/v…` URL; the historical Neon objects were uploaded and then
deleted (a local gzipped backup is kept outside git in
`local/data/storage-backup.json.gz`).

## Files

| File | Purpose |
| --- | --- |
| `wrangler.toml` | Worker name, `main`, assets dir, vars, custom domains |
| `worker/index.mjs` | Entry: apex→www redirect, CORS, gateway routing, assets |
| `worker/payments.mjs` | `/functions/v1/trios-pay` (create, status, track, webhook, receipt) |
| `worker/admin.mjs` | `/functions/v1/trios-admin` (login, orders, customers, products, images, settings) |
| `public/_headers` | CSP + security headers, immutable caching for `/assets` and `/fonts` |
| `public/_redirects` | `/cart` and `/bag` → `/checkout` |
| `.env.production` | Committed public build values (`VITE_*`) so clean CI checkouts build correctly |
| `vite.config.ts` | Vite build → `dist/` (must NOT include the cloudflare plugin, or `dist/` is not emitted) |

## Worker secrets (production)

Set with `npx wrangler secret put <NAME>`. Current required list:

| Secret | Used by |
| --- | --- |
| `DATABASE_URL` | Neon pooled connection string |
| `JWT_SECRET` | HS256 user tokens (`LOCAL_JWT_SECRET` value) |
| `ADMIN_SESSION_SECRET` | Admin session tokens |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Checkout order creation + signature verify |
| `RAZORPAY_WEBHOOK_SECRET` | `/trios-pay/webhook` signature |
| `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Signed uploads / deletes |
| `RESEND_API_KEY` | Transactional email (paid-order receipts) |
| `RESEND_FROM_EMAIL` | Verified Resend sender, e.g. `support@triosworld.in` |

`PUBLIC_URL`, `CLOUDINARY_CLOUD_NAME` (`leuk7ogx`), `RESEND_FROM_NAME`
(`TriosWorld`) and `SUPPORT_EMAIL` (`support@triosworld.in`) are plain `[vars]`
in `wrangler.toml`.

## Email (Resend)

Paid orders automatically receive a confirmation email with an A4 PDF receipt
attached. The ledger lives in `public.order_emails`; `/health` reports
`email_configured`. The `triosworld.in` sending domain is **Verified** in Resend:
`TXT resend._domainkey`, `CNAME rsend` and `CNAME send` (both DNS-only), plus
`TXT _dmarc`. No `MX` is configured, so `support@` cannot receive replies yet.
Full setup, Razorpay events, testing and troubleshooting are in
[`RESEND_SETUP.md`](./RESEND_SETUP.md).

## Deploy

```powershell
npm run build          # emits dist/
npx wrangler deploy    # uploads assets + worker
```

`npm run deploy:worker` does both. Wrangler prints the new Version ID and the
custom domains (`www.triosworld.in`, `triosworld.in`).

## GitHub → Workers auto-deploy

Chosen setup: **Cloudflare Workers Builds** (no GitHub Actions workflow, no
repo secrets). Connect once in the dashboard:

1. Cloudflare dashboard → **Workers & Pages** → `triosworld` → **Settings** →
   **Builds** → **Connect** / *Connect a repository*.
2. Authorise the Cloudflare GitHub App, pick `stephen-techdev/Triosworld`,
   branch `main`, root directory `/`.
3. Build command `npm run build`, deploy command `npx wrangler deploy`
   (add an environment variable `NODE_VERSION=22` if the build image is older).
4. Save. Every push to `main` now builds `dist/` and deploys automatically.

`.env.production` is committed with the public `VITE_*` values, so a clean
checkout builds the same bundle as local. Secrets stay in the Worker.

<details>
<summary>Alternative: GitHub Actions workflow</summary>

Requires two repo secrets and a workflow file (the current git token has no
`workflow` scope, so this cannot be pushed from the CLI).

1. Repo → Settings → Secrets and variables → Actions → New repository secret:
   - `CF_API_TOKEN` — Cloudflare API token with *Workers Scripts: Edit*.
   - `CF_ACCOUNT_ID` — `3742aa76f3cb0c80518b41bb886fdea6`.
2. Repo → Add file → Create new file → `.github/workflows/deploy-worker.yml`:

```yaml
name: Deploy Worker
on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run build
      - uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CF_API_TOKEN }}
          accountId: ${{ secrets.CF_ACCOUNT_ID }}
```
</details>

## Verify

```powershell
curl.exe -sSI https://www.triosworld.in/                          # 200, CSP header
curl.exe -sS  https://www.triosworld.in/health                    # database neon, storage cloudinary, cloudinary true
curl.exe -sS  https://www.triosworld.in/functions/v1/trios-pay    # configured:true, gateway:razorpay, demo_mode:false
curl.exe -sS  https://www.triosworld.in/functions/v1/trios-admin/health
curl.exe -sSI https://triosworld.in/                              # 308 -> https://www.triosworld.in/
```

Then in a browser: product grid, product page images (Cloudinary), add to cart,
checkout with Razorpay, `/cart` → `/checkout` redirect, `/admin` login.

## Notes

- `www.triosworld.in` and `triosworld.in` are custom domains on the Worker;
  `workers.dev` is disabled (`workers_dev = false`).
- DNS is hosted on Cloudflare. Any leftover `api.triosworld.in` record no longer
  serves traffic — browsers only ever call `www.triosworld.in`.
- Rollback is `npx wrangler rollback` to the previous Worker version, not Vercel.
