/**
 * TriosWorld edge worker — full backend in Workers.
 *
 * - Neon Postgres via @neondatabase/serverless (HTTP, works in Workers)
 * - Cloudinary image delivery
 * - Razorpay checkout via /functions/v1/trios-pay
 * - Custom JWT auth (no Supabase)
 * - Static assets from Workers Assets
 */
import { neon } from '@neondatabase/serverless';
import bcrypt from 'bcryptjs';
import { handlePay } from './payments.mjs';
import { handleAdmin } from './admin.mjs';

// ────────────────────────────────────────────────────────────────────────
// Helpers / Constants
// ────────────────────────────────────────────────────────────────────────

const API_PREFIXES = ['/rest/v1/', '/auth/v1/', '/storage/v1/', '/functions/v1/'];
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'or', 'and']);
const ACTION = { GET: 'select', HEAD: 'select', POST: 'insert', PATCH: 'update', DELETE: 'delete' };

// Policies matching the original gateway
const POLICIES = {
  products: { anon: ['select'], authenticated: ['select'] },
  product_overrides: { anon: ['select'], authenticated: ['select'] },
  store_settings: { anon: ['select'], authenticated: ['select'] },
  feedback: { anon: ['insert'], authenticated: ['insert'] },
  profiles: { authenticated: ['select', 'update'] },
  addresses: { authenticated: ['select', 'insert', 'update', 'delete'] },
  orders: { authenticated: ['select'] },
};

function quoteIdent(name) { return `"${String(name).replace(/"/g, '""')}"`; }

function splitTopLevel(input, separator = ',') {
  const out = []; let current = ''; let depth = 0; let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') { quoted = !quoted; current += ch; continue; }
    if (!quoted) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === separator && depth === 0) { out.push(current); current = ''; continue; }
    }
    current += ch;
  }
  out.push(current);
  return out.map(p => p.trim()).filter(Boolean);
}

function unquote(value) {
  const text = String(value ?? '');
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return text;
}

function parseList(value) {
  let inner = String(value ?? '').trim();
  if (inner.startsWith('(') && inner.endsWith(')')) inner = inner.slice(1, -1);
  if (!inner) return [];
  return splitTopLevel(inner).map(unquote);
}

function parseSelect(raw, table) {
  const text = String(raw || '*').trim();
  if (!text || text === '*') return { sql: '*', columns: null };
  const names = splitTopLevel(text).map(p => p.trim());
  const columns = [];
  for (const name of names) {
    if (name === '*') return { sql: '*', columns: null };
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw err(400, `Unsupported select expression "${name}"`);
    if (!table.columnNames.has(name)) throw err(400, `column ${table.name}.${name} does not exist`, '42703');
    columns.push(name);
  }
  return { sql: columns.map(quoteIdent).join(', '), columns };
}

function parseOrder(raw, table) {
  if (!raw) return '';
  const clauses = [];
  for (const part of splitTopLevel(String(raw))) {
    const bits = part.split('.');
    const column = bits.shift();
    if (!table.columnNames.has(column)) throw err(400, `column ${table.name}.${column} does not exist`, '42703');
    const direction = (bits.shift() || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
    const nulls = (bits.shift() || '').toLowerCase();
    let clause = `${quoteIdent(column)} ${direction}`;
    if (nulls === 'nullsfirst') clause += ' nulls first';
    if (nulls === 'nullslast') clause += ' nulls last';
    clauses.push(clause);
  }
  return clauses.length ? ` order by ${clauses.join(', ')}` : '';
}

function buildCondition(columnSql, spec, params, table, column) {
  let negate = false;
  let rest = String(spec ?? '').trim();
  if (rest.toLowerCase().startsWith('not.')) { negate = true; rest = rest.slice(4); }
  const dot = rest.indexOf('.');
  if (dot < 0) throw err(400, `Invalid filter for ${column}: ${spec}`);
  const op = rest.slice(0, dot).toLowerCase();
  const value = rest.slice(dot + 1);

  if (op === 'is') {
    const target = value.toLowerCase();
    if (target === 'null') return `${columnSql} is${negate ? ' not' : ''} null`;
    if (target === 'true' || target === 'false') return `${columnSql} is${negate ? ' not' : ''} ${target}`;
    throw err(400, `Unsupported is filter for ${column}: ${value}`);
  }
  if (op === 'in') {
    const list = parseList(value);
    if (list.length === 0) return negate ? 'true' : 'false';
    const placeholders = list.map((item) => { params.push(item); return `$${params.length}`; });
    return `${columnSql} ${negate ? 'not ' : ''}in (${placeholders.join(', ')})`;
  }
  const operators = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike' };
  const sqlOp = operators[op];
  if (!sqlOp) throw err(400, `Unsupported filter operator "${op}"`);
  let parsed = unquote(value);
  if (parsed === 'null') return `${columnSql} is${negate ? ' not' : ''} null`;
  if (parsed === 'true' || parsed === 'false') {}
  params.push(parsed);
  return `${columnSql} ${negate ? 'not ' : ''}${sqlOp} $${params.length}`;
}

function buildOrGroup(raw, params, table) {
  let inner = String(raw ?? '').trim();
  if (inner.startsWith('(') && inner.endsWith(')')) inner = inner.slice(1, -1);
  const parts = splitTopLevel(inner);
  if (parts.length === 0) return 'true';
  const conditions = parts.map((part) => {
    const dot = part.indexOf('.');
    if (dot < 0) throw err(400, `Invalid or() filter: ${part}`);
    const column = part.slice(0, dot).trim();
    if (!table.columnNames.has(column)) throw err(400, `column ${table.name}.${column} does not exist`, '42703');
    return buildCondition(quoteIdent(column), part.slice(dot + 1), params, table, column);
  });
  return `(${conditions.join(' or ')})`;
}

function buildWhere(url, table, ctx, action, params) {
  const conditions = [];
  if (ctx.role !== 'service') {
    if (table.name === 'profiles') conditions.push(`${quoteIdent('id')} = $${params.push(ctx.sub)}`);
    if (table.name === 'addresses') conditions.push(`${quoteIdent('user_id')} = $${params.push(ctx.sub)}`);
    if (table.name === 'orders') conditions.push(`${quoteIdent('user_id')} = $${params.push(ctx.sub)}`);
  }
  for (const [key, value] of url.searchParams) {
    if (RESERVED.has(key)) continue;
    if (key === 'or' || key === 'and') continue;
    if (!table.columnNames.has(key)) throw err(400, `column ${table.name}.${key} does not exist`, '42703');
    conditions.push(buildCondition(quoteIdent(key), value, params, table, key));
  }
  const or = url.searchParams.get('or');
  if (or) conditions.push(buildOrGroup(or, params, table));
  const and = url.searchParams.get('and');
  if (and) {
    let inner = and.trim();
    if (inner.startsWith('(') && inner.endsWith(')')) inner = inner.slice(1, -1);
    for (const part of splitTopLevel(inner)) {
      const dot = part.indexOf('.');
      if (dot < 0) throw err(400, `Invalid and() filter: ${part}`);
      const column = part.slice(0, dot);
      if (!table.columnNames.has(column)) throw err(400, `column ${table.name}.${column} does not exist`, '42703');
      conditions.push(buildCondition(quoteIdent(column), part.slice(dot + 1), params, table, column));
    }
  }
  return conditions.length ? ` where ${conditions.join(' and ')}` : '';
}

function assertAllowed(table, action, ctx) {
  if (ctx.role === 'service') return;
  const allowed = POLICIES[table.name]?.[ctx.role] ?? [];
  if (!allowed.includes(action)) throw err(403, `permission denied for table ${table.name}`, '42501');
  if (ctx.role === 'authenticated' && !ctx.sub) throw err(401, 'JWT subject missing', 'PGRST301');
}

function isJsonColumn(table, column) {
  const type = table.columns.get(column);
  return type?.dataType === 'jsonb' || type?.dataType === 'json';
}

function encodeValue(table, column, value) {
  if (value === null || value === undefined) return value;
  if (isJsonColumn(table, column) && typeof value === 'object') return JSON.stringify(value);
  return value;
}

function parsePrefer(headers) {
  const raw = String(headers.get('prefer') ?? '');
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  const set = new Set(parts);
  return {
    representation: set.has('return=representation'),
    missingDefault: set.has('missing=default'),
    mergeDuplicates: set.has('resolution=merge-duplicates'),
    ignoreDuplicates: set.has('resolution=ignore-duplicates'),
    count: parts.find(p => p.startsWith('count='))?.slice(6) ?? '',
  };
}

function wantsObject(headers) {
  return String(headers.get('accept') ?? '').includes('application/vnd.pgrst.object+json');
}

function contentRange(offset, returned, count) {
  const end = returned > 0 ? offset + returned - 1 : 0;
  const range = returned > 0 ? `${offset}-${end}` : '*';
  return `${range}/${count}`;
}

function err(status, message, code = 'PGRST100', details = null) {
  const e = new Error(message);
  e.status = status; e.code = code; e.details = details;
  return e;
}

// ────────────────────────────────────────────────────────────────────────
// Database connection (Neon HTTP)
// ────────────────────────────────────────────────────────────────────────

const tableCache = new Map();

async function getTable(sql, name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) return null;
  if (tableCache.has(name)) return tableCache.get(name);
  const result = await sql`select column_name, data_type, udt_name from information_schema.columns where table_schema = 'public' and table_name = ${name} order by ordinal_position`;
  if (result.length === 0) { tableCache.set(name, null); return null; }
  const columns = new Map();
  for (const row of result) {
    columns.set(row.column_name, { dataType: row.data_type, udtName: row.udt_name });
  }
  const pk = await sql`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = to_regclass(${`public.${name}`}) and i.indisprimary`;
  const table = { name, columns, columnNames: new Set(columns.keys()), primaryKey: pk.map(r => r.attname) };
  tableCache.set(name, table);
  return table;
}

// Helper to execute dynamic SQL with params using neon()
// @neondatabase/serverless v1: the neon() function is tagged-template only,
// so conventional $1/$2 queries must go through sql.query(text, params[]).
async function exec(sql, query, params) {
  return sql.query(query, params ?? []);
}

// ────────────────────────────────────────────────────────────────────────
// JWT Auth (custom, no Supabase)
// ────────────────────────────────────────────────────────────────────────

const FALLBACK_JWT_SECRET = 'CHANGE_ME_IN_PRODUCTION_USE_WRANGLER_SECRET';
const ACCESS_TTL_SECONDS = 60 * 60;
const DUMMY_BCRYPT_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

function jwtSecretBytes(env) {
  return new TextEncoder().encode((env && env.JWT_SECRET) || FALLBACK_JWT_SECRET);
}

function b64urlFromBytes(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlFromString(str) {
  return b64urlFromBytes(new TextEncoder().encode(str));
}

function bytesFromB64url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function signJWT(env, payload, ttlSeconds = ACCESS_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlFromString(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims = b64urlFromString(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const key = await crypto.subtle.importKey('raw', jwtSecretBytes(env), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${claims}`)));
  return { token: `${header}.${claims}.${b64urlFromBytes(sig)}`, expiresAt: now + ttlSeconds };
}

async function verifyJWT(token, env) {
  if (!token) return { role: 'anon', sub: null };
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return { role: 'anon', sub: null };
    const key = await crypto.subtle.importKey('raw', jwtSecretBytes(env), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, bytesFromB64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!valid) return { role: 'anon', sub: null };
    const payload = JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[1])));
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
      return { role: 'anon', sub: null };
    }
    return {
      role: payload.role ?? 'authenticated',
      sub: payload.sub ?? null,
      email: payload.email,
      phone: payload.phone,
      sessionId: payload.session_id,
    };
  } catch {
    return { role: 'anon', sub: null };
  }
}

async function resolveRole(request, env) {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  return verifyJWT(token, env);
}

function randomHex(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let out = '';
  for (const b of buf) out += b.toString(16).padStart(2, '0');
  return out;
}

function gotrueUser(row) {
  return {
    id: row.id,
    aud: row.aud ?? 'authenticated',
    role: row.role ?? 'authenticated',
    email: row.email ?? null,
    email_confirmed_at: row.email_confirmed_at ?? null,
    phone: row.phone ?? null,
    phone_confirmed_at: row.phone_confirmed_at ?? null,
    confirmed_at: row.confirmed_at ?? row.email_confirmed_at ?? row.phone_confirmed_at ?? null,
    last_sign_in_at: row.last_sign_in_at ?? null,
    app_metadata: row.raw_app_meta_data ?? { provider: 'email', providers: ['email'] },
    user_metadata: row.raw_user_meta_data ?? {},
    identities: [],
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    is_anonymous: false,
  };
}

/** Create an access token + persisted refresh token for a user id. */
async function issueSession(sql, env, userId) {
  const rows = await sql.query('select * from auth.users where id = $1 limit 1', [userId]);
  const row = rows[0];
  if (!row) return null;
  const access = await signJWT(env, {
    sub: row.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: row.email ?? undefined,
    phone: row.phone ?? undefined,
    app_metadata: row.raw_app_meta_data ?? {},
    user_metadata: row.raw_user_meta_data ?? {},
    session_id: crypto.randomUUID(),
  });
  const refreshToken = randomHex(32);
  await sql.query(
    "insert into auth.refresh_tokens (token, user_id, expires_at) values ($1, $2, now() + interval '30 days')",
    [refreshToken, row.id],
  );
  await sql.query('update auth.users set last_sign_in_at = now() where id = $1', [row.id]);
  return {
    access_token: access.token,
    token_type: 'bearer',
    expires_in: ACCESS_TTL_SECONDS,
    expires_at: access.expiresAt,
    refresh_token: refreshToken,
    user: gotrueUser(row),
  };
}

async function handleAuth(request, url, ctx, sql, env) {
  const path = url.pathname.replace(/^\/auth\/v1\/?/, '');
  const method = request.method;

  // supabase-js reads this before OAuth sign-in. Google stays disabled.
  if ((path === '' || path === 'settings') && method === 'GET') {
    return json(200, {
      external: { email: true, phone: false, google: false },
      disable_signup: false,
      mailer_autoconfirm: true,
      phone_autoconfirm: true,
      sms_provider: '',
      external_labels: {},
    });
  }

  if (path === 'user' && method === 'GET') {
    if (!ctx.sub || ctx.role === 'anon') return json(401, { message: 'Invalid token' });
    const rows = await sql.query('select * from auth.users where id = $1 limit 1', [ctx.sub]);
    if (!rows.length) return json(401, { message: 'Invalid token' });
    return json(200, gotrueUser(rows[0]));
  }

  if (path === 'token' && method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const grant = url.searchParams.get('grant_type') || body.grant_type || 'password';
    if (grant === 'refresh_token') {
      const token = String(body.refresh_token ?? '');
      if (!token) return json(400, { error: 'invalid_request', error_description: 'refresh_token required' });
      const rows = await sql.query(
        'select user_id from auth.refresh_tokens where token = $1 and revoked_at is null and expires_at > now() limit 1',
        [token],
      );
      if (!rows.length) return json(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
      await sql.query('update auth.refresh_tokens set revoked_at = now() where token = $1', [token]);
      const session = await issueSession(sql, env, rows[0].user_id);
      if (!session) return json(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
      return json(200, session);
    }
    return json(400, {
      error: 'unsupported_grant_type',
      error_description: 'Use /functions/v1/trios-auth/login for mobile + password sign-in',
    });
  }

  if (path === 'logout' && method === 'POST') {
    if (ctx.sessionId) {
      // Refresh tokens are not tied to the session id; revoke all for this user.
    }
    if (ctx.sub) await sql.query('update auth.refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null', [ctx.sub]);
    return new Response(null, { status: 204 });
  }

  return json(404, { error: 'Not found' });
}

// ────────────────────────────────────────────────────────────────────────
// PostgREST handlers
// ────────────────────────────────────────────────────────────────────────

async function handleSelect(sql, request, url, table, ctx, prefer, select) {
  const params = [];
  const where = buildWhere(url, table, ctx, 'select', params);
  const order = parseOrder(url.searchParams.get('order'), table);
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  const limit = limitRaw === null ? null : Math.max(0, Number(limitRaw) || 0);
  const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);
  let total = null;
  if (prefer.count) {
    const countResult = await exec(sql, `select count(*)::int as n from "public".${quoteIdent(table.name)}${where}`, params);
    total = countResult[0]?.n ?? 0;
  }
  let querySql = `select ${select.sql} from "public".${quoteIdent(table.name)}${where}${order}`;
  if (limit !== null) querySql += ` limit ${limit}`;
  if (offset > 0) querySql += ` offset ${offset}`;
  const result = await exec(sql, querySql, params);
  const headers = {};
  if (total !== null) headers['Content-Range'] = contentRange(offset, result.length, total);
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  if (wantsObject(request.headers)) {
    if (result.length === 0) throw err(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', 'The result contains 0 rows');
    if (result.length > 1) throw err(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.length} rows`);
    return json(200, result[0], headers);
  }
  return json(200, result, headers);
}

async function handleInsert(sql, request, url, table, ctx, prefer, select) {
  const body = await request.json();
  const rows = Array.isArray(body) ? body : [body];
  if (rows.length === 0) return json(201, prefer.representation ? [] : undefined);
  const columns = []; const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw err(400, 'Insert body must be an object or an array of objects');
    for (const key of Object.keys(row)) {
      if (!table.columnNames.has(key)) throw err(400, `column ${table.name}.${key} does not exist`, '42703');
      if (!seen.has(key)) { seen.add(key); columns.push(key); }
    }
  }
  if (columns.length === 0) throw err(400, 'Insert body has no columns');
  if (ctx.role !== 'service' && table.name === 'addresses') {
    if (!seen.has('user_id')) { columns.push('user_id'); seen.add('user_id'); }
    for (const row of rows) row.user_id = ctx.sub;
  }
  const params = [];
  const valuesSql = rows.map((row) => {
    const cells = columns.map((column) => {
      if (!Object.prototype.hasOwnProperty.call(row, column)) return prefer.missingDefault ? 'default' : 'null';
      params.push(encodeValue(table, column, row[column]));
      return `$${params.length}`;
    });
    return `(${cells.join(', ')})`;
  });
  const onConflictRaw = url.searchParams.get('on_conflict');
  const conflictColumns = onConflictRaw ? splitTopLevel(onConflictRaw).map(unquote) : table.primaryKey;
  for (const column of conflictColumns) if (!table.columnNames.has(column)) throw err(400, `column ${table.name}.${column} does not exist`, '42703');
  let querySql = `insert into "public".${quoteIdent(table.name)} (${columns.map(quoteIdent).join(', ')}) values ${valuesSql.join(', ')}`;
  if (prefer.mergeDuplicates || prefer.ignoreDuplicates) {
    if (conflictColumns.length === 0) throw err(400, `no primary key or on_conflict target for ${table.name}`);
    querySql += ` on conflict (${conflictColumns.map(quoteIdent).join(', ')})`;
    if (prefer.ignoreDuplicates) querySql += ' do nothing';
    else {
      const updatable = columns.filter(c => !conflictColumns.includes(c));
      querySql += updatable.length ? ` do update set ${updatable.map(c => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`).join(', ')}` : ' do nothing';
    }
  }
  if (prefer.representation) querySql += ` returning ${select.sql}`;
  const result = await exec(sql, querySql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.length, result.length);
  if (!prefer.representation) return new Response(null, { status: 201, headers });
  if (wantsObject(request.headers)) {
    if (result.length !== 1) throw err(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.length} rows`);
    return json(201, result[0], headers);
  }
  return json(201, result, headers);
}

async function handleUpdate(sql, request, url, table, ctx, prefer, select) {
  const body = await request.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw err(400, 'Update body must be an object');
  const columns = Object.keys(body);
  if (columns.length === 0) throw err(400, 'Update body has no columns');
  for (const column of columns) if (!table.columnNames.has(column)) throw err(400, `column ${table.name}.${column} does not exist`, '42703');
  if (ctx.role !== 'service') {
    if (table.name === 'profiles' && columns.includes('id')) throw err(403, 'permission denied for column profiles.id', '42501');
    if (table.name === 'addresses' && columns.includes('user_id')) throw err(403, 'permission denied for column addresses.user_id', '42501');
  }
  const params = [];
  const sets = columns.map((column) => { params.push(encodeValue(table, column, body[column])); return `${quoteIdent(column)} = $${params.length}`; });
  const where = buildWhere(url, table, ctx, 'update', params);
  let querySql = `update "public".${quoteIdent(table.name)} set ${sets.join(', ')}${where}`;
  if (prefer.representation) querySql += ` returning ${select.sql}`;
  const result = await exec(sql, querySql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.length, result.length);
  if (!prefer.representation) return new Response(null, { status: 204, headers });
  if (wantsObject(request.headers)) {
    if (result.length !== 1) throw err(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.length} rows`);
    return json(200, result[0], headers);
  }
  return json(200, result, headers);
}

async function handleDelete(sql, request, url, table, ctx, prefer, select) {
  const params = [];
  const where = buildWhere(url, table, ctx, 'delete', params);
  let querySql = `delete from "public".${quoteIdent(table.name)}${where}`;
  if (prefer.representation) querySql += ` returning ${select.sql}`;
  const result = await exec(sql, querySql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.length, result.length);
  if (!prefer.representation) return new Response(null, { status: 204, headers });
  return json(200, result, headers);
}

async function handleRpc(sql, request, url, ctx) {
  if (request.method !== 'POST') throw err(405, 'RPC requires POST');
  if (ctx.role !== 'service') throw err(403, 'permission denied for function', '42501');
  const name = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\/rpc\//, '').replace(/\/+$/, ''));
  if (name !== 'decrement_variant_stock') throw err(404, `function public.${name} does not exist`, 'PGRST202');
  const body = await request.json();
  const args = body && typeof body === 'object' ? body : {};
  const result = await exec(sql, 'select public.decrement_variant_stock($1, $2, $3, $4) as result', [args.p_product_id ?? null, args.p_color ?? null, args.p_size ?? null, Number(args.p_qty ?? 0)]);
  return json(200, result[0]?.result ?? null);
}

async function handlePostgrest(sql, request, url, ctx) {
  try {
    const path = url.pathname.replace(/^\/rest\/v1\/?/, '');
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'rpc') return await handleRpc(sql, request, url, ctx);
    if (parts.length !== 1) throw err(404, 'Not found');
    const tableName = decodeURIComponent(parts[0]);
    const table = await getTable(sql, tableName);
    if (!table) throw err(404, `relation "public.${tableName}" does not exist`, '42P01');
    const action = ACTION[request.method];
    if (!action) throw err(405, `Unsupported method ${request.method}`);
    assertAllowed(table, action, ctx);
    const prefer = parsePrefer(request.headers);
    const select = parseSelect(url.searchParams.get('select'), table);
    if (action === 'select') return await handleSelect(sql, request, url, table, ctx, prefer, select);
    if (action === 'insert') return await handleInsert(sql, request, url, table, ctx, prefer, select);
    if (action === 'update') return await handleUpdate(sql, request, url, table, ctx, prefer, select);
    return await handleDelete(sql, request, url, table, ctx, prefer, select);
  } catch (error) {
    const code = error.code ?? 'XX000';
    const status = error.status ?? (code === '23505' ? 409 : code === '23503' ? 409 : code === '23502' ? 400 : code === '23514' ? 400 : code === '22P02' ? 400 : 500);
    return json(status, { code, details: error.details ?? null, hint: null, message: error.message ?? 'Database error' });
  }
}

// ────────────────────────────────────────────────────────────────────────
// Storage (Neon storage_objects + Cloudinary delivery)
// ────────────────────────────────────────────────────────────────────────

function toBytes(value) {
  if (value == null) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === 'string') {
    if (value.startsWith('\\x')) {
      const hex = value.slice(2);
      const out = new Uint8Array(hex.length >> 1);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
    return new TextEncoder().encode(value);
  }
  return new Uint8Array(0);
}

function bytesLength(value) {
  if (value == null) return 0;
  if (typeof value.byteLength === 'number') return value.byteLength;
  if (typeof value.length === 'number') return value.length;
  return toBytes(value).byteLength;
}

function base64ToBytes(input) {
  const comma = input.indexOf(',');
  const raw = input.startsWith('data:') && comma >= 0 ? input.slice(comma + 1) : input;
  const bin = atob(raw.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function guessContentType(name) {
  const ext = String(name).toLowerCase().split('.').pop();
  const map = {
    avif: 'image/avif', gif: 'image/gif', jpeg: 'image/jpeg', jpg: 'image/jpeg',
    png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', pdf: 'application/pdf',
    json: 'application/json', txt: 'text/plain; charset=utf-8',
  };
  return map[ext] || 'application/octet-stream';
}

async function handleStorage(request, url, env, sql) {
  const path = url.pathname.replace(/^\/storage\/v1\/?/, '');
  const parts = path.split('/').filter(Boolean);
  const method = request.method;

  // Public object download: /object/public/<bucket>/<path>
  if (parts[0] === 'object' && (parts[1] === 'public' || parts[1] === 'sign') && parts[2]) {
    if (method !== 'GET' && method !== 'HEAD') return json(405, { error: 'Method not allowed' });
    const bucket = decodeURIComponent(parts[2]);
    const name = decodeURIComponent(parts.slice(3).join('/'));
    if (!name) return json(404, { error: 'Object not found' });

    const rows = await sql.query(
      'select bytes, content_type, is_public from public.storage_objects where bucket = $1 and name = $2 limit 1',
      [bucket, name],
    );
    if (!rows.length) return json(404, { error: 'Object not found' });
    const row = rows[0];
    if (!row.is_public) return json(403, { error: 'Object is not public' });

    const bytes = toBytes(row.bytes);
    return new Response(method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: {
        'Content-Type': row.content_type || guessContentType(name),
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // Upload: POST/PUT /object/<bucket>/<path> (service or signed-in user)
  if (parts[0] === 'object' && parts[1] && parts[1] !== 'public' && parts[1] !== 'sign') {
    if (method !== 'POST' && method !== 'PUT') return json(405, { error: 'Method not allowed' });
    const ctx = await resolveRole(request, env);
    if (ctx.role === 'anon' || ctx.role === 'invalid') return json(403, { error: 'permission denied' });

    const bucket = decodeURIComponent(parts[1]);
    const name = decodeURIComponent(parts.slice(2).join('/'));
    if (!name) return json(400, { error: 'Object name required' });
    const allowed = new Set(['product-images', 'product-images-opt', 'product-images-originals']);
    if (!allowed.has(bucket)) return json(400, { error: `unknown bucket ${bucket}` });

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength === 0) return json(400, { error: 'Empty upload' });
    if (bytes.byteLength > 8 * 1024 * 1024) return json(413, { error: 'File too large (max 8 MB)' });

    const contentType = request.headers.get('content-type') || guessContentType(name);
    const isPublic = bucket !== 'product-images-originals';
    await sql.query(
      `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, updated_at)
       values ($1, $2, $3, $4, $5, now())
       on conflict (bucket, name) do update
         set bytes = excluded.bytes, content_type = excluded.content_type,
             is_public = excluded.is_public, updated_at = now()`,
      [bucket, name, bytes, contentType, isPublic],
    );
    return json(200, { Key: `${bucket}/${name}` });
  }

  if (path === 'cloudinary/status') {
    return json(200, {
      configured: Boolean(env.CLOUDINARY_CLOUD_NAME),
      cloud_name: env.CLOUDINARY_CLOUD_NAME ?? null,
      signed_uploads: Boolean(env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET),
    });
  }
  return json(404, { error: 'Not found' });
}

// ────────────────────────────────────────────────────────────────────────
// Functions (auth, Razorpay checkout, order images)
// ────────────────────────────────────────────────────────────────────────

function sanitizeMobile(value) {
  return String(value ?? '').replace(/\D/g, '').slice(-10);
}

function validMobile(mobile) {
  return /^[6-9]\d{9}$/.test(mobile);
}

function passwordError(password) {
  const p = String(password ?? '');
  if (p.length < 8) return 'Password must be at least 8 characters';
  if (p.length > 128) return 'Password must be at most 128 characters';
  if (!/[A-Za-z]/.test(p)) return 'Password must contain at least one letter';
  if (!/\d/.test(p)) return 'Password must contain at least one number';
  return null;
}

async function authRateLimited(sql, mobile) {
  const rows = await sql.query(
    "select count(*)::int as n from public.auth_rate_limits where mobile = $1 and attempted_at > now() - interval '15 minutes'",
    [mobile],
  );
  return (rows[0]?.n ?? 0) >= 5;
}

async function handleFunctions(request, url, env, ctx, sql, exec) {
  const path = url.pathname.replace(/^\/functions\/v1\/?/, '').replace(/\/+$/, '');
  const method = request.method;
  const publicUrl = String(env.PUBLIC_URL || 'https://www.triosworld.in').replace(/\/+$/, '');

  if (path === 'trios-auth/login') {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    const body = await request.json().catch(() => ({}));
    const mobile = sanitizeMobile(body.mobile);
    const password = String(body.password ?? '');
    if (!validMobile(mobile)) return json(400, { error: 'Enter a valid 10-digit mobile number' });
    if (!password) return json(400, { error: 'Password is required' });
    if (await authRateLimited(sql, mobile)) {
      return json(429, { error: 'Too many login attempts. Please try again in 15 minutes.' });
    }

    const rows = await sql.query(
      `select id, password_hash, full_name, mobile, gender, avatar_url, is_muted, muted_reason, deleted_at
         from public.profiles where mobile = $1 limit 1`,
      [mobile],
    );
    await sql.query('insert into public.auth_rate_limits (mobile) values ($1)', [mobile]);
    const profile = rows[0];
    if (profile?.deleted_at) return json(403, { error: 'This account has been closed. Please contact support.' });
    if (profile?.is_muted) {
      return json(403, {
        error: `This account is temporarily blocked${profile.muted_reason ? `: ${profile.muted_reason}` : '.'} Please contact support.`,
      });
    }

    const storedHash = profile?.password_hash || DUMMY_BCRYPT_HASH;
    const matches = await bcrypt.compare(password, storedHash);
    if (!profile || !profile.password_hash || !matches) {
      return json(401, { error: 'Invalid mobile number or password' });
    }

    await sql.query('delete from public.auth_rate_limits where mobile = $1', [mobile]);
    const session = await issueSession(sql, env, profile.id);
    if (!session) return json(500, { error: 'Could not create session. Please try again.' });
    return json(200, {
      session,
      user: {
        id: profile.id,
        mobile: profile.mobile,
        full_name: profile.full_name,
        gender: profile.gender,
        avatar_url: profile.avatar_url,
      },
    });
  }

  if (path === 'trios-auth/register') {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    const body = await request.json().catch(() => ({}));
    const fullName = String(body.full_name ?? '').trim();
    const mobile = sanitizeMobile(body.mobile);
    const password = String(body.password ?? '');
    const gender = body.gender ? String(body.gender) : null;

    if (!fullName) return json(400, { error: 'Full name is required' });
    if (!validMobile(mobile)) return json(400, { error: 'Enter a valid 10-digit mobile number' });
    const pwdError = passwordError(password);
    if (pwdError) return json(400, { error: pwdError });
    if (gender && !['male', 'female', 'other', 'prefer_not_to_say'].includes(gender)) {
      return json(400, { error: 'Invalid gender value' });
    }
    if (await authRateLimited(sql, mobile)) {
      return json(429, { error: 'Too many attempts. Please try again in 15 minutes.' });
    }
    await sql.query('insert into public.auth_rate_limits (mobile) values ($1)', [mobile]);

    const existing = await sql.query('select id from public.profiles where mobile = $1 limit 1', [mobile]);
    if (existing.length) return json(409, { error: 'An account with this mobile number already exists' });

    const passwordHash = await bcrypt.hash(password, 10);
    const meta = JSON.stringify({ full_name: fullName, mobile, gender });
    let userId;
    try {
      const inserted = await sql.query(
        `insert into auth.users
           (email, phone, encrypted_password, email_confirmed_at, phone_confirmed_at, confirmed_at, raw_user_meta_data)
         values ($1, $2, $3, now(), now(), now(), $4::jsonb)
         returning id`,
        [`${mobile}@auth.triosworld.invalid`, `+91${mobile}`, passwordHash, meta],
      );
      userId = inserted[0].id;
    } catch (error) {
      if (String(error?.code) === '23505') return json(409, { error: 'An account with this mobile number already exists' });
      throw error;
    }

    try {
      await sql.query(
        'insert into public.profiles (id, mobile, full_name, gender, password_hash) values ($1, $2, $3, $4, $5)',
        [userId, mobile, fullName, gender, passwordHash],
      );
    } catch (error) {
      await sql.query('delete from auth.users where id = $1', [userId]);
      throw error;
    }

    await sql.query('delete from public.auth_rate_limits where mobile = $1', [mobile]);
    const session = await issueSession(sql, env, userId);
    return json(200, {
      session,
      user: { id: userId, mobile, full_name: fullName, gender, avatar_url: null },
    });
  }

  if (path === 'trios-auth/reset-request' || path === 'trios-auth/reset-confirm') {
    return json(503, {
      error: 'Password reset is temporarily unavailable. Please contact us on WhatsApp at +91 63838 83727.',
    });
  }

  if (path === 'trios-order-image/upload') {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    const body = await request.json().catch(() => null);
    const data = String(body?.data ?? '');
    const reference = String(body?.reference ?? '').trim();
    if (!data) return json(400, { error: 'Image data is required' });
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(reference)) return json(400, { error: 'Invalid order reference' });

    let bytes;
    try { bytes = base64ToBytes(data); } catch { return json(400, { error: 'Invalid image data' }); }
    if (!bytes.byteLength) return json(400, { error: 'Empty image' });
    if (bytes.byteLength > 4 * 1024 * 1024) return json(413, { error: 'Image too large (max 4 MB)' });

    const name = `orders/${reference}.png`;
    await sql.query(
      `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, updated_at)
       values ('product-images', $1, $2, 'image/png', true, now())
       on conflict (bucket, name) do update
         set bytes = excluded.bytes, content_type = excluded.content_type, is_public = true, updated_at = now()`,
      [name, bytes],
    );
    return json(200, {
      ok: true,
      url: `${publicUrl}/storage/v1/object/public/product-images/${name}`,
    });
  }

  if (path === 'trios-pay' || path.startsWith('trios-pay/')) {
    return await handlePay(request, url, env, ctx, sql, exec);
  }

  if (path === 'trios-admin' || path.startsWith('trios-admin/')) {
    return await handleAdmin(request, url, env, sql);
  }

  return json(404, { error: 'Not found' });
}

// ────────────────────────────────────────────────────────────────────────
// HTTP helpers
// ────────────────────────────────────────────────────────────────────────

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function applyCors(response, request) {
  const origin = request.headers.get('origin');
  if (origin) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Vary', 'Origin');
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.set('Access-Control-Allow-Methods', 'GET,HEAD,POST,PATCH,DELETE,OPTIONS');
    response.headers.set('Access-Control-Allow-Headers', 'Authorization,Content-Type,Prefer,Accept,Range,Content-Range');
    response.headers.set('Access-Control-Expose-Headers', 'Content-Range,Content-Length');
  }
}

// ────────────────────────────────────────────────────────────────────────
// Main fetch handler
// ────────────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    // Apex redirect
    if (host === 'triosworld.in') {
      url.hostname = 'www.triosworld.in';
      return Response.redirect(url.toString(), 308);
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      const res = new Response(null, { status: 204 });
      applyCors(res, request);
      return res;
    }

    // Health
    if (url.pathname === '/health' || url.pathname === '/gateway-health') {
      const res = json(200, {
        ok: true, service: 'triosworld-worker', database: 'neon',
        storage: 'cloudinary', cloudinary: !!env.CLOUDINARY_CLOUD_NAME,
        email: 'resend', email_configured: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL),
      });
      applyCors(res, request); return res;
    }

    const isApi = API_PREFIXES.some(p => url.pathname.startsWith(p));
    if (!isApi) return env.ASSETS.fetch(request);

    try {
      const sql = neon(env.DATABASE_URL);
      const ctx = await resolveRole(request, env);

      if (url.pathname.startsWith('/rest/v1')) {
        const res = await handlePostgrest(sql, request, url, ctx);
        applyCors(res, request); return res;
      }
      if (url.pathname.startsWith('/auth/v1')) {
        const res = await handleAuth(request, url, ctx, sql, env);
        applyCors(res, request); return res;
      }
      if (url.pathname.startsWith('/storage/v1')) {
        const res = await handleStorage(request, url, env, sql);
        applyCors(res, request); return res;
      }
      const res = await handleFunctions(request, url, env, ctx, sql, executionCtx);
      applyCors(res, request); return res;
    } catch (error) {
      const res = json(500, {
        error: 'InternalServerError',
        message: error && error.message ? error.message : 'Unexpected error',
        code: (error && error.code) || 'XX000',
      });
      applyCors(res, request); return res;
    }

    // Static assets
    return env.ASSETS.fetch(request);
  },
};