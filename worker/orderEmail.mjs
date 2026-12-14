/**
 * Order confirmation email + PDF receipt orchestration.
 *
 * Guarantees:
 *   - only a server-verified `paid` order can reach Resend;
 *   - one automatic email per order, even if Razorpay repeats a webhook or the
 *     status page is polled many times;
 *   - a failed Resend call is never recorded as sent;
 *   - an operator resend is deliberate, authorised and rate-limited.
 *
 * State lives in `public.order_emails` (one row per order). The atomic
 * `insert ... on conflict ... where` claim is what prevents two requests from
 * sending at the same time; the unique constraint on `order_id` is the backstop.
 */
import {
  bytesToBase64,
  maskEmail,
  resendConfig,
  resendConfigured,
  sanitizeMailError,
  sendResendEmail,
  validEmail,
} from './resend.mjs';
import { generateReceiptPdf, receiptNumberFor, receiptPathFor } from './receiptPdf.mjs';

const AUTO_RETRY_LIMIT = 4;
const AUTO_RETRY_COOLDOWN_SECONDS = 60;
const ADMIN_RESEND_COOLDOWN_SECONDS = 20;
const STALE_SENDING_SECONDS = 120;
const AUTO_WINDOW_MS = 24 * 60 * 60 * 1000;

const SUBJECT = 'Your TriosWorld Order Payment Was Successful!';

function money(value) {
  const n = Number(value);
  const safe = Number.isFinite(n) ? n : 0;
  return `Rs. ${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(safe))}`;
}

function istDateTime(iso) {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function customerEmailFor(order) {
  const candidates = [order?.customer_email, order?.shipping_address?.email];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const email = candidate.trim().slice(0, 254);
    return { value: validEmail(email) ? email : null, raw: email, valid: validEmail(email) };
  }
  return { value: null, raw: null, valid: false };
}

function recentlyPaid(order) {
  const paidAt = order?.paid_at ? new Date(order.paid_at).getTime() : NaN;
  return Number.isFinite(paidAt) && Date.now() - paidAt <= AUTO_WINDOW_MS;
}

function displayName(order) {
  return (
    order?.shipping_address?.fullName ||
    order?.customer_name ||
    'TriosWorld customer'
  );
}

/**
 * Claim the row for this attempt. Returns the row when this request won the
 * claim, or null when another attempt / a completed send already holds it.
 */
export async function claimAuto(sql, { order, email, receiptNumber, receiptPath }) {
  const rows = await sql.query(
    `insert into public.order_emails
       (order_id, order_number, customer_email, email_status, receipt_number,
        receipt_path, last_attempt_at, updated_at)
     values ($1, $2, $3, 'sending', $4, $5, now(), now())
     on conflict (order_id) do update
       set customer_email = excluded.customer_email,
           email_status = 'sending',
           receipt_number = excluded.receipt_number,
           receipt_path = excluded.receipt_path,
           last_attempt_at = now(),
           updated_at = now(),
           last_error = null
       where public.order_emails.retry_count < $6::int
         and (
           public.order_emails.email_status in ('pending', 'failed', 'no_email')
           or (
             public.order_emails.email_status = 'sending'
             and public.order_emails.last_attempt_at < now() - ($7::int * interval '1 second')
           )
         )
         and (
           public.order_emails.last_attempt_at is null
           or public.order_emails.last_attempt_at < now() - ($8::int * interval '1 second')
         )
     returning *`,
    [
      order.id,
      order.order_number,
      email,
      receiptNumber,
      receiptPath,
      AUTO_RETRY_LIMIT,
      STALE_SENDING_SECONDS,
      AUTO_RETRY_COOLDOWN_SECONDS,
    ],
  );
  return rows[0] ?? null;
}

export async function claimAdmin(sql, { order, email, receiptNumber, receiptPath }) {
  const rows = await sql.query(
    `insert into public.order_emails
       (order_id, order_number, customer_email, email_status, receipt_number,
        receipt_path, last_attempt_at, updated_at)
     values ($1, $2, $3, 'sending', $4, $5, now(), now())
     on conflict (order_id) do update
       set customer_email = excluded.customer_email,
           email_status = 'sending',
           receipt_number = excluded.receipt_number,
           receipt_path = excluded.receipt_path,
           last_attempt_at = now(),
           updated_at = now(),
           last_error = null
       where (
           public.order_emails.email_status <> 'sending'
           or public.order_emails.last_attempt_at < now() - ($6::int * interval '1 second')
         )
         and (
           public.order_emails.last_attempt_at is null
           or public.order_emails.last_attempt_at < now() - ($7::int * interval '1 second')
         )
     returning *`,
    [
      order.id,
      order.order_number,
      email,
      receiptNumber,
      receiptPath,
      STALE_SENDING_SECONDS,
      ADMIN_RESEND_COOLDOWN_SECONDS,
    ],
  );
  return rows[0] ?? null;
}

async function recordNoEmail(sql, order, rawEmail, receiptNumber, receiptPath) {
  await sql.query(
    `insert into public.order_emails
       (order_id, order_number, customer_email, email_status, receipt_number,
        receipt_path, last_error, updated_at)
     values ($1, $2, $3, 'no_email', $4, $5, $6, now())
     on conflict (order_id) do update
       set customer_email = excluded.customer_email,
           email_status = case
             when public.order_emails.email_status = 'sent' then 'sent'
             else 'no_email'
           end,
           receipt_number = excluded.receipt_number,
           receipt_path = excluded.receipt_path,
           last_error = excluded.last_error,
           updated_at = now()
       where public.order_emails.email_status <> 'sending'`,
    [
      order.id,
      order.order_number,
      rawEmail,
      receiptNumber,
      receiptPath,
      rawEmail ? 'Customer email is invalid.' : 'No customer email on this order.',
    ],
  );
}

async function markSent(sql, orderId, messageId, receiptPath) {
  const rows = await sql.query(
    `update public.order_emails
        set email_status = 'sent',
            resend_message_id = $2,
            receipt_path = $3,
            sent_at = now(),
            last_error = null,
            updated_at = now()
      where order_id = $1 and email_status = 'sending'
      returning sent_at`,
    [orderId, messageId, receiptPath],
  );
  return rows[0]?.sent_at ?? new Date().toISOString();
}

async function markFailed(sql, orderId, error) {
  await sql.query(
    `update public.order_emails
        set email_status = case
              when resend_message_id is not null then 'sent'
              else 'failed'
            end,
            last_error = $2,
            retry_count = retry_count + 1,
            updated_at = now()
      where order_id = $1 and email_status = 'sending'`,
    [orderId, String(error ?? 'Unknown email error').slice(0, 500)],
  );
}

async function logEmailEvent(sql, orderId, event, detail) {
  try {
    await sql.query(
      'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
      [orderId, event, JSON.stringify(detail ?? null)],
    );
  } catch {
    // The audit trail must never turn a successful send into a failure.
  }
}

function receiptAttachment(pdfBytes, orderNumber) {
  return {
    filename: `TriosWorld-Receipt-${String(orderNumber).replace(/[^A-Za-z0-9-]/g, '')}.pdf`,
    content: bytesToBase64(pdfBytes),
  };
}

function emailRows(order, receiptNumber) {
  const rows = [
    ['Order ID', order.order_number],
    ['Order date', istDateTime(order.created_at)],
    ['Payment date', istDateTime(order.paid_at)],
    ['Payment method', String(order.payment_method || 'upi').toUpperCase()],
    ['Payment provider', order.payment_provider || 'razorpay'],
    ['Razorpay payment ID', order.payment_id || order.payment_reference || '-'],
    ['Receipt number', receiptNumber],
  ];
  return rows
    .map(([label, value]) => `
      <tr>
        <td style="padding:7px 0;font-size:12px;color:#787878;vertical-align:top;width:43%;">${escapeHtml(label)}</td>
        <td style="padding:7px 0;font-size:12px;color:#171717;font-weight:600;text-align:right;word-break:break-all;">${escapeHtml(value)}</td>
      </tr>`)
    .join('');
}

function emailHtml(env, order, receiptNumber) {
  const base = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');
  const support = resendConfig(env).supportEmail;
  const name = escapeHtml(displayName(order));
  const items = Array.isArray(order.items) ? order.items : [];
  const itemRows = items
    .map((item) => `
      <tr>
        <td style="padding:11px 0;border-bottom:1px solid #ece9e3;font-size:13px;color:#171717;vertical-align:top;">
          <strong>${escapeHtml(item.name)}</strong><br>
          <span style="font-size:11px;color:#787878;">${escapeHtml(
            [item.color, item.size ? `Size ${item.size}` : ''].filter(Boolean).join(' / '),
          )}</span>
        </td>
        <td style="padding:11px 0;border-bottom:1px solid #ece9e3;font-size:13px;color:#171717;text-align:center;vertical-align:top;">${escapeHtml(item.qty)}</td>
        <td style="padding:11px 0;border-bottom:1px solid #ece9e3;font-size:13px;color:#171717;text-align:right;vertical-align:top;white-space:nowrap;">${money(item.lineTotal)}</td>
      </tr>`)
    .join('');

  const discountRow =
    Number(order.discount) > 0
      ? `<tr><td style="padding:4px 0;font-size:12px;color:#787878;">Discount</td><td style="padding:4px 0;font-size:12px;color:#171717;text-align:right;">- ${money(order.discount)}</td></tr>`
      : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background:#f7f5f0;font-family:Arial,Helvetica,sans-serif;color:#171717;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">Your payment of ${money(order.amount_paid ?? order.total)} for order ${escapeHtml(order.order_number)} is confirmed. Your PDF receipt is attached.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f5f0;padding:26px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;background:#ffffff;border:1px solid #e4e1da;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background:#171717;padding:26px 30px;">
              <img src="${base}/logo-ivory.png" alt="TriosWorld" width="132" style="display:block;border:0;max-width:132px;height:auto;">
            </td>
          </tr>
          <tr>
            <td style="padding:30px 30px 6px;">
              <p style="margin:0 0 8px;font-size:10px;letter-spacing:0.16em;text-transform:uppercase;color:#838383;">Payment confirmed</p>
              <h1 style="margin:0 0 14px;font-size:24px;line-height:1.3;font-weight:700;color:#171717;">Your TriosWorld order payment was successful!</h1>
              <p style="margin:0 0 12px;font-size:14px;line-height:1.7;">Hello ${name},</p>
              <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">Thank you for shopping with TriosWorld! We are happy to inform you that your payment has been successfully completed and your order is confirmed.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:0 30px;">
              <div style="background:#f3fbe7;border:1px solid #d9efb6;border-radius:10px;padding:15px 17px;">
                <p style="margin:0 0 5px;font-size:13px;font-weight:700;color:#171717;">Order ${escapeHtml(order.order_number)}</p>
                <p style="margin:0;font-size:13px;color:#3f4a2c;">Amount paid: <strong>${money(order.amount_paid ?? order.total)}</strong> &nbsp;|&nbsp; Payment status: <strong>SUCCESSFUL</strong></p>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 30px 0;">
              <h2 style="margin:0 0 8px;font-size:14px;font-weight:700;color:#171717;">Order details</h2>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #ece9e3;">
                ${emailRows(order, receiptNumber)}
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 30px 0;">
              <h2 style="margin:0 0 8px;font-size:14px;font-weight:700;color:#171717;">Items</h2>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #ece9e3;">
                <tr>
                  <td style="padding:8px 0 6px;font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#838383;">Item</td>
                  <td style="padding:8px 0 6px;font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#838383;text-align:center;">Qty</td>
                  <td style="padding:8px 0 6px;font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#838383;text-align:right;">Amount</td>
                </tr>
                ${itemRows}
              </table>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;">
                <tr><td style="padding:4px 0;font-size:12px;color:#787878;">Subtotal</td><td style="padding:4px 0;font-size:12px;color:#171717;text-align:right;">${money(order.subtotal)}</td></tr>
                <tr><td style="padding:4px 0;font-size:12px;color:#787878;">Shipping</td><td style="padding:4px 0;font-size:12px;color:#171717;text-align:right;">${Number(order.shipping) > 0 ? money(order.shipping) : 'Free'}</td></tr>
                ${discountRow}
                <tr><td style="padding:8px 0 4px;font-size:13px;font-weight:700;color:#171717;border-top:1px solid #ece9e3;">Order total</td><td style="padding:8px 0 4px;font-size:13px;font-weight:700;color:#171717;text-align:right;border-top:1px solid #ece9e3;">${money(order.total)}</td></tr>
                <tr><td style="padding:4px 0;font-size:13px;font-weight:700;color:#171717;">Amount paid</td><td style="padding:4px 0;font-size:13px;font-weight:700;color:#171717;text-align:right;">${money(order.amount_paid ?? order.total)}</td></tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 30px 30px;">
              <p style="margin:0 0 10px;font-size:13px;line-height:1.7;">Your PDF payment receipt is attached to this email. Keep it for your records.</p>
              <p style="margin:0;font-size:13px;line-height:1.7;">Thank you for choosing TriosWorld.</p>
            </td>
          </tr>
          <tr>
            <td style="background:#171717;padding:22px 30px;font-size:12px;line-height:1.8;color:#d6d3cc;">
              <p style="margin:0 0 4px;color:#ffffff;font-weight:700;">TriosWorld</p>
              <p style="margin:0;">For assistance: <a href="mailto:${escapeHtml(support)}" style="color:#cfff7a;text-decoration:none;">${escapeHtml(support)}</a></p>
              <p style="margin:0;">Website: <a href="${base}" style="color:#cfff7a;text-decoration:none;">${base.replace(/^https?:\/\//, '')}</a></p>
            </td>
          </tr>
        </table>
        <p style="max-width:620px;margin:14px auto 0;font-size:10px;line-height:1.6;color:#8a8a8a;text-align:center;">
          You received this email because a payment for this order was verified on our server. If this was not you, please contact ${escapeHtml(support)}.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function emailText(env, order, receiptNumber) {  const base = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');
  const support = resendConfig(env).supportEmail;
  const items = Array.isArray(order.items) ? order.items : [];
  const lines = items.map(
    (item) =>
      `- ${item.name}${item.color ? ` / ${item.color}` : ''}${item.size ? ` / Size ${item.size}` : ''} x ${item.qty}: ${money(item.lineTotal)}`,
  );
  return [
    `Hello ${displayName(order)},`,
    '',
    'Thank you for shopping with TriosWorld!',
    'We are happy to inform you that your payment has been successfully completed.',
    'Your order is confirmed.',
    '',
    'ORDER DETAILS',
    `Order ID: ${order.order_number}`,
    `Customer: ${displayName(order)}`,
    `Order date: ${istDateTime(order.created_at)}`,
    `Payment date: ${istDateTime(order.paid_at)}`,
    `Payment method: ${String(order.payment_method || 'upi').toUpperCase()}`,
    `Payment status: SUCCESSFUL`,
    `Razorpay payment ID: ${order.payment_id || order.payment_reference || '-'}`,
    `Receipt number: ${receiptNumber}`,
    '',
    'ITEMS',
    ...lines,
    '',
    `Subtotal: ${money(order.subtotal)}`,
    `Shipping: ${Number(order.shipping) > 0 ? money(order.shipping) : 'Free'}`,
    ...(Number(order.discount) > 0 ? [`Discount: - ${money(order.discount)}`] : []),
    `Order total: ${money(order.total)}`,
    `Amount paid: ${money(order.amount_paid ?? order.total)}`,
    '',
    'Your PDF payment receipt is attached to this email.',
    '',
    'Thank you for choosing TriosWorld.',
    '',
    `For assistance: ${support}`,
    `Website: ${base}`,
  ].join('\n');
}

/**
 * Build the exact subject/HTML/text that `sendOrderConfirmation` will send.
 * Exported so the local test can render a real order without contacting Resend.
 */
export function buildConfirmationEmail(env, order, receiptNumber) {
  return {
    subject: SUBJECT,
    html: emailHtml(env, order, receiptNumber),
    text: emailText(env, order, receiptNumber),
  };
}

/**
 * Send (or safely retry) the confirmation for one order.
 *
 * Options:
 *   mode        'auto' (payment transition) or 'admin' (explicit resend)
 *   adminEmail  operator email, recorded on the order trail
 */
export async function sendOrderConfirmation(env, sql, orderId, options = {}) {
  const mode = options.mode === 'admin' ? 'admin' : 'auto';
  const rows = await sql.query('select * from public.orders where id = $1 limit 1', [orderId]);
  const order = rows[0];
  if (!order) return { ok: false, reason: 'order_not_found' };
  if (order.payment_status !== 'paid') return { ok: false, reason: 'not_paid' };

  const email = customerEmailFor(order);
  const receiptNumber = receiptNumberFor(order.order_number);
  const receiptPath = receiptPathFor(order.order_number);

  if (!email.valid) {
    await recordNoEmail(sql, order, email.raw, receiptNumber, receiptPath);
    return { ok: false, reason: 'no_email' };
  }

  // An automatic attempt must not resurrect a months-old paid order just
  // because its tracking page was opened again. Admin resends are explicit.
  const existing = (
    await sql.query('select * from public.order_emails where order_id = $1 limit 1', [order.id])
  )[0];
  if (mode === 'auto' && !existing && !recentlyPaid(order)) {
    return { ok: false, reason: 'stale_order' };
  }

  const claim = mode === 'admin'
    ? await claimAdmin(sql, { order, email: email.value, receiptNumber, receiptPath })
    : await claimAuto(sql, { order, email: email.value, receiptNumber, receiptPath });

  if (!claim) {
    const current = (
      await sql.query(
        'select email_status, sent_at, retry_count, last_attempt_at from public.order_emails where order_id = $1 limit 1',
        [order.id],
      )
    )[0];
    if (current?.email_status === 'sent') {
      return { ok: false, reason: 'already_sent', sentAt: current.sent_at };
    }
    if (current?.email_status === 'sending') {
      return { ok: false, reason: 'busy' };
    }
    if (mode === 'auto' && current?.email_status === 'failed' && current.retry_count >= AUTO_RETRY_LIMIT) {
      return { ok: false, reason: 'retry_limit' };
    }
    return { ok: false, reason: 'cooldown' };
  }

  if (!resendConfigured(env)) {
    const message = 'Resend is not configured (RESEND_API_KEY / RESEND_FROM_EMAIL).';
    await markFailed(sql, order.id, message);
    await logEmailEvent(sql, order.id, 'confirmation_email_failed', {
      reason: 'not_configured',
      mode,
    });
    return { ok: false, reason: 'not_configured' };
  }

  let pdfBytes;
  try {
    pdfBytes = await generateReceiptPdf(env, order);
  } catch (error) {
    const message = `PDF generation failed: ${sanitizeMailError(error)}`;
    await markFailed(sql, order.id, message);
    await logEmailEvent(sql, order.id, 'confirmation_email_failed', {
      reason: 'pdf_failed',
      mode,
    });
    console.error('[order-email] PDF generation failed', { order: order.order_number, error: sanitizeMailError(error) });
    return { ok: false, reason: 'pdf_failed' };
  }

  let emailContent;
  try {
    emailContent = buildConfirmationEmail(env, order, receiptNumber);
  } catch (error) {
    const message = `Email template failed: ${sanitizeMailError(error)}`;
    await markFailed(sql, order.id, message);
    await logEmailEvent(sql, order.id, 'confirmation_email_failed', { reason: 'template_failed', mode });
    return { ok: false, reason: 'template_failed' };
  }

  const sent = await sendResendEmail(env, {
    to: email.value,
    subject: emailContent.subject,
    html: emailContent.html,
    text: emailContent.text,
    attachments: [receiptAttachment(pdfBytes, order.order_number)],
  });

  if (!sent.ok) {
    await markFailed(sql, order.id, sent.error);
    await logEmailEvent(sql, order.id, 'confirmation_email_failed', {
      reason: 'resend_failed',
      status: sent.status,
      mode,
    });
    console.error('[order-email] Resend rejected the message', {
      order: order.order_number,
      to: maskEmail(email.value),
      status: sent.status,
      error: sanitizeMailError(sent.error),
    });
    return { ok: false, reason: 'send_failed', error: sanitizeMailError(sent.error) };
  }

  const sentAt = await markSent(sql, order.id, sent.id, receiptPath);
  await logEmailEvent(sql, order.id, 'confirmation_email_sent', {
    message_id: sent.id,
    receipt: receiptNumber,
    mode,
    ...(mode === 'admin' && options.adminEmail ? { by: options.adminEmail } : {}),
  });

  return {
    ok: true,
    messageId: sent.id,
    receiptNumber,
    sentAt,
    to: maskEmail(email.value),
  };
}

/**
 * Fire-and-forget wrapper for payment handlers. `waitUntil` keeps the Worker
 * alive after the webhook response without making Razorpay wait for email + PDF.
 */
export function queueOrderConfirmation(env, sql, orderId, exec) {
  const task = sendOrderConfirmation(env, sql, orderId, { mode: 'auto' }).catch((error) => {
    console.error('[order-email] unexpected failure', { error: sanitizeMailError(error) });
  });
  if (exec && typeof exec.waitUntil === 'function') {
    exec.waitUntil(task);
    return;
  }
  return task;
}
