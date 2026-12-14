# Resend payment-confirmation emails

TriosWorld now emails a branded payment-confirmation message with an **A4 PDF
receipt** after a **server-verified** Razorpay payment. The feature runs entirely
inside the existing Cloudflare Worker + Neon setup.

## What happens on a successful payment

1. Razorpay calls `POST /functions/v1/trios-pay/webhook` (or the checkout status
   page polls `GET /trios-pay/status`).
2. The Worker verifies the webhook signature / asks Razorpay for the payment and
   matches it to the order. `markPaid()` writes `payment_status = 'paid'` **only
   once**.
3. Only when that transition returns `true`, the Worker claims a row in
   `public.order_emails` and queues the email with `waitUntil`. Razorpay gets its
   response immediately.
4. The Worker generates the PDF from the stored order, calls Resend, stores
   `resend_message_id` + `sent_at`, and records an order event.

Pending, failed, expired, refunded, duplicate, unverified or amount-mismatched
payments never reach Resend.

## Files

| File | Purpose |
| --- | --- |
| `worker/resend.mjs` | Resend REST client, email validation, masked/safe errors |
| `worker/receiptPdf.mjs` | A4 PDF receipt with logo, items, totals, payment + address |
| `worker/orderEmail.mjs` | HTML/text template, PDF attachment, claim/status state machine |
| `worker/payments.mjs` | Queues the email after the verified paid transition |
| `worker/admin.mjs` | Email status in the orders API, admin resend + safe test email |
| `worker/index.mjs` | Passes the Worker `ExecutionContext` for `waitUntil`; health flag |
| `src/lib/admin.ts` | Email fields + resend/test API calls |
| `src/pages/admin/AdminPage.tsx` | Email status, sent date, failure info, resend button |
| `src/pages/CheckoutPage.tsx` | Email field wording (still optional) |
| `supabase/migrations/20261214090000_order_emails.sql` | Delivery ledger + indexes |
| `scripts/test-order-email.mjs` | Local no-send verification |

## Environment variables

| Name | Where | Example |
| --- | --- | --- |
| `RESEND_API_KEY` | **Worker secret** | `re_xxxxxxxxx` |
| `RESEND_FROM_EMAIL` | **Worker secret** | `support@triosworld.in` |
| `RESEND_FROM_NAME` | `wrangler.toml` var (already set) | `TriosWorld` |
| `SUPPORT_EMAIL` | `wrangler.toml` var (already set) | `support@triosworld.in` |

```powershell
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put RESEND_FROM_EMAIL
```

Never put the API key in `.env.production`, `VITE_*`, the browser bundle, or git.
The from-address is not secret, but keeping it beside the key avoids a redeploy
when the sender changes.

`GET /health` and `GET /functions/v1/trios-pay` report
`email_configured: true/false`, so you can confirm the secrets are visible to the
Worker without exposing them.

## 1. Resend account + verified sender

1. Create/log in at <https://resend.com>.
2. **Domains → Add Domain** and enter `triosworld.in`.
3. Add the DNS records Resend shows at your DNS provider (Cloudflare DNS for this
   project). For the Tokyo (`ap-northeast-1`) region used here, the sending
   records are:
   - DKIM: `TXT resend._domainkey`
   - SPF: `CNAME rsend → rsend-apne1.forge.rmta.net` (**DNS only**)
   - SPF: `CNAME send → send.forge.rmta.net` (**DNS only**)
   - DMARC: `TXT _dmarc → v=DMARC1; p=none;`
   The CNAMEs must stay **DNS only** (grey cloud), not proxied. An `MX` record is
   only needed to receive mail at the domain; it is not required for sending.
   Copy the **exact** names/values from Resend — do not retype them.
4. Wait until the domain shows **Verified**. Cloudflare usually publishes the
   records within minutes; Resend re-checks automatically.
5. **API Keys → Create API Key**, permission **Sending access**, restricted to
   `triosworld.in`. Copy the key once and set it as `RESEND_API_KEY`.
6. Set `RESEND_FROM_EMAIL` to an address on that domain, e.g.
   `support@triosworld.in`. It must match the verified domain.

`triosworld.in` was verified on 14 Dec 2026 with the records above
(`resend._domainkey`, `rsend`, `send`, `_dmarc`). If you later proxy the sending
CNAMEs or change the region, Resend's verification will fail again.

The `support@triosworld.in` footer address is informational for now: no `MX`
record is configured, so replies are not delivered. Add Resend's receiving `MX`
(or another mailbox provider) if you want customers to be able to reply.

For a quick pre-domain smoke test only, Resend's `onboarding@resend.dev` sender
can email the Resend account owner. It is not suitable for customers.

## 2. Database migration

The migration is already applied to the production Neon database. For another
environment:

```powershell
psql "$env:DATABASE_URL" -f supabase/migrations/20261214090000_order_emails.sql
```

Or paste the file into the Neon SQL editor. It only creates
`public.order_emails` and indexes; it does not alter or delete any order.

The table is server-only (RLS enabled, no policies). `unique(order_id)` plus the
Worker's atomic claim prevents duplicate sends.

## 3. Razorpay webhook

The URL and signing secret are unchanged; the email is queued after the existing
verification, not instead of it.

- URL: `https://www.triosworld.in/functions/v1/trios-pay/webhook`
- Secret: the same value as the `RAZORPAY_WEBHOOK_SECRET` Worker secret
- Events to subscribe to:
  - `payment.captured`
  - `payment.failed`
  - `order.paid`
  - `qr_code.credited`

If the webhook is unavailable, the checkout status poll still verifies the
payment with Razorpay and can trigger the same email path.

## 4. Deploy

```powershell
npm install                 # pdf-lib is in package.json
node scripts/test-order-email.mjs   # optional: local, sends nothing
npm run build
npx wrangler deploy
```

Then:

```powershell
curl.exe -s https://www.triosworld.in/health
```

Expect `"email": "resend"` and, after the secrets are set,
`"email_configured": true`.

## 5. Admin dashboard

**Orders & Payments** now shows, per order:

- customer email,
- payment status,
- email delivery status (`sent`, `failed`, `no email`, …),
- receipt availability (PDF attached),
- last sent date and last error,
- a **Resend receipt** button (paid orders with an email only).

The top of the section has **Send test email to me**, which sends a no-customer-
data test to the signed-in operator's own email. Use it first after configuring
Resend.

The resend action is session-authorised, paid-only, and has a 20-second cooldown
so a double-click cannot send two copies. Automatic retries stop after 4
attempts; an operator resend bypasses the retry cap after the cooldown.

## 6. Test matrix and results

`node scripts/test-order-email.mjs` reads the latest paid order, renders the real
receipt, renders the email, exercises the Resend client with a mocked network,
and runs the duplicate-claim SQL inside a transaction that is rolled back. It
never contacts Resend and never changes an order. The last run passed every
check, producing a 32 KB A4 PDF.

| Scenario | Expected | Status |
| --- | --- | --- |
| Successful payment | One email, PDF attached, `sent` | Verified locally (PDF/email/claim); live send uses the verified domain |
| Live Resend delivery (verified domain + PDF attachment) | `Delivered` event | Verified 14 Dec 2026, Resend id `01a273fc-3b44-750c-8aae-2f4616ac626f` |
| Failed payment | No email, order `failed` | Code path; `markPaid` returns false |
| Pending payment | No email | Code path; status returns `pending` |
| Repeated webhook | No second email | Claim test passed (`immediate duplicate … blocked`) |
| Missing customer email | `no_email`, no send | Validation test passed |
| Invalid customer email | Rejected at checkout / `no_email` for legacy rows | Validation test passed |
| Resend API failure | `failed`, `last_error`, retry counted | Mocked 401 test passed; key redacted |
| PDF failure | `failed`, no Resend call | Simulated failure test passed |
| Duplicate receipt request | Cooldown blocks it | Claim test passed |
| Admin resend | Allowed after cooldown, paid only | Claim test passed |
| Admin test email | Operator-only, no customer data | Ready; requires the operator to sign in |

Live provider delivery was confirmed on 14 Dec 2026: a test message from
`TriosWorld <support@triosworld.in>` with a PDF attachment reached Resend's
**Delivered** event. The admin **Send test email to me** button exercises the
same Worker code path and should be used after any later key, sender, or DNS
change.

## 7. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `email_configured: false` | Missing `RESEND_API_KEY` or `RESEND_FROM_EMAIL` |
| `email_status = failed`, error mentions domain | Domain/sender not verified in Resend, or DNS not propagated |
| Resend `401` | Key revoked/wrong; create a new sending key and `wrangler secret put` |
| Resend `422` | `from` is not an allowed verified address |
| Resend `429` | Provider rate limit; wait or retry from admin |
| `no_email` | Checkout email was blank/invalid; nothing is sent |
| `retry_limit` | Automatic attempts exhausted; use **Resend receipt** |
| PDF error | Check Worker logs; the email row stays `failed`, no send |
| Replies to `support@triosworld.in` bounce | No `MX` is configured; add Resend receiving or another mailbox |
| Domain shows Pending/Not Started | DNS record wrong, proxied CNAME, or not propagated; compare with the verified values above |
| Admin orders list errors after deploy | Migration not applied in that database |

Server logs mask customer addresses and strip token-shaped strings from Resend
errors. The API key is never logged or returned to the browser.

## 8. Setup checklist

- [x] Add and verify `triosworld.in` in Resend (DKIM, both SPF CNAMEs, DMARC).
- [x] Create a sending-only API key (`triosworld-worker`, all domains).
- [x] `wrangler secret put RESEND_API_KEY`
- [x] `wrangler secret put RESEND_FROM_EMAIL` (`support@triosworld.in`)
- [x] Deploy, then confirm `email_configured: true` in `/health`.
- [x] Confirm Resend reports **Delivered** for a PDF-attachment test send.
- [ ] Admin → Orders & Payments → **Send test email to me** (optional; uses the
      same Worker path and sends to the signed-in operator).
- [ ] Optionally resend one controlled paid order and confirm the PDF attachment.
- [ ] Add an `MX` (Resend receiving or another provider) if `support@triosworld.in`
      should accept replies. Sending does not need it.

Existing paid orders are **not** retroactively emailed. They are sent only if an
operator explicitly uses **Resend receipt**.

The first new paid order after 14 Dec 2026 will be the full live end-to-end
check: Razorpay verification → `order_emails` claim → A4 PDF → Resend →
`Delivered`. If Resend rejects a send while DNS is wrong, the row is marked
`failed` with a masked error and capped automatic retries; fix DNS/secrets and
use **Resend receipt** from admin.
