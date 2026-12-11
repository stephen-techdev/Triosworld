# Hosting on Cloudflare Workers

The storefront is built with Vite and uploaded to Cloudflare Workers Static
Assets by the `triosworld` worker. The Supabase-compatible API
(`/rest/v1`, `/auth/v1`, `/storage/v1`, `/functions/v1`) is streamed from that
same worker to the Node gateway that still runs on Vercel at
`https://api.triosworld.in`.

```
browser ──▶ www.triosworld.in ──▶ Worker
                                  ├─ static: dist/ (Workers Assets)
                                  └─ API:    api.triosworld.in (Vercel → Neon/D1)
```

`api.triosworld.in` is an internal origin only. Browsers never load it, so the
checkout origin, cookies and CSP all stay on `www`.

## Files

| File | Purpose |
| --- | --- |
| `wrangler.toml` | Worker name, assets directory, API origin |
| `worker/index.mjs` | Apex→www redirect, API proxy, static asset fallback |
| `public/_headers` | CSP + security headers, immutable caching for `/assets` and `/fonts` |
| `public/_redirects` | `/cart` and `/bag` → `/checkout` |
| `.env.production.local` | Local build values (gitignored, public values only) |

## Deploy

```powershell
npm run build
npx wrangler deploy
```

`npm run deploy:worker` does both. The preview is
<https://triosworld.triosworld.workers.dev>.

The build must use the production gateway URL:

```
VITE_SUPABASE_URL=https://www.triosworld.in
VITE_SUPABASE_ANON_KEY=<public anon key>
VITE_CLOUDINARY_CLOUD_NAME=leuk7ogx
```

`.env.production.local` already holds those values locally; Vercel supplies the
same variables to its own builds.

## Cutover to www.triosworld.in

DNS currently lives at Vercel (`ns1/ns2.vercel-dns.com`). The zone must be
added to Cloudflare **before** the registrar is changed, and the API record
must exist in Cloudflare **before** the nameserver switch, or the site loses
its backend the moment DNS moves.

1. **Add the site** — Cloudflare dashboard → *Add a site* → `triosworld.in` →
   Free plan. Cloudflare shows the two nameservers to use.
2. **Create the API record** in Cloudflare DNS (DNS only, not proxied):

   | Type | Name | Target |
   | --- | --- | --- |
   | CNAME | `api` | `ef0eb42f342cfa45.vercel-dns-017.com` |

   Keep the CAA records too (or omit CAA entirely):
   `pki.goog`, `sectigo.com`, `letsencrypt.org`. There is no MX/TXT mail setup
   on this domain, so nothing else needs copying.
3. **Attach the public hosts** — uncomment the two `[[routes]]` blocks at the
   bottom of `wrangler.toml` and run `npx wrangler deploy`. Cloudflare creates
   the proxied `www` and apex records and issues the certificates.
4. **Switch nameservers at Hostinger** from `ns1/ns2.vercel-dns.com` to the
   Cloudflare pair from step 1.
5. **Verify** (see below). Keep the Vercel `www`/apex domains attached until
   this passes; they are the rollback.

## Verify after cutover

```powershell
curl.exe -sSI https://www.triosworld.in/                         # 200, CSP header
curl.exe -sSI https://triosworld.in/                             # 308 → https://www.triosworld.in/
curl.exe -sS  https://www.triosworld.in/health                   # {"ok":true,...,"cloudinary":true}
curl.exe -sS  https://www.triosworld.in/functions/v1/trios-pay   # demo_mode:false, gateway:razorpay
curl.exe -sSI https://www.triosworld.in/assets/<hashed>.js       # immutable cache
```

Then in a browser: product grid, product page images (Cloudinary), add to
cart, checkout page with "Pay securely" enabled and no console/CSP errors,
`/cart` → `/checkout` redirect.

## Rollback

Point Hostinger's nameservers back to `ns1/ns2.vercel-dns.com`. Vercel still
has `triosworld.in` and `www.triosworld.in` attached with the same environment
variables, so the old path resumes as soon as DNS propagates.
