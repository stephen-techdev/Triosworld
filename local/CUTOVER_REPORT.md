# Neon cutover verification

Generated: 2026-11-28T05:27:14.514Z
Result: **PASS**

## Database rows

| Table | Export | Neon | Status |
|---|---:|---:|---|
| auth.users | 2 | 2 | ok |
| profiles | 2 | 2 | ok |
| addresses | 0 | 0 | ok |
| products | 8 | 8 | ok |
| product_overrides | 12 | 12 | ok |
| store_settings | 1 | 1 | ok |
| admins | 1 | 1 | ok |
| orders | 13 | 13 | ok |
| order_events | 114 | 114 | ok |
| feedback | 0 | 0 | ok |
| admin_actions | 327 | 327 | ok |
| password_resets | 1 | 1 | ok |
| auth_rate_limits | 0 | 0 | ok |

## Storage

- Objects in export: 223
- Objects in Neon: 223
- Bytes in export: 17348278
- Bytes in Neon: 17348278
- SHA-256 matches: 223
- SHA-256 mismatches: 0
- Missing objects: 0

| Bucket | Objects | Bytes |
|---|---:|---:|
| product-images | 81 | 6486297 |
| product-images-opt | 74 | 1918212 |
| product-images-originals | 68 | 8943769 |

## Image URLs

- Public backend base: https://www.triosworld.in
- Products with public-backend image URLs: 8
- Rows still containing the old Supabase URL: 0
