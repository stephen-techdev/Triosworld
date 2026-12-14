/**
 * Server-side A4 payment receipt (PDF) for TriosWorld.
 *
 * Generated in the Worker with `pdf-lib` — the browser's jsPDF is not available
 * on the server. The logo is read from the Worker's own static assets so the
 * receipt never depends on an external host being reachable.
 *
 * Currency is printed as "Rs." because PDF's built-in Helvetica uses WinAnsi
 * encoding, which has no rupee glyph — the same choice the browser receipt
 * makes. Every string is passed through `pdfSafe` before it is measured, so an
 * unusual product name can never crash a receipt.
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const A4_W = 595.28;
const A4_H = 841.89;
const M = 46;
const CONTENT_W = A4_W - M * 2;

const INK = rgb(0.09, 0.09, 0.09);
const MUTED = rgb(0.43, 0.43, 0.43);
const LINE = rgb(0.86, 0.85, 0.82);
const STONE = rgb(0.96, 0.95, 0.93);
const LIME = rgb(0.9, 1, 0.74);
const WHITE = rgb(1, 1, 1);

export function receiptNumberFor(orderNumber) {
  return `TWR-${String(orderNumber ?? '').replace(/^TW-/i, '').replace(/[^A-Za-z0-9-]/g, '')}`;
}

export function receiptPathFor(orderNumber) {
  return `receipts/${String(orderNumber ?? '').replace(/[^A-Za-z0-9-]/g, '')}.pdf`;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function inr(value) {
  return `Rs. ${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(number(value)))}`;
}

function dateText(iso) {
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

/**
 * Helvetica can only encode WinAnsi. Map the common typographic characters and
 * drop anything else rather than letting a single emoji break the whole PDF.
 */
function pdfSafe(value) {
  return String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrap(font, value, size, maxWidth, maxLines = 4) {
  const words = pdfSafe(value).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) {
      lines.push(line);
      line = '';
    }
    if (font.widthOfTextAtSize(word, size) <= maxWidth) {
      line = word;
      continue;
    }
    // A single long token (order reference, email): hard-break it.
    let rest = word;
    while (rest && font.widthOfTextAtSize(rest, size) > maxWidth) {
      let cut = rest.length;
      while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line) lines.push(line);
  if (!lines.length) lines.push('');
  return lines.slice(0, maxLines);
}

function fit(font, value, size, maxWidth) {
  let text = pdfSafe(value);
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
  while (text.length > 1 && font.widthOfTextAtSize(`${text}...`, size) > maxWidth) {
    text = text.slice(0, -1);
  }
  return `${text}...`;
}

async function loadLogo(env) {
  try {
    if (!env?.ASSETS || typeof env.ASSETS.fetch !== 'function') return null;
    const base = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');
    const res = await env.ASSETS.fetch(new Request(`${base}/logo.png`));
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Build the receipt PDF for a paid order. Throws if pdf-lib itself cannot
 * create the document; callers record that against the email row.
 */
export async function generateReceiptPdf(env, order) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const receiptNumber = receiptNumberFor(order.order_number);
  const title = `TriosWorld receipt ${receiptNumber}`;
  pdf.setTitle(title);
  pdf.setAuthor('TriosWorld');
  pdf.setSubject(`Payment receipt for order ${pdfSafe(order.order_number)}`);
  pdf.setCreator('TriosWorld worker');
  pdf.setProducer('TriosWorld');
  pdf.setCreationDate(new Date());

  const logoBytes = await loadLogo(env);
  const logo = logoBytes ? await pdf.embedPng(logoBytes).catch(() => null) : null;

  const customer = order.shipping_address ?? {};
  const customerName = pdfSafe(
    customer.fullName || order.customer_name || 'TriosWorld customer',
  );
  const customerMobile = pdfSafe(customer.mobile || order.customer_mobile || '');
  const customerEmail = pdfSafe(customer.email || order.customer_email || '');
  const lines = Array.isArray(order.items) ? order.items : [];
  const addressLines = [
    customer.address,
    [customer.city, customer.state, customer.pincode].filter(Boolean).join(', '),
  ].flatMap(value => wrap(font, value, 8.5, 232, 2));

  let page = pdf.addPage([A4_W, A4_H]);
  let y = 0; // baseline, measured from the top of the page

  const draw = (text, x, top, opts = {}) => {
    const size = opts.size ?? 9;
    const fontRef = opts.bold ? bold : font;
    const value = opts.fit === false ? pdfSafe(text) : fit(fontRef, text, size, opts.maxWidth ?? 300);
    page.drawText(value, {
      x,
      y: A4_H - top,
      size,
      font: fontRef,
      color: opts.color ?? INK,
    });
  };

  const right = (text, rightEdge, top, opts = {}) => {
    const size = opts.size ?? 9;
    const fontRef = opts.bold ? bold : font;
    const value = opts.fit === false ? pdfSafe(text) : fit(fontRef, text, size, opts.maxWidth ?? 260);
    page.drawText(value, {
      x: rightEdge - fontRef.widthOfTextAtSize(value, size),
      y: A4_H - top,
      size,
      font: fontRef,
      color: opts.color ?? INK,
    });
  };

  const rule = (top, color = LINE) => {
    page.drawLine({
      start: { x: M, y: A4_H - top },
      end: { x: A4_W - M, y: A4_H - top },
      thickness: 0.7,
      color,
    });
  };

  const header = () => {
    if (logo) {
      const width = 96;
      const height = (width * logo.height) / logo.width;
      page.drawImage(logo, { x: M, y: A4_H - 46 - height, width, height });
    }
    draw('TRIOSWORLD', M, 126, { bold: true, size: 13 });
    draw('www.triosworld.in', M, 139, { size: 8, color: MUTED });
    draw('support@triosworld.in', M, 150, { size: 8, color: MUTED });

    right('PAYMENT RECEIPT', A4_W - M, 60, { bold: true, size: 19, maxWidth: 280 });
    right('Server-verified order payment', A4_W - M, 77, { size: 8.5, color: MUTED, maxWidth: 280 });

    const badgeW = 100;
    const badgeH = 22;
    const badgeX = A4_W - M - badgeW;
    const badgeTop = 90;
    page.drawRectangle({
      x: badgeX,
      y: A4_H - badgeTop - badgeH,
      width: badgeW,
      height: badgeH,
      color: LIME,
      borderColor: rgb(0.72, 0.87, 0.45),
      borderWidth: 0.6,
    });
    const badgeText = 'PAYMENT SUCCESSFUL';
    const badgeSize = 7.4;
    page.drawText(badgeText, {
      x: badgeX + (badgeW - bold.widthOfTextAtSize(badgeText, badgeSize)) / 2,
      y: A4_H - badgeTop - 14.5,
      size: badgeSize,
      font: bold,
      color: INK,
    });
    rule(166);
  };

  const continuationHeader = () => {
    rule(38);
    draw('TRIOSWORLD', M, 58, { bold: true, size: 9 });
    right(`${receiptNumber} - continued`, A4_W - M, 58, { size: 8.5, color: MUTED, maxWidth: 260 });
    rule(66);
  };

  const tableHeader = (top) => {
    page.drawRectangle({
      x: M,
      y: A4_H - top - 21,
      width: CONTENT_W,
      height: 21,
      color: STONE,
    });
    draw('ITEM', M + 6, top + 14, { bold: true, size: 7.6, color: MUTED });
    right('QTY', 402, top + 14, { bold: true, size: 7.6, color: MUTED });
    right('UNIT PRICE', 482, top + 14, { bold: true, size: 7.6, color: MUTED });
    right('AMOUNT', A4_W - M - 6, top + 14, { bold: true, size: 7.6, color: MUTED });
  };

  const newPage = (withTable) => {
    page = pdf.addPage([A4_W, A4_H]);
    continuationHeader();
    if (withTable) {
      tableHeader(80);
      y = 120;
    } else {
      y = 90;
    }
  };

  const ensure = (needed, withTable = false) => {
    if (y + needed > A4_H - 88) newPage(withTable);
  };

  header();

  // ── receipt / order meta ────────────────────────────────────────────────
  const metaTop = 192;
  const meta = [
    ['RECEIPT NUMBER', receiptNumber],
    ['ORDER ID', `#${pdfSafe(order.order_number)}`],
    ['ORDER DATE', dateText(order.created_at)],
    ['PAYMENT DATE', dateText(order.paid_at)],
  ];
  meta.forEach(([label, value], index) => {
    const x = M + index * 126;
    draw(label, x, metaTop, { size: 7, color: MUTED });
    draw(value, x, metaTop + 13, { bold: true, size: 9.2, maxWidth: 118 });
  });

  // ── customer + payment summary ──────────────────────────────────────────
  const blockTop = 238;
  page.drawRectangle({
    x: M,
    y: A4_H - blockTop - 118,
    width: CONTENT_W,
    height: 118,
    color: STONE,
  });

  draw('CUSTOMER', M + 10, blockTop + 12, { bold: true, size: 7, color: MUTED });
  draw(customerName, M + 10, blockTop + 28, { bold: true, size: 10.5, maxWidth: 230 });
  let infoTop = blockTop + 42;
  if (customerMobile) {
    draw(customerMobile, M + 10, infoTop, { size: 8.5, maxWidth: 230 });
    infoTop += 11;
  }
  if (customerEmail) {
    draw(customerEmail, M + 10, infoTop, { size: 8.5, maxWidth: 230, color: MUTED });
    infoTop += 11;
  }

  draw('DELIVERY ADDRESS', M + 10, blockTop + 64, { bold: true, size: 7, color: MUTED });
  addressLines.slice(0, 4).forEach((line, index) => {
    draw(line, M + 10, blockTop + 78 + index * 10, { size: 8.3, maxWidth: 232, color: MUTED });
  });

  const payX = M + 270;
  draw('PAYMENT', payX, blockTop + 12, { bold: true, size: 7, color: MUTED });
  const paymentRows = [
    ['Status', 'SUCCESSFUL'],
    ['Method', String(order.payment_method || 'upi').toUpperCase()],
    ['Provider', order.payment_provider || 'razorpay'],
    ['Razorpay payment ID', order.payment_id || order.payment_reference || '-'],
    ['Amount paid', inr(order.amount_paid ?? order.total)],
  ];
  let payTop = blockTop + 28;
  paymentRows.forEach(([label, value]) => {
    draw(label, payX, payTop, { size: 7.5, color: MUTED });
    right(value, A4_W - M - 10, payTop, {
      size: label === 'Razorpay payment ID' ? 7.4 : 8.5,
      bold: label === 'Status',
      maxWidth: 138,
    });
    payTop += 13.5;
  });

  // ── item table ──────────────────────────────────────────────────────────
  y = 372;
  tableHeader(360);
  y = 393;

  lines.forEach((item, index) => {
    const nameLines = wrap(font, item.name, 9, 250, 2);
    const variant = wrap(
      font,
      [item.color, item.size ? `Size ${item.size}` : ''].filter(Boolean).join('  /  '),
      7.6,
      250,
      1,
    )[0];
    const rowHeight = Math.max(22, nameLines.length * 11 + (variant ? 12 : 4) + 8);
    ensure(rowHeight + 2, true);

    if (index > 0) rule(y - 12, rgb(0.92, 0.91, 0.89));
    nameLines.forEach((line, lineIndex) => {
      draw(line, M + 6, y + lineIndex * 11, { size: 9, maxWidth: 250 });
    });
    if (variant) {
      draw(variant, M + 6, y + nameLines.length * 11 + 2, { size: 7.6, color: MUTED, maxWidth: 250 });
    }
    right(String(number(item.qty)), 402, y, { size: 9, maxWidth: 50 });
    right(inr(item.unitPrice), 482, y, { size: 9, maxWidth: 76 });
    right(inr(item.lineTotal ?? number(item.unitPrice) * number(item.qty)), A4_W - M - 6, y, {
      size: 9,
      maxWidth: 70,
    });
    y += rowHeight;
  });

  // ── totals ──────────────────────────────────────────────────────────────
  ensure(112);
  rule(y - 4);
  let totalTop = y + 12;
  const totalRow = (label, value, opts = {}) => {
    const size = opts.size ?? 9;
    draw(label, A4_W - M - 190, totalTop, {
      size,
      bold: Boolean(opts.bold),
      color: opts.color ?? INK,
      maxWidth: 110,
    });
    right(value, A4_W - M - 6, totalTop, {
      size,
      bold: Boolean(opts.bold),
      color: opts.color ?? INK,
      maxWidth: 125,
    });
    totalTop += opts.gap ?? 14;
  };

  totalRow('Subtotal', inr(order.subtotal));
  totalRow('Shipping', number(order.shipping) > 0 ? inr(order.shipping) : 'Free');
  if (number(order.discount) > 0) totalRow('Discount', `- ${inr(order.discount)}`);
  totalRow('Order total', inr(order.total), { bold: true, gap: 18 });
  const paid = number(order.amount_paid ?? order.total);
  const paidBoxTop = totalTop + 4;
  page.drawRectangle({
    x: A4_W - M - 206,
    y: A4_H - paidBoxTop - 25,
    width: 200,
    height: 25,
    color: LIME,
  });
  const paidBaseline = paidBoxTop + 17;
  draw('AMOUNT PAID', A4_W - M - 190, paidBaseline, { size: 10.5, bold: true, maxWidth: 110 });
  right(inr(paid), A4_W - M - 6, paidBaseline, { size: 10.5, bold: true, maxWidth: 125 });
  totalTop = paidBoxTop + 33;

  // ── closing note ────────────────────────────────────────────────────────
  totalTop += 10;
  draw('Thank you for choosing TriosWorld.', M, totalTop, { bold: true, size: 10 });
  draw(
    `This receipt confirms a successful payment of ${inr(paid)} for order ${pdfSafe(order.order_number)}.`,
    M,
    totalTop + 14,
    { size: 8.3, color: MUTED, maxWidth: CONTENT_W },
  );
  draw(
    'A copy of this receipt was attached to the order confirmation email.',
    M,
    totalTop + 26,
    { size: 8.3, color: MUTED, maxWidth: CONTENT_W },
  );

  // ── footer on every page ────────────────────────────────────────────────
  const pages = pdf.getPages();
  pages.forEach((item, index) => {
    item.drawLine({
      start: { x: M, y: 62 },
      end: { x: A4_W - M, y: 62 },
      thickness: 0.6,
      color: LINE,
    });
    item.drawText('Thank you for choosing TriosWorld.', {
      x: M,
      y: 52,
      size: 8.5,
      font: bold,
      color: INK,
    });
    item.drawText('Support: support@triosworld.in   |   www.triosworld.in', {
      x: M,
      y: 40,
      size: 7.8,
      font,
      color: MUTED,
    });
    item.drawText('Computer-generated payment receipt. No signature required.', {
      x: M,
      y: 29,
      size: 7.2,
      font,
      color: MUTED,
    });
    const pageLabel = `Page ${index + 1} of ${pages.length}`;
    item.drawText(pageLabel, {
      x: A4_W - M - font.widthOfTextAtSize(pageLabel, 7.2),
      y: 40,
      size: 7.2,
      font,
      color: MUTED,
    });
  });

  return new Uint8Array(await pdf.save());
}
