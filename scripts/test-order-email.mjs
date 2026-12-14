/**
 * Local, no-send verification for the Resend order-email feature.
 *
 *   node scripts/test-order-email.mjs
 *
 * What it proves without contacting Resend or emailing a customer:
 *   - the A4 PDF renders from a real paid order (the latest one in Neon);
 *   - the branded HTML/text email renders with the right subject and order data;
 *   - email validation + missing/invalid address handling;
 *   - Resend success, API rejection, network failure and missing-key paths;
 *   - the database claim blocks a duplicate webhook, an auto resend after
 *     `sent`, and an admin double-click, while allowing a deliberate resend
 *     after the cooldown.
 *
 * The database checks run inside a transaction that is always rolled back, so
 * no order or email ledger row is changed. Only `local/data/test-receipt.pdf`
 * is written (ignored by git).
 */
import fs from 'node:fs';
import pg from 'pg';
import { PDFDocument } from 'pdf-lib';
import {
  buildConfirmationEmail,
  claimAdmin,
  claimAuto,
  customerEmailFor,
} from '../worker/orderEmail.mjs';
import { generateReceiptPdf, receiptNumberFor, receiptPathFor } from '../worker/receiptPdf.mjs';
import {
  bytesToBase64,
  maskEmail,
  sanitizeMailError,
  sendResendEmail,
  validEmail,
} from '../worker/resend.mjs';

let failures = 0;

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function equal(name, actual, expected) {
  check(name, actual === expected, `got ${JSON.stringify(actual)}`);
}

const envText = fs.readFileSync('.env.production.neon.local', 'utf8');
const line = envText.split(/\r?\n/).find((row) => row.startsWith('DATABASE_URL='));
if (!line) throw new Error('DATABASE_URL not found in .env.production.neon.local');
const connectionString = line.slice('DATABASE_URL='.length).trim().replace(/^"|"$/g, '');
const parsedUrl = new URL(connectionString);
parsedUrl.searchParams.delete('sslmode');
const cleanConnectionString = parsedUrl.toString();

const logoTemplate = fs.readFileSync('public/logo.png');
const env = {
  PUBLIC_URL: 'https://www.triosworld.in',
  RESEND_FROM_EMAIL: 'support@triosworld.in',
  RESEND_FROM_NAME: 'TriosWorld',
  ASSETS: {
    fetch: async () => new Response(logoTemplate, { status: 200 }),
  },
};

const client = new pg.Client({ connectionString: cleanConnectionString, ssl: { rejectUnauthorized: false } });
await client.connect();

try {
  const orderRows = await client.query(
    `select * from public.orders
      where payment_status = 'paid'
      order by paid_at desc nulls last
      limit 1`,
  );
  const order = orderRows.rows[0];
  if (!order) throw new Error('No paid order found to test with.');

  // ── PDF ────────────────────────────────────────────────────────────────
  const pdfBytes = await generateReceiptPdf(env, order);
  const header = Buffer.from(pdfBytes.subarray(0, 5)).toString('latin1');
  equal('PDF has a PDF header', header, '%PDF-');
  check('PDF is a sensible size', pdfBytes.length > 8_000, `${pdfBytes.length} bytes`);

  const pdfDoc = await PDFDocument.load(pdfBytes);
  check('PDF has at least one A4 page', pdfDoc.getPageCount() >= 1);
  const pageSize = pdfDoc.getPage(0).getSize();
  check(
    'PDF page is A4',
    Math.abs(pageSize.width - 595.28) < 0.5 && Math.abs(pageSize.height - 841.89) < 0.5,
    `${pageSize.width} x ${pageSize.height}`,
  );

  fs.mkdirSync('local/data', { recursive: true });
  fs.writeFileSync('local/data/test-receipt.pdf', pdfBytes);

  const receiptNumber = receiptNumberFor(order.order_number);
  check('Receipt number is derived from the order', receiptNumber.startsWith('TWR-'));
  check('Receipt reference is stable', receiptPathFor(order.order_number) === `receipts/${order.order_number}.pdf`);

  // ── email body ─────────────────────────────────────────────────────────
  const mail = buildConfirmationEmail(env, order, receiptNumber);
  equal('Subject is exact', mail.subject, 'Your TriosWorld Order Payment Was Successful!');
  check('HTML includes the order number', mail.html.includes(order.order_number));
  check('HTML shows SUCCESSFUL payment', mail.html.includes('SUCCESSFUL'));
  check('HTML mentions the attached receipt', mail.html.includes('PDF payment receipt is attached'));
  check('HTML footer has support email', mail.html.includes('support@triosworld.in'));
  check('HTML footer has the website', mail.html.includes('www.triosworld.in'));
  check('Text version lists order details', mail.text.includes('ORDER DETAILS'));
  check('Text version lists amount paid', mail.text.includes('Amount paid:'));
  fs.writeFileSync('local/data/test-email.html', mail.html);

  // ── email validation ───────────────────────────────────────────────────
  const validCases = [
    ['support@triosworld.in', true],
    ['a@b.co', true],
    ['bad', false],
    ['a@b', false],
    ['a b@c.com', false],
    ['a..b@c.com', false],
    ['', false],
  ];
  validCases.forEach(([value, expected]) => {
    equal(`validEmail(${JSON.stringify(value)})`, validEmail(value), expected);
  });

  equal('customer_email is preferred', customerEmailFor({ customer_email: 'a@b.co', shipping_address: {} }).value, 'a@b.co');
  equal(
    'shipping address email is the fallback',
    customerEmailFor({ customer_email: null, shipping_address: { email: 'x@y.com' } }).value,
    'x@y.com',
  );
  check('invalid email is rejected', customerEmailFor({ customer_email: 'bad' }).valid === false);
  check('missing email is rejected', customerEmailFor({}).valid === false);

  // ── Resend client (no real network) ────────────────────────────────────
  const fakeMessage = { to: 'qa@example.com', subject: 'Test', html: '<p>Test</p>', text: 'Test' };
  const realFetch = globalThis.fetch;
  try {
    const notConfigured = await sendResendEmail({}, fakeMessage);
    check('missing key is reported', !notConfigured.ok && /not configured/i.test(notConfigured.error));

    const invalidRecipient = await sendResendEmail(
      { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'support@triosworld.in' },
      { ...fakeMessage, to: 'not-an-email' },
    );
    check('invalid recipient is rejected before fetch', !invalidRecipient.ok && /Recipient email/i.test(invalidRecipient.error));

    globalThis.fetch = async () => new Response(
      JSON.stringify({ message: 'Invalid API key re_abcdefgh12345678' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
    const rejected = await sendResendEmail(
      { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'support@triosworld.in' },
      fakeMessage,
    );
    check('Resend rejection is returned', !rejected.ok && rejected.status === 401);
    check('API key is stripped from the error', !rejected.error.includes('re_abcdefgh12345678'));

    globalThis.fetch = async () => new Response(
      JSON.stringify({ id: 'msg_test_123' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    const accepted = await sendResendEmail(
      { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'support@triosworld.in' },
      fakeMessage,
    );
    check('Resend success returns its message id', accepted.ok && accepted.id === 'msg_test_123');

    globalThis.fetch = async () => { throw new Error('network down'); };
    const offline = await sendResendEmail(
      { RESEND_API_KEY: 're_test_key', RESEND_FROM_EMAIL: 'support@triosworld.in' },
      fakeMessage,
    );
    equal('network failure is safe', offline.error, 'Could not reach Resend.');
  } finally {
    globalThis.fetch = realFetch;
  }

  check('maskEmail hides the local part', !maskEmail('customer@example.com').includes('customer'));
  check('sanitizeMailError strips bearer tokens', !sanitizeMailError(new Error('Bearer re_abcdefgh1234')).includes('re_abcdefgh1234'));
  equal('base64 helper', bytesToBase64(new Uint8Array([104, 105])), 'aGk=');

  // ── duplicate prevention against the real schema (rolled back) ─────────
  const adapter = {
    query: async (text, params) => (await client.query(text, params)).rows,
  };
  const args = {
    order,
    email: 'qa+receipt@triosworld.in',
    receiptNumber,
    receiptPath: receiptPathFor(order.order_number),
  };

  await client.query('begin');
  try {
    await client.query('delete from public.order_emails where order_id = $1', [order.id]);
    const first = await claimAuto(adapter, args);
    check('first automatic claim wins', Boolean(first) && first.email_status === 'sending');

    const duplicate = await claimAuto(adapter, args);
    check('immediate duplicate webhook claim is blocked', !duplicate);

    await client.query(
      `update public.order_emails
          set email_status = 'sent', resend_message_id = 'msg_test_123', sent_at = now()
        where order_id = $1`,
      [order.id],
    );
    const afterSent = await claimAuto(adapter, args);
    check('a sent order is never auto-sent twice', !afterSent);

    const adminDoubleClick = await claimAdmin(adapter, args);
    check('admin double-click inside the cooldown is blocked', !adminDoubleClick);

    await client.query(
      `update public.order_emails
          set last_attempt_at = now() - interval '30 seconds'
        where order_id = $1`,
      [order.id],
    );
    const adminLater = await claimAdmin(adapter, args);
    check('admin resend after the cooldown is allowed', Boolean(adminLater) && adminLater.email_status === 'sending');
  } finally {
    await client.query('rollback');
  }

  // A malformed order must throw before anything is sent; the email job catches
  // this and records `pdf_failed` instead of marking the email sent.
  const brokenOrder = {
    ...order,
    get items() {
      throw new Error('simulated bad order data');
    },
  };
  let pdfThrew = false;
  try {
    await generateReceiptPdf(env, brokenOrder);
  } catch {
    pdfThrew = true;
  }
  check('PDF failure is throwable and catchable', pdfThrew);

  console.log(`\nTest order: ${order.order_number}`);
  console.log(`Sample receipt: local/data/test-receipt.pdf (${pdfBytes.length} bytes)`);
  console.log(`Result: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
} finally {
  await client.end();
}

if (failures > 0) process.exitCode = 1;
