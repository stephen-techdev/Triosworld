-- Order confirmation email delivery ledger.
--
-- One row per order. Written only by the Worker (direct Neon connection), so
-- RLS is enabled with no policies: the table is invisible to the browser and
-- to the Supabase-compatible REST endpoints.
--
-- Status meanings:
--   pending  claimed but not yet attempted / waiting for an automatic retry
--   sending  an attempt currently holds the row (stale after 2 minutes)
--   sent     Resend accepted the message; resend_message_id is set
--   failed   the last attempt failed; last_error explains why
--   no_email the order has no usable customer email
--
-- `unique (order_id)` plus the Worker's atomic claim is what prevents a
-- repeated Razorpay webhook from sending a second confirmation.

CREATE TABLE IF NOT EXISTS public.order_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_number text NOT NULL,
  customer_email text,
  email_status text NOT NULL DEFAULT 'pending',
  resend_message_id text,
  receipt_number text,
  receipt_path text,
  sent_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  retry_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_emails_order_id_key UNIQUE (order_id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_emails_status_check'
  ) THEN
    ALTER TABLE public.order_emails ADD CONSTRAINT order_emails_status_check
      CHECK (email_status IN ('pending', 'sending', 'sent', 'failed', 'no_email'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_emails_retry_check'
  ) THEN
    ALTER TABLE public.order_emails ADD CONSTRAINT order_emails_retry_check
      CHECK (retry_count >= 0);
  END IF;
END $$;

ALTER TABLE public.order_emails ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_order_emails_status
  ON public.order_emails(email_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_emails_sent_at
  ON public.order_emails(sent_at DESC)
  WHERE sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_emails_failed
  ON public.order_emails(last_attempt_at DESC)
  WHERE email_status = 'failed';

COMMENT ON TABLE public.order_emails IS
  'Resend delivery ledger for paid-order confirmation emails; server-only.';
COMMENT ON COLUMN public.order_emails.receipt_path IS
  'Logical path of the generated PDF receipt (the file itself is generated on demand).';
COMMENT ON COLUMN public.order_emails.last_error IS
  'Last sanitised provider/PDF error. Never contains a Resend API key.';
