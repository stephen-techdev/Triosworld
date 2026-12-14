/**
 * TriosWorld payments for the Cloudflare Worker.
 *
 * Port of supabase/functions/trios-pay/index.ts to raw SQL (Neon).
 *
 *   POST /create       create the order + Razorpay order (server-priced)
 *   GET  /status       server-verified payment status for polling
 *   GET  /track        public order tracking by order number
 *   POST /webhook      signature-verified Razorpay callback
 *   POST /demo-settle  settlement when PAYMENT_DEMO_MODE=true
 *   GET  /receipt      full receipt for paid orders
 *
 * A confirmation email + PDF receipt is queued only when `markPaid` reports a
 * real transition to `paid` (or when a paid order is re-checked and has no sent
 * ledger row yet). Repeat webhooks, failed, pending, expired and refunded
 * payments can never reach Resend.
 */
import { queueOrderConfirmation } from './orderEmail.mjs';

const PAYMENT_WINDOW_MINUTES = 15;
const DEFAULT_FREE_SHIPPING_OVER = 0;
const DEFAULT_FLAT_SHIPPING = 0;

const TRACK_WINDOW_MS = 60_000;
const TRACK_MAX_PER_WINDOW = 12;
const trackHits = new Map();

class PayloadError extends Error {}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function config(env) {
  const keyId = String(env.RAZORPAY_KEY_ID ?? '');
  const keySecret = String(env.RAZORPAY_KEY_SECRET ?? '');
  return {
    keyId,
    keySecret,
    webhookSecret: String(env.RAZORPAY_WEBHOOK_SECRET ?? ''),
    upiVpa: String(env.UPI_VPA ?? ''),
    upiPayeeName: String(env.UPI_PAYEE_NAME ?? 'TriosWorld'),
    configured: Boolean(keyId && keySecret),
    demoMode: String(env.PAYMENT_DEMO_MODE ?? '') === 'true',
    checkoutOrigin: String(env.CHECKOUT_ORIGIN ?? 'https://www.triosworld.in'),
    upiIntentEnabled: String(env.RAZORPAY_UPI_INTENT_ENABLED ?? '') === 'true',
  };
}

function randomHex(bytes = 16) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeOrderNumber() {
  const a = new Uint8Array(3);
  crypto.getRandomValues(a);
  const n = (a[0] << 16) | (a[1] << 8) | a[2];
  return `TW-${(n % 900000) + 100000}`;
}

function cleanMobile(m) {
  return String(m ?? '').replace(/\D/g, '').slice(-10);
}

function isBlank(v) {
  return typeof v !== 'string' || v.trim().length === 0;
}

// ── pricing ────────────────────────────────────────────────────────────────

function gstForLine(unitPrice, lineTotal) {
  const rate = unitPrice <= 1000 ? 0.05 : 0.12;
  const tax = Math.round((lineTotal * rate) / (1 + rate));
  const cgst = Math.round(tax / 2);
  return { rate, tax, cgst, sgst: tax - cgst };
}

function totalsFor(lines, shipping) {
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const shippingAmount =
    subtotal <= 0 || shipping.freeShippingOver <= 0 || subtotal >= shipping.freeShippingOver
      ? 0
      : shipping.flatShipping;
  const total = Math.max(0, subtotal + shippingAmount);
  const tax = lines.reduce((s, l) => s + gstForLine(l.unitPrice, l.lineTotal).tax, 0);
  return { subtotal, shipping: shippingAmount, total, tax };
}

async function loadShippingRule(sql) {
  try {
    const rows = await sql.query(
      'select shipping_fee, free_shipping_threshold from public.store_settings limit 1',
    );
    const row = rows[0];
    return {
      flatShipping: Number(row?.shipping_fee ?? DEFAULT_FLAT_SHIPPING) || 0,
      freeShippingOver: Number(row?.free_shipping_threshold ?? DEFAULT_FREE_SHIPPING_OVER) || 0,
    };
  } catch {
    return { flatShipping: DEFAULT_FLAT_SHIPPING, freeShippingOver: DEFAULT_FREE_SHIPPING_OVER };
  }
}

async function loadOverrides(sql) {
  const priceOverrides = {};
  const stockOverrides = {};
  const rows = await sql.query(
    'select product_id, price, stock from public.product_overrides',
  );
  for (const o of rows) {
    const id = String(o.product_id ?? '');
    if (!id) continue;
    if (typeof o.price === 'number') priceOverrides[id] = o.price;
    if (o.stock && typeof o.stock === 'object') stockOverrides[id] = o.stock;
  }
  return { priceOverrides, stockOverrides };
}

async function loadCatalog(sql) {
  const catalog = {};
  const rows = await sql.query(
    'select id, name, slug, price, mrp, colors, stock, is_active from public.products',
  );
  for (const r of rows) {
    const id = String(r.id);
    const stock = (r.stock && typeof r.stock === 'object') ? r.stock : {};
    const sizes = {};
    for (const [size, n] of Object.entries(stock)) {
      const v = Number(n);
      if (Number.isFinite(v) && v >= 0) sizes[size] = Math.floor(v);
    }

    const colorNames = [];
    const colorSizes = {};
    let perColor = false;
    if (Array.isArray(r.colors)) {
      for (const raw of r.colors) {
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const nm = String(raw.name ?? '').trim();
          if (!nm) continue;
          colorNames.push(nm);
          const cs = raw.sizes;
          if (cs && typeof cs === 'object' && !Array.isArray(cs)) {
            const m = {};
            for (const [sz, n] of Object.entries(cs)) {
              const v = Number(n);
              if (Number.isFinite(v) && v >= 0) m[String(sz)] = Math.floor(v);
            }
            if (Object.keys(m).length) {
              colorSizes[nm] = m;
              perColor = true;
            }
          }
        } else if (typeof raw === 'string' && raw.trim()) {
          colorNames.push(raw.trim());
        }
      }
    }
    if (perColor) {
      for (const m of Object.values(colorSizes)) {
        for (const [sz, n] of Object.entries(m)) sizes[sz] = (sizes[sz] ?? 0) + n;
      }
    }

    catalog[id] = {
      name: String(r.name ?? id),
      slug: String(r.slug ?? id),
      price: Number(r.price) || 0,
      mrp: Number(r.mrp) || Number(r.price) || 0,
      sizes,
      colors: colorNames,
      colorSizes,
      active: r.is_active !== false,
    };
  }

  const retired = await sql.query(
    'select product_id, deleted_at from public.product_overrides where deleted_at is not null',
  );
  for (const o of retired) {
    const id = String(o.product_id ?? '');
    if (catalog[id]) catalog[id].active = false;
  }
  return catalog;
}

function priceCart(rawItems, catalog, priceOverrides, stockOverrides) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new PayloadError('Your bag is empty.');
  if (rawItems.length > 50) throw new PayloadError('Too many items in this order.');

  const merged = new Map();
  for (const raw of rawItems) {
    const line = raw ?? {};
    const productId = String(line.productId ?? '');
    const color = String(line.color ?? '');
    const size = String(line.size ?? '');
    const qty = Math.floor(Number(line.qty));
    if (!Number.isFinite(qty) || qty < 1) throw new PayloadError('Invalid quantity.');
    const key = JSON.stringify([productId, color, size]);
    const existing = merged.get(key);
    if (existing) {
      existing.qty += qty;
      if (existing.qty > 10) throw new PayloadError('Maximum 10 units per item.');
    } else {
      merged.set(key, { productId, color, size, qty });
    }
  }

  return Array.from(merged.values()).map(({ productId, color, size, qty }) => {
    const entry = catalog[productId];
    if (!entry) throw new PayloadError('One of the items is no longer available.');
    if (!entry.active) throw new PayloadError(`${entry.name} is not available for purchase right now.`);

    const unitPrice = priceOverrides[productId] ?? entry.price;
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new PayloadError(`${entry.name} has an invalid price. Please contact support.`);
    }
    if (entry.colors.length > 0 && !entry.colors.includes(color)) {
      throw new PayloadError(`${entry.name}: that colour is unavailable.`);
    }

    const colorOwn = color && entry.colorSizes[color]?.[size];
    const available = stockOverrides[productId]?.[size] ?? colorOwn ?? entry.sizes[size];
    if (available === undefined) throw new PayloadError(`${entry.name}: that size is unavailable.`);
    if (available <= 0) throw new PayloadError(`${entry.name} in size ${size} is out of stock.`);
    if (qty > available) throw new PayloadError(`Only ${available} left of ${entry.name} in size ${size}.`);

    return {
      productId,
      name: entry.name,
      color,
      size,
      qty,
      unitPrice,
      mrp: entry.mrp,
      lineTotal: unitPrice * qty,
    };
  });
}

// ── masking / tracking helpers ─────────────────────────────────────────────

function maskName(name) {
  const s = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return 'Customer';
  return s.split(' ').map((w) => `${w[0] ?? ''}.`).slice(0, 3).join('');
}

function maskMobile(mobile) {
  const digits = String(mobile ?? '').replace(/\D/g, '');
  if (!digits.length) return '';
  const tail = digits.slice(-3);
  return `${'•'.repeat(Math.max(2, digits.length - tail.length))}${tail}`;
}

function canonicalOrderId(raw) {
  const digits = String(raw ?? '').replace(/\s+/g, '').toUpperCase().replace(/[^0-9]/g, '');
  return /^[0-9]{4,8}$/.test(digits) ? `TW-${digits}` : '';
}

function trackThrottled(ip) {
  const now = Date.now();
  const entry = trackHits.get(ip);
  if (!entry || entry.resetAt < now) {
    if (trackHits.size > 5000) {
      for (const [key, value] of trackHits) {
        if (value.resetAt < now) trackHits.delete(key);
        if (trackHits.size <= 5000) break;
      }
    }
    trackHits.set(ip, { count: 1, resetAt: now + TRACK_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > TRACK_MAX_PER_WINDOW;
}

// ── Razorpay ───────────────────────────────────────────────────────────────

async function rzp(cfg, path, init = {}) {
  try {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      ...init,
      headers: {
        Authorization: 'Basic ' + btoa(`${cfg.keyId}:${cfg.keySecret}`),
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    return { ok: false, status: 0, data: { error: String(error) } };
  }
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function normalisePayment(p) {
  return {
    id: String(p.id ?? ''),
    amount: Number(p.amount ?? 0),
    method: typeof p.method === 'string' ? p.method : undefined,
    order_id: typeof p.order_id === 'string' ? p.order_id : undefined,
    status: String(p.status ?? ''),
  };
}

async function capturedPaymentForOrder(cfg, rzpOrderId) {
  const res = await rzp(cfg, `/orders/${rzpOrderId}/payments`);
  if (!res.ok) return null;
  const items = Array.isArray(res.data.items) ? res.data.items : [];
  return items.map(normalisePayment).find((p) => p.status === 'captured') ?? null;
}

async function capturedPaymentForQr(cfg, qrId) {
  const res = await rzp(cfg, `/payments/qr_codes/${qrId}/payments`);
  if (!res.ok) return null;
  const items = Array.isArray(res.data.items) ? res.data.items : [];
  return items.map(normalisePayment).find((p) => p.status === 'captured') ?? null;
}

async function findGatewayPayment(cfg, order) {
  const meta = order.gateway_meta ?? {};
  if (meta.razorpay_payment_id) {
    const res = await rzp(cfg, `/payments/${meta.razorpay_payment_id}`);
    if (res.ok) {
      const payment = normalisePayment(res.data);
      if (payment.status === 'captured') return payment;
    }
  }
  if (meta.razorpay_order_id) {
    const captured = await capturedPaymentForOrder(cfg, meta.razorpay_order_id);
    if (captured) return captured;
  }
  if (meta.qr_id) {
    const captured = await capturedPaymentForQr(cfg, meta.qr_id);
    if (captured) return captured;
  }
  return null;
}

async function resolveOrderNumber(cfg, entity) {
  const notes = entity.notes;
  const noteOrder = notes && typeof notes === 'object' && typeof notes.order_number === 'string'
    ? notes.order_number
    : undefined;
  if (noteOrder) return noteOrder;
  if (typeof entity.receipt === 'string' && entity.receipt.trim()) return entity.receipt;

  const rzpOrderId =
    typeof entity.order_id === 'string'
      ? entity.order_id
      : typeof entity.id === 'string' && entity.id.startsWith('order_')
        ? entity.id
        : '';
  if (!rzpOrderId) return undefined;

  const res = await rzp(cfg, `/orders/${rzpOrderId}`);
  if (!res.ok) return undefined;
  const orderNotes = res.data.notes;
  if (orderNotes && typeof orderNotes === 'object' && typeof orderNotes.order_number === 'string') {
    return orderNotes.order_number;
  }
  if (typeof res.data.receipt === 'string' && res.data.receipt.trim()) return res.data.receipt;
  return undefined;
}

// ── order persistence ──────────────────────────────────────────────────────

async function recordEvent(sql, orderId, event, detail) {
  await sql.query(
    'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
    [orderId, event, JSON.stringify(detail ?? null)],
  );
}

async function loadOrder(sql, orderNumber, token) {
  if (!orderNumber || !token) return null;
  const rows = await sql.query(
    'select * from public.orders where order_number = $1 and receipt_token = $2 limit 1',
    [orderNumber, token],
  );
  return rows[0] ?? null;
}

async function decrementOrderStock(sql, order) {
  const lines = Array.isArray(order.items) ? order.items : [];
  if (!lines.length) return;
  for (const line of lines) {
    const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
    if (!qty) continue;
    try {
      await sql.query(
        'select public.decrement_variant_stock($1, $2, $3, $4) as result',
        [String(line.productId), String(line.color), String(line.size), qty],
      );
    } catch (error) {
      await recordEvent(sql, order.id, 'stock_decrement_failed', {
        product_id: line.productId,
        color: line.color,
        size: line.size,
        qty,
        error: error?.message ?? String(error),
      });
    }
  }
  await recordEvent(sql, order.id, 'stock_decremented', {
    lines: lines.map((l) => ({
      product_id: l.productId,
      color: l.color,
      size: l.size,
      qty: l.qty,
    })),
  });
}

async function markPaid(sql, order, opts) {
  if (opts.amountPaid < order.total) {
    await recordEvent(sql, order.id, 'amount_mismatch', {
      expected: order.total,
      received: opts.amountPaid,
      payment_id: opts.paymentId,
    });
    await sql.query(
      "update public.orders set payment_status = 'failed', updated_at = now() where id = $1",
      [order.id],
    );
    return false;
  }

  const method = String(opts.method || order.payment_method || 'upi').slice(0, 24);
  const rows = await sql.query(
    `update public.orders
        set payment_status = 'paid', payment_provider = $2, payment_id = $3,
            payment_reference = $4, amount_paid = $5, paid_at = now(),
            payment_method = $6, status = 'placed', updated_at = now()
      where id = $1 and payment_status <> 'paid'
      returning id`,
    [order.id, opts.provider, opts.paymentId, opts.reference, opts.amountPaid, method],
  );

  if (rows.length > 0 && !opts.skipStock) {
    await decrementOrderStock(sql, order);
  }

  await recordEvent(sql, order.id, opts.event, opts.detail ?? {
    payment_id: opts.paymentId,
    amount: opts.amountPaid,
  });
  return rows.length > 0;
}

function upiIntentFor(cfg, orderNumber, amount) {
  if (cfg.configured || !cfg.upiVpa) return null;
  const params = new URLSearchParams({
    pa: cfg.upiVpa,
    pn: cfg.upiPayeeName,
    am: amount.toFixed(2),
    cu: 'INR',
    tn: `Order ${orderNumber}`,
    tr: orderNumber,
  });
  return `upi://pay?${params.toString()}`;
}

function publicOrder(order) {
  return {
    order_number: order.order_number,
    status: order.status,
    payment_status: order.payment_status,
    payment_method: order.payment_method,
    payment_provider: order.payment_provider,
    amount_paid: order.amount_paid,
    total: order.total,
    paid_at: order.paid_at,
    created_at: order.created_at,
    payment_id: order.payment_id,
    payment_reference: order.payment_reference,
    items: order.items ?? [],
    shipping_address: order.shipping_address ?? null,
  };
}

function paymentInfo(cfg, order) {
  const meta = order.gateway_meta ?? {};
  const demo = cfg.demoMode;
  const expiresAt = new Date(
    new Date(order.created_at).getTime() + PAYMENT_WINDOW_MINUTES * 60 * 1000,
  ).toISOString();

  return {
    mode: demo ? 'demo' : 'live',
    demo,
    provider: demo ? 'demo' : 'razorpay',
    expires_at: expiresAt,
    upi_intent:
      typeof meta.upi_intent === 'string' && meta.upi_intent
        ? meta.upi_intent
        : upiIntentFor(cfg, order.order_number, order.total),
    qr_image_url: meta.qr_image_url ?? null,
    qr_id: meta.qr_id ?? null,
    razorpay_order_id: meta.razorpay_order_id ?? null,
    razorpay_key_id: cfg.keyId || null,
    failure_reason: meta.last_failure_reason ?? null,
    failure_payment_id: meta.last_failed_payment_id ?? null,
  };
}

// ── handlers ───────────────────────────────────────────────────────────────

async function handleCreate(request, env, ctx, sql) {
  const cfg = config(env);
  if (!cfg.configured && !cfg.demoMode) {
    return json({ error: 'Payments are temporarily unavailable. Please try again shortly.' }, 503);
  }

  const body = await request.json().catch(() => ({}));
  const customer = body.customer ?? {};
  const checkoutOrigin = request.headers.get('origin')?.trim() || 'unknown';
  if (checkoutOrigin !== cfg.checkoutOrigin) {
    return json({ error: `Payments are only available on ${cfg.checkoutOrigin}.` }, 403);
  }

  if (isBlank(customer.name)) return json({ error: 'Full name is required' }, 400);
  const mobile = cleanMobile(customer.mobile);
  if (!/^[6-9]\d{9}$/.test(mobile)) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);
  const email = typeof customer.email === 'string' ? customer.email.trim() : '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: 'Enter a valid email address' }, 400);
  }
  if (!/^\d{6}$/.test(String(customer.pincode ?? ''))) {
    return json({ error: 'Enter a valid 6-digit PIN code' }, 400);
  }
  if (isBlank(customer.address)) return json({ error: 'Delivery address is required' }, 400);
  if (isBlank(customer.city)) return json({ error: 'City is required' }, 400);
  if (isBlank(customer.state)) return json({ error: 'State is required' }, 400);

  const [overrides, catalog, shippingRule] = await Promise.all([
    loadOverrides(sql),
    loadCatalog(sql),
    loadShippingRule(sql),
  ]);

  let lines;
  try {
    lines = priceCart(body.items, catalog, overrides.priceOverrides, overrides.stockOverrides);
  } catch (error) {
    if (error instanceof PayloadError) return json({ error: error.message }, 400);
    throw error;
  }

  const totals = totalsFor(lines, shippingRule);
  const receiptToken = randomHex(16);
  const expiresAt = new Date(Date.now() + PAYMENT_WINDOW_MINUTES * 60 * 1000).toISOString();
  const userId = ctx.sub && ctx.role !== 'anon' ? ctx.sub : null;

  let order = null;
  let lastError = null;
  for (let attempt = 0; attempt < 6 && !order; attempt++) {
    try {
      const rows = await sql.query(
        `insert into public.orders
           (user_id, order_number, items, subtotal, shipping, total, status,
            payment_method, payment_status, payment_provider, shipping_address,
            customer_name, customer_mobile, customer_email, receipt_token, gateway_meta)
         values ($1, $2, $3::jsonb, $4, $5, $6, 'placed', 'upi', 'pending', $7, $8::jsonb,
                 $9, $10, $11, $12, '{}'::jsonb)
         returning id, order_number, total, receipt_token`,
        [
          userId,
          makeOrderNumber(),
          JSON.stringify(lines),
          totals.subtotal,
          totals.shipping,
          totals.total,
          cfg.demoMode ? 'demo' : 'razorpay',
          JSON.stringify({
            fullName: customer.name,
            mobile,
            email: email || null,
            pincode: customer.pincode,
            address: customer.address,
            city: customer.city,
            state: customer.state,
          }),
          customer.name,
          mobile,
          email || null,
          receiptToken,
        ],
      );
      order = rows[0];
    } catch (error) {
      lastError = error?.message ?? String(error);
      if (String(error?.code) !== '23505') break;
    }
  }

  if (!order) {
    return json({ error: 'Could not create the order. Please try again.', detail: lastError }, 500);
  }

  // Keep this awaited: `ctx` here is the auth context, not the Worker
  // ExecutionContext, so there is no waitUntil. Skipping the insert would also
  // drop the "created" event from the order timeline.
  await recordEvent(sql, order.id, 'created', {
    total: totals.total,
    items: lines.length,
    demo: cfg.demoMode,
  });

  const payment = {
    mode: cfg.demoMode ? 'demo' : 'live',
    demo: cfg.demoMode,
    provider: cfg.demoMode ? 'demo' : 'razorpay',
    expires_at: expiresAt,
    upi_intent: upiIntentFor(cfg, order.order_number, totals.total),
  };

  if (!cfg.demoMode) {
    const rzpOrder = await rzp(cfg, '/orders', {
      method: 'POST',
      body: JSON.stringify({
        amount: totals.total * 100,
        currency: 'INR',
        receipt: order.order_number,
        payment_capture: 1,
        notes: { order_number: order.order_number, mobile, origin: checkoutOrigin },
      }),
    });

    if (!rzpOrder.ok) {
      await recordEvent(sql, order.id, 'gateway_order_failed', rzpOrder.data);
      await sql.query("update public.orders set payment_status = 'failed' where id = $1", [order.id]);
      return json({ error: 'Payment gateway is unavailable right now. Please try again.' }, 502);
    }

    const rzpOrderId = String(rzpOrder.data.id);
    const gatewayMeta = {
      razorpay_order_id: rzpOrderId,
      checkout_origin: checkoutOrigin,
    };

    if (cfg.upiIntentEnabled) {
      const upi = await rzp(cfg, '/payments/create/upi', {
        method: 'POST',
        body: JSON.stringify({
          amount: totals.total * 100,
          currency: 'INR',
          order_id: rzpOrderId,
          email: email || 'orders@triosworld.com',
          contact: mobile,
          method: 'upi',
          description: `TriosWorld order ${order.order_number}`,
          notes: { order_number: order.order_number },
          upi: { flow: 'intent' },
        }),
      });
      if (upi.ok && typeof upi.data.link === 'string' && upi.data.link) {
        gatewayMeta.upi_intent = upi.data.link;
        if (typeof upi.data.razorpay_payment_id === 'string') {
          gatewayMeta.razorpay_payment_id = upi.data.razorpay_payment_id;
        }
        payment.upi_intent = upi.data.link;
        payment.razorpay_payment_id = upi.data.razorpay_payment_id ?? null;
      } else {
        await recordEvent(sql, order.id, 'upi_intent_unavailable', upi.data);
      }
    }

    await sql.query('update public.orders set gateway_meta = $2::jsonb where id = $1', [
      order.id,
      JSON.stringify(gatewayMeta),
    ]);

    payment.razorpay_order_id = rzpOrderId;
    payment.razorpay_key_id = cfg.keyId;
  }

  return json({
    order_number: order.order_number,
    order_id: order.id,
    receipt_token: receiptToken,
    amount: totals.total,
    subtotal: totals.subtotal,
    shipping: totals.shipping,
    expires_at: expiresAt,
    items: lines,
    payment,
  });
}

async function handleStatus(url, env, sql, exec) {
  const cfg = config(env);
  const order = await loadOrder(
    sql,
    url.searchParams.get('order') ?? '',
    url.searchParams.get('token') ?? '',
  );
  if (!order) return json({ error: 'Order not found' }, 404);

  if (['paid', 'failed', 'expired', 'refunded'].includes(order.payment_status)) {
    // Self-healing: if the payment transition was verified but the email task
    // never ran (cold start, transient error), a paid order's status check can
    // claim the pending ledger row. Already-sent rows are left alone.
    if (order.payment_status === 'paid') queueOrderConfirmation(env, sql, order.id, exec);
    return json({
      payment_status: order.payment_status,
      verified: order.payment_status === 'paid',
      order: publicOrder(order),
      payment: paymentInfo(cfg, order),
    });
  }

  if (!cfg.demoMode && cfg.configured) {
    const found = await findGatewayPayment(cfg, order);
    if (found) {
      const paid = await markPaid(sql, order, {
        provider: 'razorpay',
        paymentId: found.id,
        reference: found.order_id ?? found.id,
        amountPaid: Math.round(found.amount / 100),
        method: found.method,
        event: 'status_verified',
        detail: { source: 'gateway_poll', method: found.method },
      });
      if (paid) queueOrderConfirmation(env, sql, order.id, exec);
      const fresh = await sql.query('select * from public.orders where id = $1 limit 1', [order.id]);
      const updated = fresh[0] ?? order;
      return json({
        payment_status: updated.payment_status,
        verified: updated.payment_status === 'paid',
        order: publicOrder(updated),
        payment: paymentInfo(cfg, updated),
      });
    }
  }

  const expiresAt = new Date(order.created_at).getTime() + PAYMENT_WINDOW_MINUTES * 60 * 1000;
  if (Date.now() > expiresAt) {
    await sql.query(
      "update public.orders set payment_status = 'expired', updated_at = now() where id = $1 and payment_status = 'pending'",
      [order.id],
    );
    await recordEvent(sql, order.id, 'expired', { waited_minutes: PAYMENT_WINDOW_MINUTES });
    return json({
      payment_status: 'expired',
      verified: false,
      order: { ...publicOrder(order), payment_status: 'expired' },
      payment: paymentInfo(cfg, order),
    });
  }

  return json({
    payment_status: 'pending',
    verified: false,
    order: publicOrder(order),
    payment: paymentInfo(cfg, order),
  });
}

async function handleTrack(request, url, sql) {
  const ip = (request.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
  if (trackThrottled(ip)) return json({ error: 'Too many requests. Try again in a minute.' }, 429);

  const id = canonicalOrderId(url.searchParams.get('order') ?? '');
  if (!id) {
    return json({ error: 'Enter the order ID from your confirmation, like TW-345678.' }, 400);
  }

  const rows = await sql.query(
    `select id, order_number, status, payment_status, created_at, paid_at, updated_at
       from public.orders where order_number = $1 limit 1`,
    [id],
  );
  const data = rows[0];
  if (!data) {
    return json(
      { error: 'We could not find an order with that ID. Check the digits, or message us on WhatsApp.' },
      404,
    );
  }

  let receipt = null;
  if (url.searchParams.get('receipt') === '1' && data.payment_status === 'paid') {
    const detailRows = await sql.query(
      `select order_number, items, subtotal, shipping, discount, total, amount_paid,
              payment_method, payment_provider, payment_id, payment_reference,
              paid_at, created_at, shipping_address
         from public.orders where order_number = $1 limit 1`,
      [id],
    );
    const r = detailRows[0];
    if (r) {
      const lines = (Array.isArray(r.items) ? r.items : []).filter((l) => l && typeof l === 'object');
      const gstLines = lines.map((l) => ({
        ...l,
        gst: gstForLine(Number(l.unitPrice) || 0, Number(l.lineTotal) || 0),
      }));
      const addr = r.shipping_address ?? {};
      receipt = {
        order_number: r.order_number,
        order_date: r.created_at,
        paid_at: r.paid_at,
        payment_status: data.payment_status,
        payment_method: r.payment_method,
        payment_provider: r.payment_provider,
        payment_id: r.payment_id,
        amount_paid: r.amount_paid,
        is_demo: r.payment_provider === 'demo',
        customer: { name: maskName(addr.fullName), mobile: maskMobile(addr.mobile) },
        items: gstLines,
        subtotal: r.subtotal,
        shipping: r.shipping,
        discount: r.discount,
        total: r.total,
        tax_included: gstLines.reduce((s, l) => s + l.gst.tax, 0),
      };
    }
  }

  const eventRows = await sql.query(
    'select event, detail, created_at from public.order_events where order_id = $1 order by created_at asc',
    [data.id],
  );

  let dispatchedAt = null;
  let deliveredAt = null;
  let cancelledAt = null;
  for (const e of eventRows) {
    const patch = e.detail && typeof e.detail === 'object' ? e.detail : {};
    if (patch.status === 'dispatched') dispatchedAt = e.created_at;
    if (patch.status === 'delivered') deliveredAt = e.created_at;
    if (patch.status === 'cancelled') cancelledAt = e.created_at;
  }

  const fulfilment = String(data.status ?? 'placed');
  const allowsDispatched = fulfilment === 'dispatched' || fulfilment === 'delivered';
  const allowsDelivered = fulfilment === 'delivered';
  const allowsCancelled = fulfilment === 'cancelled';
  if (!allowsDispatched) dispatchedAt = null;
  if (!allowsDelivered) deliveredAt = null;
  if (!allowsCancelled) cancelledAt = null;

  const timeline = [{ at: data.created_at, label: 'Order placed' }];
  if (data.payment_status === 'paid') {
    const paidAt = data.paid_at ?? data.updated_at;
    if (paidAt) timeline.push({ at: paidAt, label: 'Payment confirmed' });
  }
  if (dispatchedAt) timeline.push({ at: dispatchedAt, label: 'Dispatched' });
  if (deliveredAt) timeline.push({ at: deliveredAt, label: 'Delivered' });
  if (cancelledAt) timeline.push({ at: cancelledAt, label: 'Order cancelled' });
  if (data.payment_status === 'refunded') {
    timeline.push({ at: data.updated_at, label: 'Refunded' });
  }

  return json({
    track: {
      order_number: data.order_number,
      status: fulfilment,
      payment_status: data.payment_status,
      created_at: data.created_at,
      updated_at: data.updated_at,
      dispatched_at: dispatchedAt,
      delivered_at: deliveredAt,
      cancelled_at: cancelledAt,
    },
    events: timeline,
    receipt,
  });
}

async function handleWebhook(request, env, sql, exec) {
  const cfg = config(env);
  const raw = await request.text();
  const signature = request.headers.get('x-razorpay-signature') ?? '';

  if (!cfg.webhookSecret) return json({ error: 'Webhook not configured' }, 503);

  const expected = await hmacHex(cfg.webhookSecret, raw);
  if (!signature || !timingSafeEqual(expected, signature)) {
    return json({ error: 'Invalid signature' }, 401);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid payload' }, 400);
  }

  const event = payload.event ?? '';
  const entity =
    payload.payload?.payment?.entity ??
    payload.payload?.qr_code?.entity ??
    payload.payload?.order?.entity ??
    {};

  const orderNumber = await resolveOrderNumber(cfg, entity);
  if (!orderNumber) return json({ ok: true, ignored: 'no order reference' });

  const rows = await sql.query('select * from public.orders where order_number = $1 limit 1', [orderNumber]);
  const order = rows[0];
  if (!order) return json({ ok: true, ignored: 'unknown order' });

  if (event === 'payment.captured' || event === 'order.paid' || event === 'qr_code.credited') {
    const paise =
      typeof entity.amount === 'number'
        ? entity.amount
        : typeof entity.amount_paid === 'number'
          ? entity.amount_paid
          : typeof entity.payment_amount === 'number'
            ? entity.payment_amount
            : null;
    let amount = paise != null ? Math.round(paise / 100) : order.total;
    let paymentId = typeof entity.id === 'string' ? entity.id : orderNumber;
    let reference = typeof entity.order_id === 'string' ? entity.order_id : paymentId;

    const captured =
      event === 'order.paid' && typeof entity.id === 'string' && entity.id.startsWith('order_')
        ? await capturedPaymentForOrder(cfg, entity.id)
        : event === 'qr_code.credited' && typeof entity.id === 'string'
          ? await capturedPaymentForQr(cfg, entity.id)
          : null;

    if (captured) {
      paymentId = captured.id;
      reference = captured.order_id ?? captured.id;
      amount = Math.round(captured.amount / 100);
    }

    const method =
      captured?.method ??
      (typeof entity.method === 'string' && entity.method ? entity.method : undefined);

    const paid = await markPaid(sql, order, {
      provider: 'razorpay',
      paymentId,
      reference,
      amountPaid: amount,
      method,
      event: 'webhook_paid',
      detail: { event, method: method ?? 'upi' },
    });
    // `markPaid` returns true only on the pending -> paid transition, so a
    // repeated Razorpay delivery cannot produce a second email.
    if (paid) queueOrderConfirmation(env, sql, order.id, exec);
  } else if (event === 'payment.failed') {
    const meta = order.gateway_meta ?? {};
    await sql.query(
      `update public.orders
          set payment_status = 'failed', gateway_meta = $2::jsonb, updated_at = now()
        where id = $1 and payment_status <> 'paid'`,
      [
        order.id,
        JSON.stringify({
          ...meta,
          last_failed_payment_id:
            typeof entity.id === 'string' ? entity.id : meta.last_failed_payment_id,
          last_failure_reason:
            typeof entity.error_description === 'string'
              ? entity.error_description
              : meta.last_failure_reason,
          last_failure_at: new Date().toISOString(),
        }),
      ],
    );
    await recordEvent(sql, order.id, 'webhook_failed', {
      event,
      error: entity.error_description ?? null,
      payment_id: entity.id ?? null,
    });
  } else {
    await recordEvent(sql, order.id, 'webhook_ignored', { event });
  }

  return json({ ok: true });
}

async function handleDemoSettle(request, env, sql, exec) {
  const cfg = config(env);
  if (!cfg.demoMode) return json({ error: 'Not available' }, 403);

  const body = await request.json().catch(() => ({}));
  const order = await loadOrder(sql, String(body.order ?? ''), String(body.token ?? ''));
  if (!order) return json({ error: 'Order not found' }, 404);
  if (order.payment_status === 'paid') return json({ ok: true, already: true, demo: true });

  const paid = await markPaid(sql, order, {
    provider: 'demo',
    paymentId: `DEMO-${randomHex(6).toUpperCase()}`,
    reference: `DEMO-${order.order_number}`,
    amountPaid: order.total,
    event: 'demo_settled',
    detail: { note: 'No gateway configured - settled server-side in demo mode.' },
  });

  if (paid) queueOrderConfirmation(env, sql, order.id, exec);
  return json({ ok: paid, demo: true });
}

async function handleReceipt(url, sql) {
  const order = await loadOrder(
    sql,
    url.searchParams.get('order') ?? '',
    url.searchParams.get('token') ?? '',
  );
  if (!order) return json({ error: 'Receipt not found' }, 404);
  if (order.payment_status !== 'paid') {
    return json({ error: 'A receipt is available once the payment is confirmed.' }, 403);
  }

  const lines = Array.isArray(order.items) ? order.items : [];
  const gstLines = lines.map((l) => ({ ...l, gst: gstForLine(l.unitPrice, l.lineTotal) }));
  const taxTotal = gstLines.reduce((s, l) => s + l.gst.tax, 0);

  return json({
    receipt: {
      order_number: order.order_number,
      order_date: order.created_at,
      paid_at: order.paid_at,
      payment_status: order.payment_status,
      payment_method: order.payment_method,
      payment_provider: order.payment_provider,
      payment_id: order.payment_id,
      payment_reference: order.payment_reference,
      amount_paid: order.amount_paid,
      is_demo: order.payment_provider === 'demo',
      customer: order.shipping_address,
      items: gstLines,
      subtotal: order.subtotal,
      shipping: order.shipping,
      total: order.total,
      tax_included: taxTotal,
    },
  });
}

/** Entry point for /functions/v1/trios-pay/* */
export async function handlePay(request, url, env, ctx, sql, exec) {
  const path = url.pathname
    .replace(/^\/functions\/v1\/trios-pay\/?/, '')
    .replace(/\/+$/, '');
  const method = request.method;

  if (path === '') {
    const cfg = config(env);
    return json({
      ok: true,
      demo_mode: cfg.demoMode,
      gateway: cfg.demoMode ? 'none' : 'razorpay',
      webhook_configured: Boolean(cfg.webhookSecret),
      upi_fallback_configured: Boolean(cfg.upiVpa),
      configured: cfg.configured,
      email_configured: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL),
    });
  }

  try {
    if (path === 'create' && method === 'POST') return await handleCreate(request, env, ctx, sql);
    if (path === 'status' && method === 'GET') return await handleStatus(url, env, sql, exec);
    if (path === 'track' && method === 'GET') return await handleTrack(request, url, sql);
    if (path === 'webhook' && method === 'POST') return await handleWebhook(request, env, sql, exec);
    if (path === 'demo-settle' && method === 'POST') return await handleDemoSettle(request, env, sql, exec);
    if (path === 'receipt' && method === 'GET') return await handleReceipt(url, sql);
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    return json(
      {
        error: 'Payment service error. Please try again.',
        message: error?.message ?? String(error),
        code: error?.code ?? 'XX000',
      },
      500,
    );
  }
}
