/**
 * TriosWorld admin API for the Cloudflare Worker.
 *
 * Port of supabase/functions/trios-admin/index.ts to raw SQL (Neon).
 * Covers: operator login, overview, orders + trash, customers, products,
 * image upload/delete (Cloudinary signed, Neon fallback), feedback, settings.
 */
import bcrypt from 'bcryptjs';
import { sendOrderConfirmation } from './orderEmail.mjs';
import { maskEmail, resendConfigured, sendResendEmail, validEmail } from './resend.mjs';

const SESSION_HOURS = 168;
const BCRYPT_ROUNDS = 10;
const TRASH_TTL_MS = 48 * 60 * 60 * 1000;
const CONTENT_MAX_DEPTH = 6;
const CONTENT_MAX_STR = 4000;
const CONTENT_MAX_ARR = 60;
const CONTENT_MAX_BYTES = 400_000;

const DUMMY_ADMIN_HASH = '$2b$10$HI41p1SFe.W/PpfPksANXuCBUX/BJFYPBwSH.r8ey4gC0ANx64n8u';

const KNOWN_COLOR_HEX = {
  black: '#171717', white: '#ffffff', ivory: '#f7f5f0', 'off-white': '#f7f5f0',
  cream: '#efe9dc', olive: '#5b5f3a', stone: '#ddd8ce', navy: '#1f2a44',
  lime: '#b7ff43', rust: '#9e4a2e', sage: '#9caf88', sand: '#d8c4a0',
  beige: '#d8c4a0', cobalt: '#2b4cb8', blue: '#2b4cb8', burgundy: '#5e1f2a',
  maroon: '#5e1f2a', charcoal: '#2d2d2d', grey: '#9a9a9a', gray: '#9a9a9a',
  red: '#a5281b', green: '#4a6741', yellow: '#e8c33c',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function b64urlFromString(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function stringFromB64url(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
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

async function sha1Hex(message) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(message));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sessionSecret(env) {
  return String(env.ADMIN_SESSION_SECRET || env.JWT_SECRET || 'triosworld-admin-dev');
}

async function issueToken(env, admin) {
  const session = {
    sub: admin.id,
    email: admin.email,
    role: admin.role,
    exp: Date.now() + SESSION_HOURS * 60 * 60 * 1000,
  };
  const payload = b64urlFromString(JSON.stringify(session));
  const sig = await hmacHex(sessionSecret(env), payload);
  return `${payload}.${sig}`;
}

async function verifyToken(env, token) {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = await hmacHex(sessionSecret(env), payload);
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const session = JSON.parse(stringFromB64url(payload));
    if (!session.exp || session.exp < Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

async function requireAdmin(request, env, sql) {
  const header = request.headers.get('Authorization') ?? '';
  const session = await verifyToken(env, header.startsWith('Bearer ') ? header.slice(7) : null);
  if (!session) return json({ error: 'Your session has expired. Please sign in again.' }, 401);

  try {
    const rows = await sql.query('select id, is_active from public.admins where id = $1 limit 1', [session.sub]);
    if (!rows.length || rows[0].is_active === false) return json({ error: 'Account disabled' }, 403);
  } catch {
    return json({ error: 'Could not verify the operator session. Please try again.' }, 500);
  }
  return session;
}

async function audit(sql, adminEmail, action, targetType, targetId, detail) {
  try {
    await sql.query(
      'insert into public.admin_actions (admin_email, action, target_type, target_id, detail) values ($1, $2, $3, $4, $5::jsonb)',
      [adminEmail, action, targetType, String(targetId ?? ''), JSON.stringify(detail ?? {})],
    );
  } catch {
    // audit rows must never fail an operator action
  }
}

function slugify(input) {
  return String(input ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function normalizeColors(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw.slice(0, 12)) {
    let name = '';
    let hex = '';
    let sizes;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      name = String(entry.name ?? '').trim().slice(0, 40);
      hex = String(entry.hex ?? '').trim().toLowerCase();
      if (entry.sizes && typeof entry.sizes === 'object' && !Array.isArray(entry.sizes)) {
        const map = {};
        for (const [size, qty] of Object.entries(entry.sizes)) {
          const key = String(size).trim().slice(0, 12);
          const num = Number(qty);
          if (!key || !Number.isFinite(num)) continue;
          map[key] = Math.max(0, Math.min(100000, Math.round(num)));
        }
        if (Object.keys(map).length) sizes = map;
      }
    } else if (typeof entry === 'string') {
      name = entry.trim().slice(0, 40);
    }
    if (!name) continue;
    if (!/^#[0-9a-f]{6}$/.test(hex)) hex = KNOWN_COLOR_HEX[name.toLowerCase()] ?? '#171717';
    out.push(sizes ? { name, hex, sizes } : { name, hex });
  }
  return out;
}

function sanitizeContent(raw) {
  const walk = (v, depth) => {
    if (depth > CONTENT_MAX_DEPTH) return undefined;
    if (typeof v === 'string') {
      const s = v.split('\u0000').join('').trimStart();
      return (/^\s*javascript:/i.test(s) ? s.replace(/^\s*javascript:/i, '') : s).slice(0, CONTENT_MAX_STR);
    }
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'boolean') return v;
    if (v === null) return null;
    if (Array.isArray(v)) {
      return v.slice(0, CONTENT_MAX_ARR).map((x) => walk(x, depth + 1)).filter((x) => x !== undefined);
    }
    if (typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
        const w = walk(val, depth + 1);
        if (w !== undefined) out[k] = w;
      }
      return out;
    }
    return undefined;
  };
  const out = walk(raw, 0);
  if (!out || typeof out !== 'object' || Array.isArray(out)) return null;
  return out;
}

// ── Cloudinary ─────────────────────────────────────────────────────────────

function cloudinaryConfig(env) {
  const cloudName = String(env.CLOUDINARY_CLOUD_NAME ?? '').trim();
  const apiKey = String(env.CLOUDINARY_API_KEY ?? '').trim();
  const apiSecret = String(env.CLOUDINARY_API_SECRET ?? '').trim();
  const folder = String(env.CLOUDINARY_FOLDER ?? 'triosworld/product-images').replace(/^\/+|\/+$/g, '');
  return { cloudName, apiKey, apiSecret, folder, ready: Boolean(cloudName && apiKey && apiSecret) };
}

async function cloudinarySign(params, secret) {
  const payload = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return sha1Hex(payload + secret);
}

async function uploadToCloudinary(env, bytes, contentType, key) {
  const cfg = cloudinaryConfig(env);
  if (!cfg.ready) return null;
  try {
    const cleanKey = String(key).replace(/^\/+/, '');
    if (!cleanKey || cleanKey.includes('..')) return null;
    const publicId = `${cfg.folder}/${cleanKey.replace(/\.[^./]+$/, '')}`;
    const params = { timestamp: String(Math.floor(Date.now() / 1000)), public_id: publicId };
    const form = new FormData();
    form.set('file', new Blob([bytes], { type: contentType || 'application/octet-stream' }), cleanKey.split('/').pop() || 'upload');
    form.set('api_key', cfg.apiKey);
    for (const [name, value] of Object.entries(params)) form.set(name, value);
    form.set('signature', await cloudinarySign(params, cfg.apiSecret));

    const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/upload`, {
      method: 'POST',
      body: form,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.secure_url) return null;
    return {
      ok: true,
      url: String(body.secure_url),
      publicId: String(body.public_id),
      width: Number(body.width) || undefined,
      height: Number(body.height) || undefined,
      bytes: Number(body.bytes) || undefined,
      format: String(body.format ?? ''),
    };
  } catch {
    return null;
  }
}

function cloudinaryIdFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'res.cloudinary.com') return null;
    const marker = '/image/upload/';
    const at = u.pathname.indexOf(marker);
    if (at === -1) return null;
    let rest = u.pathname.slice(at + marker.length);
    const versioned = rest.match(/^(?:.+\/)?v\d+\/(.+)$/);
    if (versioned) rest = versioned[1];
    else if (rest.includes(',')) return null;
    rest = rest.replace(/\.[a-z0-9]+$/i, '');
    return rest || null;
  } catch {
    return null;
  }
}

function storageKeyFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/^\/storage\/v1\/object\/public\/product-images\/(.+)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function destroyCloudinary(env, publicIds) {
  const cfg = cloudinaryConfig(env);
  if (!cfg.ready) return 0;
  let removed = 0;
  for (const raw of publicIds.slice(0, 40)) {
    const publicId = String(raw ?? '').trim();
    if (!publicId.startsWith(`${cfg.folder}/`) || publicId.includes('..')) continue;
    try {
      const params = { public_id: publicId, timestamp: String(Math.floor(Date.now() / 1000)) };
      const form = new FormData();
      form.set('api_key', cfg.apiKey);
      for (const [k, v] of Object.entries(params)) form.set(k, v);
      form.set('signature', await cloudinarySign(params, cfg.apiSecret));
      const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/destroy`, {
        method: 'POST',
        body: form,
      });
      const body = await res.json().catch(() => null);
      if (body?.result === 'ok') removed += 1;
    } catch {
      // best effort
    }
  }
  return removed;
}

// ── order stock helper ─────────────────────────────────────────────────────

async function decrementStockFor(sql, orderId, items, email) {
  const lines = Array.isArray(items) ? items : [];
  for (const line of lines) {
    const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
    if (!qty) continue;
    try {
      await sql.query('select public.decrement_variant_stock($1, $2, $3, $4) as result', [
        String(line.productId ?? ''),
        String(line.color ?? ''),
        String(line.size ?? ''),
        qty,
      ]);
    } catch (error) {
      await sql.query(
        'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
        [orderId, 'stock_decrement_failed', JSON.stringify({ source: 'admin_mark_paid', line, error: error?.message ?? String(error) })],
      );
    }
  }
  await sql.query(
    'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
    [orderId, 'stock_decremented', JSON.stringify({
      source: 'admin_mark_paid',
      lines: lines.map((l) => ({ product_id: l.productId, color: l.color, size: l.size, qty: l.qty })),
    })],
  );
}

// ── handlers ───────────────────────────────────────────────────────────────

async function purgeExpiredTrash(sql) {
  try {
    const rows = await sql.query(
      "delete from public.orders where trashed_at is not null and trashed_at < now() - interval '48 hours' returning id",
    );
    for (const row of rows) await audit(sql, 'system', 'order.purge.auto', 'order', row.id, {});
  } catch {
    // cron is the primary purge
  }
}

async function handleLogin(request, env, sql) {
  const body = await request.json().catch(() => ({}));
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  if (!email || !password) return json({ error: 'Email and password are required' }, 400);

  const blocked = await sql.query(
    "select count(*)::int as n from public.auth_rate_limits where mobile = $1 and attempted_at > now() - interval '15 minutes'",
    [`admin:${email}`],
  );
  if ((blocked[0]?.n ?? 0) >= 5) {
    return json({ error: 'Too many attempts. Please try again in 15 minutes.' }, 429);
  }

  const rows = await sql.query('select * from public.admins where email = $1 limit 1', [email]);
  const admin = rows[0] ?? null;

  await sql.query('insert into public.auth_rate_limits (mobile) values ($1)', [`admin:${email}`]);
  await sql.query("delete from public.auth_rate_limits where attempted_at < now() - interval '1 hour'");

  const matches = await bcrypt.compare(password, admin?.password_hash || DUMMY_ADMIN_HASH);
  if (!admin || !matches || admin.is_active === false) {
    return json({ error: 'Invalid email or password' }, 401);
  }

  await sql.query('update public.admins set last_login_at = now() where id = $1', [admin.id]);
  await sql.query('delete from public.auth_rate_limits where mobile = $1', [`admin:${email}`]);

  return json({
    token: await issueToken(env, admin),
    admin: { id: admin.id, email: admin.email, name: admin.full_name, role: admin.role },
  });
}

export async function handleAdmin(request, url, env, sql) {
  const path = url.pathname
    .replace(/^\/functions\/v1\/trios-admin\/?/, '')
    .replace(/\/+$/, '');
  const method = request.method;

  if (path === 'health' || path === 'health-canary') {
    return json({ ok: true, function: 'trios-admin', runtime: 'workers' });
  }
  if (path === 'login' && method === 'POST') return handleLogin(request, env, sql);

  const session = await requireAdmin(request, env, sql);
  if (session instanceof Response) return session;

  try {
    if (path === 'me' && method === 'GET') {
      const rows = await sql.query(
        'select id, email, full_name, role, last_login_at from public.admins where id = $1 limit 1',
        [session.sub],
      );
      return json({ admin: rows[0] ?? null });
    }

    if (path === 'overview' && method === 'GET') {
      const rows = await sql.query(
        `select
           count(*)::int as orders_total,
           count(*) filter (where (created_at at time zone 'UTC')::date = (now() at time zone 'UTC')::date)::int as orders_today,
           count(*) filter (where payment_status = 'paid')::int as orders_paid,
           count(*) filter (where payment_status = 'pending')::int as orders_pending,
           count(*) filter (where payment_status = 'failed')::int as orders_failed,
           count(*) filter (where payment_status = 'expired')::int as orders_expired,
           coalesce(sum(case when payment_status = 'paid' then coalesce(amount_paid, total) else 0 end), 0)::int as revenue,
           coalesce(sum(case when payment_status = 'paid' and (created_at at time zone 'UTC')::date = (now() at time zone 'UTC')::date then coalesce(amount_paid, total) else 0 end), 0)::int as revenue_today,
           count(*) filter (where user_id is null)::int as guests,
           count(*) filter (where user_id is not null)::int as registered
         from public.orders`,
      );
      const fb = await sql.query("select count(*)::int as n from public.feedback where status = 'new'");
      const row = rows[0] ?? {};
      return json({
        overview: {
          orders_total: row.orders_total ?? 0,
          orders_today: row.orders_today ?? 0,
          orders_paid: row.orders_paid ?? 0,
          orders_pending: row.orders_pending ?? 0,
          orders_failed: row.orders_failed ?? 0,
          orders_expired: row.orders_expired ?? 0,
          revenue: row.revenue ?? 0,
          revenue_today: row.revenue_today ?? 0,
          guests: row.guests ?? 0,
          registered: row.registered ?? 0,
          new_feedback: fb[0]?.n ?? 0,
        },
      });
    }

    if (path === 'order-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '').trim();
      if (!id) return json({ error: 'id required' }, 400);
      await sql.query('delete from public.order_events where order_id = $1', [id]);
      await sql.query('delete from public.orders where id = $1', [id]);
      await audit(sql, session.email, 'order.delete', 'order', id, {});
      return json({ ok: true });
    }

    if (path === 'order-trash' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '').trim();
      if (!id) return json({ error: 'id required' }, 400);
      const rows = await sql.query('select id, order_number, status, trashed_at from public.orders where id = $1 limit 1', [id]);
      const row = rows[0];
      if (!row) return json({ error: 'Order not found — it may already be gone.' }, 404);
      if (row.trashed_at) return json({ error: 'That order is already in Trash.' }, 409);
      if (String(row.status ?? '') !== 'delivered') {
        return json({ error: 'Only delivered orders can be moved to Trash.' }, 409);
      }
      const autoDeleteAt = new Date(Date.now() + TRASH_TTL_MS).toISOString();
      await sql.query('update public.orders set trashed_at = now(), updated_at = now() where id = $1', [id]);
      await sql.query(
        'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
        [id, 'order_trash', JSON.stringify({ by: session.email, auto_delete_at: autoDeleteAt })],
      );
      await audit(sql, session.email, 'order.trash', 'order', id, {
        order_number: row.order_number,
        auto_delete_at: autoDeleteAt,
      });
      return json({ ok: true, auto_delete_at: autoDeleteAt });
    }

    if (path === 'order-restore' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '').trim();
      if (!id) return json({ error: 'id required' }, 400);
      const rows = await sql.query('select id, order_number, trashed_at from public.orders where id = $1 limit 1', [id]);
      const row = rows[0];
      if (!row) return json({ error: 'Order not found — it may already be gone.' }, 404);
      if (!row.trashed_at) return json({ error: 'That order is not in Trash.' }, 409);
      await sql.query('update public.orders set trashed_at = null, updated_at = now() where id = $1', [id]);
      await sql.query(
        'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
        [id, 'order_restore', JSON.stringify({ by: session.email })],
      );
      await audit(sql, session.email, 'order.restore', 'order', id, { order_number: row.order_number });
      return json({ ok: true });
    }

    if (path === 'feedback-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '').trim();
      if (!id) return json({ error: 'id required' }, 400);
      await sql.query('delete from public.feedback where id = $1', [id]);
      await audit(sql, session.email, 'feedback.delete', 'feedback', id, {});
      return json({ ok: true });
    }

    if (path === 'orders' && method === 'GET') {
      const status = url.searchParams.get('status');
      const search = (url.searchParams.get('q') ?? '').trim().replace(/[^a-zA-Z0-9 -]/g, '').slice(0, 40);
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 200);
      const trash = url.searchParams.get('trash') === '1';
      await purgeExpiredTrash(sql);

      const where = [];
      const params = [];
      where.push(trash ? 'o.trashed_at is not null' : 'o.trashed_at is null');
      if (status && status !== 'all') {
        params.push(status);
        where.push(`o.payment_status = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        where.push(`(o.order_number ilike $${params.length} or o.customer_mobile ilike $${params.length} or o.customer_name ilike $${params.length})`);
      }
      params.push(limit);

      const rows = await sql.query(
        `select o.id, o.order_number, o.customer_name, o.customer_mobile, o.customer_email, o.items,
                o.subtotal, o.shipping, o.discount, o.total, o.amount_paid, o.status, o.payment_status,
                o.payment_method, o.payment_provider, o.payment_id, o.payment_reference, o.paid_at,
                o.created_at, o.user_id, o.shipping_address, o.trashed_at,
                e.email_status, e.email_sent_at, e.email_last_error, e.resend_message_id,
                e.receipt_path, e.email_retry_count, e.email_last_attempt_at
           from public.orders o
           left join (
             select order_id, email_status, sent_at as email_sent_at, last_error as email_last_error,
                    resend_message_id, receipt_path, retry_count as email_retry_count,
                    last_attempt_at as email_last_attempt_at
               from public.order_emails
           ) e on e.order_id = o.id
          where ${where.join(' and ')}
          order by ${trash ? 'o.trashed_at' : 'o.created_at'} desc
          limit $${params.length}`,
        params,
      );
      return json({ orders: rows });
    }

    if (path === 'order' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '');
      if (!id) return json({ error: 'Order id is required' }, 400);

      const rows = await sql.query(
        'select id, order_number, total, payment_status, paid_at, amount_paid, items from public.orders where id = $1 limit 1',
        [id],
      );
      const current = rows[0];
      if (!current) return json({ error: 'Order not found' }, 404);

      const sets = ['updated_at = now()'];
      const params = [id];
      const push = (column, value) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };
      if (typeof body.status === 'string') push('status', body.status);
      if (typeof body.payment_status === 'string') push('payment_status', body.payment_status);
      if (typeof body.payment_reference === 'string') push('payment_reference', body.payment_reference.trim() || null);
      if (typeof body.payment_provider === 'string') push('payment_provider', body.payment_provider);

      const markingPaid = body.payment_status === 'paid' && current.payment_status !== 'paid';
      if (markingPaid) {
        push('paid_at', current.paid_at ?? new Date().toISOString());
        push('amount_paid', current.amount_paid ?? current.total);
        if (typeof body.payment_reference === 'string' && body.payment_reference.trim()) {
          push('payment_provider', 'upi');
        }
      }

      if (markingPaid) {
        const updated = await sql.query(
          `update public.orders set ${sets.join(', ')} where id = $1 and payment_status <> 'paid' returning id`,
          params,
        );
        if (updated.length) await decrementStockFor(sql, id, current.items, session.email);
      } else {
        await sql.query(`update public.orders set ${sets.join(', ')} where id = $1`, params);
      }

      await sql.query(
        'insert into public.order_events (order_id, event, detail) values ($1, $2, $3::jsonb)',
        [id, markingPaid ? 'admin_mark_paid' : 'admin_update', JSON.stringify({ by: session.email, patch: body })],
      );
      return json({ ok: true });
    }

    if (path === 'order-events' && method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const rows = await sql.query(
        'select id, event, detail, created_at from public.order_events where order_id = $1 order by created_at asc',
        [id],
      );
      return json({ events: rows });
    }

    /**
     * Resend the payment-confirmation email for a paid order.
     *
     * Authorisation is the normal operator session. The Worker's `order_emails`
     * claim adds a short cooldown so a double-click or a slow page cannot send
     * two copies, and an already-sent row is never re-sent by the automatic
     * payment path.
     */
    if (path === 'order-resend-receipt' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '');
      if (!id) return json({ error: 'Order id is required' }, 400);

      const rows = await sql.query(
        'select id, order_number, payment_status from public.orders where id = $1 limit 1',
        [id],
      );
      const order = rows[0];
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.payment_status !== 'paid') {
        return json({ error: 'Only a paid order can receive a payment receipt email.' }, 400);
      }

      let result;
      try {
        result = await sendOrderConfirmation(env, sql, id, {
          mode: 'admin',
          adminEmail: session.email,
        });
      } catch (error) {
        console.error('[admin] receipt resend failed', {
          order: order.order_number,
          error: String(error?.message ?? error).slice(0, 300),
        });
        return json({ error: 'Could not send the receipt email. Please try again.' }, 500);
      }

      if (result.ok) {
        await audit(sql, session.email, 'order.resend_receipt', 'order', id, {
          message_id: result.messageId,
          receipt: result.receiptNumber,
        });
        return json({
          ok: true,
          message: `Receipt emailed to ${result.to}.`,
          to: result.to,
          sent_at: result.sentAt,
        });
      }

      const messages = {
        no_email: 'This order has no valid customer email address.',
        not_configured: 'Email is not configured on the server. Add RESEND_API_KEY and RESEND_FROM_EMAIL.',
        already_sent: 'A receipt was just sent. Please wait a moment before resending again.',
        busy: 'A receipt is being sent right now. Please try again in a moment.',
        cooldown: 'A receipt was just sent. Please wait a few seconds before trying again.',
        pdf_failed: 'Could not generate the receipt PDF. Please try again.',
        template_failed: 'Could not build the receipt email. Please try again.',
        send_failed: `Resend rejected the email: ${result.error ?? 'unknown error'}`,
        not_paid: 'Only a paid order can receive a payment receipt email.',
        order_not_found: 'Order not found.',
        stale_order: 'This order is too old for an automatic email. Use resend instead.',
        retry_limit: 'Automatic retries are exhausted. Use the resend button.',
      };
      const status =
        result.reason === 'not_configured' ? 503 :
        ['cooldown', 'busy', 'already_sent'].includes(result.reason) ? 429 :
        result.reason === 'send_failed' ? 502 : 400;

      await audit(sql, session.email, 'order.resend_receipt_failed', 'order', id, {
        reason: result.reason,
      });
      return json({ error: messages[result.reason] ?? 'Could not send the receipt email.' }, status);
    }

    /**
     * Safe Resend smoke test. Sends only to the signed-in operator's own admin
     * email, contains no order or customer data, and never touches the ledger.
     */
    if (path === 'email-test' && method === 'POST') {
      if (!resendConfigured(env)) {
        return json({ error: 'Email is not configured on the server. Add RESEND_API_KEY and RESEND_FROM_EMAIL.' }, 503);
      }
      const to = String(session.email ?? '').trim();
      if (!validEmail(to)) {
        return json({ error: 'Your operator account has no valid email address.' }, 400);
      }
      const base = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');
      const sent = await sendResendEmail(env, {
        to,
        subject: 'TriosWorld email test - Resend is connected',
        html: `<!doctype html><html><body style="margin:0;background:#f7f5f0;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#171717;">
          <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e4e1da;border-radius:14px;padding:28px;">
            <p style="margin:0 0 6px;font-size:10px;letter-spacing:0.14em;text-transform:uppercase;color:#838383;">TriosWorld email test</p>
            <h1 style="margin:0 0 12px;font-size:22px;">Resend is connected</h1>
            <p style="font-size:14px;line-height:1.7;margin:0 0 10px;">The TriosWorld Worker successfully sent this test email to your operator account.</p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 10px;">No order, customer or payment data is included in this message.</p>
            <p style="font-size:13px;margin:0;"><a href="${base}" style="color:#171717;">${base.replace(/^https?:\/\//, '')}</a></p>
          </div>
        </body></html>`,
        text: [
          'TriosWorld email test',
          '',
          'The TriosWorld Worker successfully sent this test email to your operator account.',
          'No order, customer or payment data is included in this message.',
          '',
          base,
        ].join('\n'),
      });
      if (!sent.ok) {
        await audit(sql, session.email, 'email.test_failed', 'admin', session.sub, { status: sent.status });
        return json({ error: `Resend rejected the test email: ${sent.error}` }, 502);
      }
      await audit(sql, session.email, 'email.test_sent', 'admin', session.sub, { message_id: sent.id });
      return json({ ok: true, message: `Test email sent to ${maskEmail(to)}.`, to: maskEmail(to) });
    }

    if (path === 'customers' && method === 'GET') {
      const orders = await sql.query(
        `select order_number, user_id, customer_name, customer_mobile, customer_email,
                total, amount_paid, payment_status, created_at, shipping_address
           from public.orders order by created_at desc`,
      );
      const profiles = await sql.query(
        'select id, full_name, mobile, gender, created_at from public.profiles order by created_at desc',
      );

      const byMobile = new Map();
      for (const o of orders) {
        const mobile = o.customer_mobile ?? 'unknown';
        const existing = byMobile.get(mobile);
        const spent = o.payment_status === 'paid' ? (o.amount_paid ?? o.total ?? 0) : 0;
        if (existing) {
          existing.orders += 1;
          existing.spent += spent;
        } else {
          byMobile.set(mobile, {
            name: o.customer_name ?? 'Guest',
            mobile,
            email: o.customer_email ?? null,
            type: o.user_id ? 'registered' : 'guest',
            orders: 1,
            spent,
            last_order: o.created_at,
            address: o.shipping_address,
          });
        }
      }
      for (const p of profiles) {
        if (!p.mobile || byMobile.has(p.mobile)) continue;
        byMobile.set(p.mobile, {
          name: p.full_name ?? 'Customer',
          mobile: p.mobile,
          email: null,
          type: 'registered',
          orders: 0,
          spent: 0,
          last_order: null,
          address: null,
        });
      }
      return json({ customers: Array.from(byMobile.values()) });
    }

    if (path === 'customer' && method === 'GET') {
      const mobile = (url.searchParams.get('mobile') ?? '').replace(/\D/g, '').slice(-10);
      if (!mobile) return json({ error: 'mobile is required' }, 400);

      const profiles = await sql.query(
        `select id, full_name, mobile, gender, avatar_url, google_id, is_muted, muted_reason,
                muted_at, deleted_at, created_at
           from public.profiles where mobile = $1 limit 1`,
        [mobile],
      );
      const profile = profiles[0] ?? null;
      const orders = await sql.query(
        `select order_number, status, payment_status, total, created_at, shipping_address
           from public.orders where customer_mobile = $1 order by created_at desc limit 25`,
        [mobile],
      );
      const addresses = await sql.query(
        'select * from public.addresses where mobile = $1 order by created_at desc',
        [mobile],
      );
      const feedback = await sql.query(
        `select id, rating, category, message, status, created_at
           from public.feedback where mobile = $1 order by created_at desc limit 10`,
        [mobile],
      );

      const paid = orders.filter((o) => o.payment_status === 'paid');
      return json({
        customer: {
          mobile,
          full_name: profile?.full_name ?? orders[0]?.shipping_address?.fullName ?? 'Customer',
          email: orders[0]?.customer_email ?? null,
          gender: profile?.gender ?? null,
          avatar_url: profile?.avatar_url ?? null,
          google_id: profile?.google_id ?? null,
          is_muted: profile?.is_muted ?? false,
          muted_reason: profile?.muted_reason ?? null,
          muted_at: profile?.muted_at ?? null,
          deleted_at: profile?.deleted_at ?? null,
          joined_at: profile?.created_at ?? orders[orders.length - 1]?.created_at ?? null,
          last_login_at: null,
          has_account: Boolean(profile),
          orders,
          addresses,
          feedback,
          stats: {
            order_count: orders.length,
            paid_count: paid.length,
            total_spent: paid.reduce((s, o) => s + (Number(o.total) || 0), 0),
            last_order: orders[0]?.created_at ?? null,
          },
        },
      });
    }

    if (path === 'customer-mute' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const mobile = String(body.mobile ?? '').replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(mobile)) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);
      const muted = body.muted !== false;
      const reason = muted ? String(body.reason ?? '').trim().slice(0, 200) : null;

      const rows = await sql.query(
        `update public.profiles
            set is_muted = $2, muted_reason = $3, muted_at = case when $2 then now() else null end,
                updated_at = now()
          where mobile = $1
          returning id, mobile, is_muted`,
        [mobile, muted, muted ? (reason || 'No reason given') : null],
      );
      if (!rows.length) return json({ error: 'That customer has no account to mute. They can still place guest orders.' }, 404);
      await audit(sql, session.email, muted ? 'customer.mute' : 'customer.unmute', 'profile', rows[0].id, { mobile, reason });
      return json({ ok: true, is_muted: rows[0].is_muted });
    }

    if (path === 'customer-guest-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const mobile = String(body.mobile ?? '').replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(mobile)) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);

      const profiles = await sql.query('select id from public.profiles where mobile = $1 limit 1', [mobile]);
      if (profiles.length) {
        return json({ error: 'This mobile has a registered account. Delete the account instead so its orders are preserved.' }, 409);
      }
      const guestOrders = await sql.query(
        'select id from public.orders where customer_mobile = $1 and user_id is null',
        [mobile],
      );
      if (!guestOrders.length) return json({ error: 'No guest orders found for that mobile' }, 404);
      const ids = guestOrders.map((o) => o.id);
      await sql.query('delete from public.order_events where order_id = any($1::uuid[])', [ids]);
      await sql.query('delete from public.orders where id = any($1::uuid[])', [ids]);
      await audit(sql, session.email, 'customer.delete_guest', 'orders', '', { mobile, count: ids.length });
      return json({ ok: true, deleted: ids.length });
    }

    if (path === 'customer-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const mobile = String(body.mobile ?? '').replace(/\D/g, '').slice(-10);
      if (!/^[6-9]\d{9}$/.test(mobile)) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);

      const profiles = await sql.query('select id, full_name, mobile from public.profiles where mobile = $1 limit 1', [mobile]);
      const profile = profiles[0];
      if (!profile) return json({ error: 'No customer account with that mobile number' }, 404);

      const counts = await sql.query('select count(*)::int as n from public.orders where customer_mobile = $1', [mobile]);
      await sql.query(
        `update public.profiles
            set deleted_at = now(), is_muted = true, muted_reason = 'Account deleted by operator',
                muted_at = now(), updated_at = now()
          where id = $1`,
        [profile.id],
      );
      await sql.query(
        "update auth.users set banned_until = now() + interval '100 years' where id = $1",
        [profile.id],
      );
      await audit(sql, session.email, 'customer.delete', 'profile', profile.id, {
        mobile,
        full_name: profile.full_name,
        orders_preserved: counts[0]?.n ?? 0,
      });
      return json({ ok: true, orders_preserved: counts[0]?.n ?? 0 });
    }

    if (path === 'products' && method === 'GET') {
      const rows = await sql.query('select * from public.products order by created_at desc');
      const products = rows.map((r) => {
        const saved = r.stock && typeof r.stock === 'object' ? r.stock : {};
        const stock = Object.keys(saved).length ? saved : { ONE: Math.max(0, Number(r.price) ? 10 : 0) };

        let colorStockTotal = null;
        for (const c of Array.isArray(r.colors) ? r.colors : []) {
          const sizes = c && typeof c === 'object' ? c.sizes : null;
          if (sizes && typeof sizes === 'object') {
            colorStockTotal = (colorStockTotal ?? 0) + Object.values(sizes)
              .reduce((s, n) => s + Math.max(0, Math.floor(Number(n) || 0)), 0);
          }
        }

        return {
          id: r.id,
          name: r.name,
          slug: r.slug,
          mrp: r.mrp,
          catalog_price: r.price,
          price: r.price,
          colors: r.colors ?? [],
          stock,
          stock_total: colorStockTotal ?? Object.values(stock).reduce((s, n) => s + (Number(n) || 0), 0),
          is_active: r.is_active,
          updated_at: r.updated_at,
          overridden: false,
          source: 'runtime',
          deleted: false,
          deleted_at: null,
          category: r.category,
          image_url: r.image_url,
          images: r.images ?? (r.image_url ? [r.image_url] : []),
          description: r.description ?? null,
          care: r.care ?? null,
          fit: r.fit ?? null,
          fabric: r.fabric ?? null,
          badge: r.badge ?? null,
          bestseller: r.bestseller ?? false,
          new_arrival: r.new_arrival ?? false,
          created_at: r.created_at,
        };
      });
      const slugCounts = new Map();
      for (const p of products) slugCounts.set(p.slug, (slugCounts.get(p.slug) ?? 0) + 1);
      return json({ products: products.map((p) => ({ ...p, duplicate: (slugCounts.get(p.slug) ?? 0) > 1 })) });
    }

    if (path === 'product' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const productId = String(body.productId ?? '');
      if (!productId) return json({ error: 'productId is required' }, 400);

      const exists = await sql.query('select id from public.products where id = $1 limit 1', [productId]);
      const sets = [];
      const params = [];
      const push = (column, value, cast = '') => {
        params.push(value);
        sets.push(`${column} = $${params.length}${cast}`);
      };

      if (body.price !== undefined && body.price !== null && body.price !== '') {
        const v = Number(body.price);
        if (!Number.isFinite(v) || v < 0) return json({ error: 'Price must be a positive number' }, 400);
        push('price', Math.round(v));
      }
      if (body.mrp !== undefined && body.mrp !== null && body.mrp !== '') {
        const v = Number(body.mrp);
        if (!Number.isFinite(v) || v < 0) return json({ error: 'MRP must be a positive number' }, 400);
        push('mrp', Math.round(v));
      }
      if (body.stock && typeof body.stock === 'object') {
        const clean = {};
        for (const [size, n] of Object.entries(body.stock)) {
          const v = Number(n);
          if (!Number.isFinite(v) || v < 0) return json({ error: `Invalid stock for ${size}` }, 400);
          clean[size] = Math.floor(v);
        }
        push('stock', JSON.stringify(clean), '::jsonb');
      }
      if (typeof body.is_active === 'boolean') push('is_active', body.is_active);
      if (body.colors !== undefined) push('colors', JSON.stringify(normalizeColors(body.colors)), '::jsonb');
      if (Array.isArray(body.images)) {
        const imgs = body.images.map(String).filter(Boolean).slice(0, 25);
        push('images', JSON.stringify(imgs), '::jsonb');
        push('image_url', imgs[0] ?? null);
      }
      for (const key of ['description', 'care']) {
        if (body[key] !== undefined) push(key, body[key] ? String(body[key]) : null);
      }
      if (body.name !== undefined) {
        const t = String(body.name ?? '').trim();
        if (!t) return json({ error: 'Product name is required' }, 400);
        push('name', t);
      }
      for (const [key, max] of [['fit', 40], ['fabric', 40], ['badge', 24]]) {
        if (body[key] === undefined) continue;
        const t = String(body[key] ?? '').trim().slice(0, max);
        push(key, t === '' ? null : t);
      }
      if (body.category !== undefined) push('category', slugify(String(body.category ?? '')) || 'new-arrivals');
      if (body.bestseller !== undefined) push('bestseller', body.bestseller === true);
      if (body.new_arrival !== undefined) push('new_arrival', body.new_arrival === true);

      if (exists.length) {
        if (!sets.length) return json({ ok: true });
        await sql.query(
          `update public.products set ${sets.join(', ')}, updated_at = now() where id = $${params.length + 1}`,
          [...params, productId],
        );
        await audit(sql, session.email, 'product.update', 'product', productId, { fields: sets.map((s) => s.split(' =')[0]) });
        return json({ ok: true });
      }

      // Legacy catalogue ids keep their overrides in product_overrides.
      const overrideSets = ['product_id = $1', 'updated_at = now()'];
      const overrideParams = [productId];
      const pushOverride = (column, value, cast = '') => {
        overrideParams.push(value);
        overrideSets.push(`${column} = $${overrideParams.length}${cast}`);
      };
      if (body.price !== undefined && body.price !== null && body.price !== '') {
        pushOverride('price', Math.round(Number(body.price)));
      }
      if (body.mrp !== undefined && body.mrp !== null && body.mrp !== '') {
        pushOverride('mrp', Math.round(Number(body.mrp)));
      }
      if (body.stock && typeof body.stock === 'object') {
        pushOverride('stock', JSON.stringify(body.stock), '::jsonb');
      }
      if (typeof body.is_active === 'boolean') pushOverride('is_active', body.is_active);

      await sql.query(
        `insert into public.product_overrides (product_id) values ($1)
         on conflict (product_id) do nothing`,
        [productId],
      );
      await sql.query(
        `update public.product_overrides set ${overrideSets.join(', ')} where product_id = $1`,
        overrideParams,
      );
      return json({ ok: true });
    }

    if (path === 'image-upload' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const filename = String(body.filename ?? '').trim();
      const contentType = String(body.contentType ?? '').trim();
      const dataBase64 = String(body.data ?? '');
      const ALLOWED = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif' };
      const ext = ALLOWED[contentType];
      if (!ext) return json({ error: 'Only PNG, JPEG, WebP or AVIF images are allowed' }, 400);
      if (!filename) return json({ error: 'filename is required' }, 400);
      if (!dataBase64) return json({ error: 'No image data received' }, 400);
      if ((dataBase64.length * 3) / 4 > 4 * 1024 * 1024) {
        return json({ error: 'Image is larger than 4MB — please compress it first' }, 413);
      }

      let bytes;
      try {
        const bin = atob(dataBase64);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } catch {
        return json({ error: 'Invalid image data' }, 400);
      }

      const stamp = new Date().toISOString().slice(0, 10);
      const safeBase = slugify(filename.replace(/\.[^.]+$/, '')).slice(0, 40) || 'image';
      const key = `${stamp}/${crypto.randomUUID()}-${safeBase}.${ext}`;

      const cloud = await uploadToCloudinary(env, bytes, contentType, key);
      if (cloud) {
        await audit(sql, session.email, 'image.upload', 'cloudinary', cloud.publicId, {
          filename,
          bytes: bytes.length,
          width: cloud.width ?? null,
          height: cloud.height ?? null,
        });
        return json({
          ok: true,
          path: cloud.publicId,
          url: cloud.url,
          thumb: null,
          storage: 'cloudinary',
          width: cloud.width ?? null,
          height: cloud.height ?? null,
        });
      }

      await sql.query(
        `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, updated_at)
         values ('product-images', $1, $2, $3, true, now())
         on conflict (bucket, name) do update
           set bytes = excluded.bytes, content_type = excluded.content_type,
               is_public = true, updated_at = now()`,
        [key, bytes, contentType],
      );

      let thumbPath = null;
      const thumbBase64 = String(body.thumbData ?? '');
      if (thumbBase64 && (thumbBase64.length * 3) / 4 <= 1024 * 1024) {
        try {
          const bin = atob(thumbBase64);
          const thumbBytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) thumbBytes[i] = bin.charCodeAt(i);
          thumbPath = `${stamp}/${safeBase}.webp`;
          await sql.query(
            `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, updated_at)
             values ('product-images-opt', $1, $2, 'image/webp', true, now())
             on conflict (bucket, name) do update
               set bytes = excluded.bytes, content_type = excluded.content_type,
                   is_public = true, updated_at = now()`,
            [thumbPath, thumbBytes],
          );
        } catch {
          thumbPath = null;
        }
      }

      const publicUrl = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');
      await audit(sql, session.email, 'image.upload', 'storage', key, {
        filename,
        bytes: bytes.length,
        thumb: thumbPath ?? 'original-only',
      });
      return json({
        ok: true,
        path: key,
        url: `${publicUrl}/storage/v1/object/public/product-images/${key}`,
        thumb: thumbPath,
      });
    }

    if (path === 'image-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const target = String(body.path ?? '');
      if (!target) return json({ error: 'path is required' }, 400);
      if (target.includes('..')) return json({ error: 'Invalid image path' }, 400);

      if (target.startsWith('product-images/')) {
        const key = target.replace(/^product-images\//, '');
        await sql.query("delete from public.storage_objects where bucket = 'product-images' and name = $1", [key]);
        await sql.query("delete from public.storage_objects where bucket = 'product-images-opt' and name like $1", [`%/${key.split('/').pop()}`]);
        await audit(sql, session.email, 'image.delete', 'storage', key, {});
        return json({ ok: true, removed: 1 });
      }

      const removed = await destroyCloudinary(env, [target]);
      await audit(sql, session.email, 'image.delete', 'cloudinary', target, { removed });
      return json({ ok: true, removed });
    }

    if (path === 'product-create' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const name = String(body.name ?? '').trim();
      if (!name) return json({ error: 'Product name is required' }, 400);
      const price = Number(body.price);
      if (!Number.isFinite(price) || price < 0) return json({ error: 'Price must be zero or more' }, 400);
      const mrpRaw = Number(body.mrp);
      const mrp = Number.isFinite(mrpRaw) && mrpRaw > 0 ? Math.round(mrpRaw) : Math.round(price);

      const baseSlug = slugify(String(body.slug ?? name));
      if (!baseSlug) return json({ error: 'Could not derive a URL slug from that name' }, 400);

      let slug = baseSlug;
      for (let n = 2; ; n++) {
        const clash = await sql.query('select id from public.products where slug = $1 limit 1', [slug]);
        if (!clash.length) break;
        if (n > 50) return json({ error: 'Could not find a free slug' }, 409);
        slug = `${baseSlug}-${n}`;
      }

      const id = `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      const category = slugify(String(body.category ?? 'new-arrivals')) || 'new-arrivals';
      const attr = (v, max) => {
        const t = String(v ?? '').trim().slice(0, max);
        return t === '' ? null : t;
      };

      const stock = {};
      for (const [size, n] of Object.entries(body.stock ?? {})) {
        const v = Number(n);
        if (Number.isFinite(v) && v >= 0) stock[size] = Math.floor(v);
      }

      const images = Array.isArray(body.images)
        ? body.images.map((i) => String(i).trim()).filter(Boolean).slice(0, 25)
        : [];
      const explicitUrl = body.image_url ? String(body.image_url).trim() : '';
      const allImages = explicitUrl ? [explicitUrl, ...images] : images;

      await sql.query(
        `insert into public.products
           (id, slug, name, description, care, fit, fabric, badge, bestseller, new_arrival,
            price, mrp, category, colors, stock, images, image_url, is_active)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::jsonb, $17, $18)`,
        [
          id,
          slug,
          name,
          body.description ? String(body.description) : null,
          body.care ? String(body.care) : null,
          attr(body.fit, 40),
          attr(body.fabric, 40),
          attr(body.badge, 24),
          body.bestseller === true,
          body.new_arrival === true,
          Math.round(price),
          mrp,
          category,
          JSON.stringify(normalizeColors(body.colors)),
          JSON.stringify(stock),
          JSON.stringify(allImages),
          allImages[0] ?? null,
          body.is_active !== false,
        ],
      );

      await audit(sql, session.email, 'product.create', 'product', id, { name, slug, price: Math.round(price) });
      return json({ ok: true, id, slug });
    }

    if (path === 'product-delete' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const productId = String(body.productId ?? '').trim();
      if (!productId) return json({ error: 'productId is required' }, 400);

      const rows = await sql.query('select id, name, slug, images from public.products where id = $1 limit 1', [productId]);
      const row = rows[0];
      if (!row) return json({ error: 'Product not found — it may already have been deleted' }, 404);

      await sql.query('delete from public.products where id = $1', [productId]);

      const images = Array.isArray(row.images) ? row.images.map(String) : [];
      const keys = Array.from(new Set(images.map(storageKeyFromUrl).filter(Boolean)));
      if (keys.length) {
        await sql.query("delete from public.storage_objects where bucket = 'product-images' and name = any($1::text[])", [keys]);
      }
      const cloudIds = Array.from(new Set(images.map(cloudinaryIdFromUrl).filter(Boolean)));
      if (cloudIds.length) await destroyCloudinary(env, cloudIds);

      await audit(sql, session.email, 'product.delete', 'product', productId, {
        name: row.name,
        slug: row.slug,
        images_removed: keys.length + cloudIds.length,
      });
      return json({ ok: true, mode: 'deleted', id: productId, slug: row.slug });
    }

    if (path === 'product-restore' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const productId = String(body.productId ?? '');
      if (!productId) return json({ error: 'productId is required' }, 400);

      const rows = await sql.query('select id from public.products where id = $1 limit 1', [productId]);
      if (rows.length) {
        await sql.query('update public.products set is_active = true, updated_at = now() where id = $1', [productId]);
      } else {
        await sql.query(
          `insert into public.product_overrides (product_id, deleted_at, is_active, updated_at)
           values ($1, null, true, now())
           on conflict (product_id) do update
             set deleted_at = null, is_active = true, updated_at = now()`,
          [productId],
        );
      }
      await audit(sql, session.email, 'product.restore', 'product', productId, {});
      return json({ ok: true });
    }

    if (path === 'feedback' && method === 'GET') {
      const status = url.searchParams.get('status');
      const params = [];
      let where = '';
      if (status && status !== 'all') {
        params.push(status);
        where = 'where status = $1';
      }
      const rows = await sql.query(
        `select * from public.feedback ${where} order by created_at desc limit 200`,
        params,
      );
      return json({ feedback: rows });
    }

    if (path === 'feedback-clear' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const status = String(body.status ?? '').trim();
      let deleted = 0;
      if (status && ['new', 'read', 'resolved'].includes(status)) {
        const rows = await sql.query('delete from public.feedback where status = $1 returning id', [status]);
        deleted = rows.length;
      } else {
        const rows = await sql.query('delete from public.feedback returning id');
        deleted = rows.length;
      }
      await audit(sql, session.email, 'feedback.clear', 'feedback', '', { status: status || 'all', deleted });
      return json({ ok: true, deleted });
    }

    if (path === 'feedback' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '');
      const status = String(body.status ?? '');
      if (!id || !['new', 'read', 'resolved'].includes(status)) {
        return json({ error: 'Invalid feedback update' }, 400);
      }
      await sql.query('update public.feedback set status = $2 where id = $1', [id, status]);
      return json({ ok: true });
    }

    if (path === 'password' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const current = String(body.current ?? '');
      const next = String(body.next ?? '');
      if (next.length < 10) return json({ error: 'Use at least 10 characters' }, 400);
      if (!/[A-Za-z]/.test(next) || !/\d/.test(next)) {
        return json({ error: 'Include at least one letter and one number' }, 400);
      }
      const rows = await sql.query('select password_hash from public.admins where id = $1 limit 1', [session.sub]);
      if (!rows.length || !(await bcrypt.compare(current, rows[0].password_hash))) {
        return json({ error: 'Current password is incorrect' }, 400);
      }
      const hash = await bcrypt.hash(next, BCRYPT_ROUNDS);
      await sql.query('update public.admins set password_hash = $2 where id = $1', [session.sub, hash]);
      return json({ ok: true });
    }

    if (path === 'settings' && method === 'GET') {
      const rows = await sql.query(
        'select shipping_fee, free_shipping_threshold, announcement, content, updated_at, updated_by from public.store_settings limit 1',
      );
      const data = rows[0];
      return json({
        settings: {
          shipping_fee: data?.shipping_fee ?? 79,
          free_shipping_threshold: data?.free_shipping_threshold ?? 1499,
          announcement: data?.announcement ?? '',
          content: data?.content ?? null,
          updated_at: data?.updated_at ?? null,
          updated_by: data?.updated_by ?? null,
        },
      });
    }

    if (path === 'settings' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const columns = [];
      const params = [];
      const detail = {};
      const push = (column, value, cast = '') => {
        params.push(value);
        columns.push(`${column} = $${params.length}${cast}`);
      };
      let insertColumns = [];
      let insertValues = [];

      if ('shipping_fee' in body || 'free_shipping_threshold' in body || 'announcement' in body) {
        const fee = Number(body.shipping_fee);
        const threshold = Number(body.free_shipping_threshold);
        if (!Number.isFinite(fee) || fee < 0 || !Number.isInteger(fee)) {
          return json({ error: 'Shipping fee must be a whole number of rupees, zero or more' }, 400);
        }
        if (!Number.isFinite(threshold) || threshold < 0 || !Number.isInteger(threshold)) {
          return json({ error: 'Free-shipping threshold must be a whole number of rupees, zero or more' }, 400);
        }
        const announcement =
          body.announcement == null || String(body.announcement).trim() === ''
            ? null
            : String(body.announcement).trim().slice(0, 200);
        push('shipping_fee', fee);
        push('free_shipping_threshold', threshold);
        push('announcement', announcement);
        detail.shipping_fee = fee;
        detail.free_shipping_threshold = threshold;
        detail.announcement = announcement;
      }

      if ('content' in body) {
        const clean = sanitizeContent(body.content);
        if (!clean) return json({ error: 'Content must be a JSON object' }, 400);
        if (JSON.stringify(clean).length > CONTENT_MAX_BYTES) {
          return json({ error: 'Content document is too large — trim images/copy or split it' }, 413);
        }
        push('content', JSON.stringify(clean), '::jsonb');
        detail.content_keys = Object.keys(clean).length;
      }

      if (!columns.length) return json({ error: 'Nothing to save' }, 400);
      push('updated_by', session.email);

      await sql.query(
        `insert into public.store_settings (id, updated_by, updated_at) values (true, $1, now())
         on conflict (id) do nothing`,
        [session.email],
      );
      await sql.query(
        `update public.store_settings set ${columns.join(', ')}, updated_at = now() where id = true`,
        params,
      );

      await audit(sql, session.email, 'settings_update', 'store_settings', 'singleton', detail);

      const rows = await sql.query(
        'select shipping_fee, free_shipping_threshold, announcement, content, updated_at, updated_by from public.store_settings limit 1',
      );
      const saved = rows[0] ?? {};
      return json({
        ok: true,
        settings: {
          shipping_fee: saved.shipping_fee ?? 79,
          free_shipping_threshold: saved.free_shipping_threshold ?? 1499,
          announcement: saved.announcement ?? null,
          content: saved.content ?? null,
          updated_at: saved.updated_at ?? new Date().toISOString(),
          updated_by: saved.updated_by ?? session.email,
        },
      });
    }

    return json({ error: 'Not found' }, 404);
  } catch (error) {
    return json(
      { error: 'Server error', message: error?.message ?? String(error), code: error?.code ?? 'XX000' },
      500,
    );
  }
}
