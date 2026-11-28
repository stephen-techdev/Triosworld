/**
 * A small PostgREST-compatible layer over Neon.
 *
 * The storefront and the edge functions use a predictable subset of
 * supabase-js: select / insert / update / upsert / delete, eq/neq/gt/gte/lt/
 * lte/in/is/ilike, or(...), order, limit, offset, count=exact, single,
 * maybeSingle and the decrement_variant_stock RPC.
 *
 * Everything is parameterised. Table and column names are validated against
 * information_schema before they are quoted, so a URL can never inject SQL.
 */
import { getTable, isJsonColumn, query } from './db.mjs';
import { HttpError, readJson, sendJson } from './http.mjs';

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns', 'or', 'and']);

// What each role may do. Service is unrestricted; the browser roles follow the
// RLS intent of the original Supabase policies.
const POLICIES = {
  products: { anon: ['select'], authenticated: ['select'] },
  product_overrides: { anon: ['select'], authenticated: ['select'] },
  store_settings: { anon: ['select'], authenticated: ['select'] },
  feedback: { anon: ['insert'], authenticated: ['insert'] },
  profiles: { authenticated: ['select', 'update'] },
  addresses: { authenticated: ['select', 'insert', 'update', 'delete'] },
  orders: { authenticated: ['select'] },
};

const ACTION = {
  GET: 'select',
  HEAD: 'select',
  POST: 'insert',
  PATCH: 'update',
  DELETE: 'delete',
};

function fail(status, message, code = 'PGRST100', details = null) {
  return new HttpError(status, { code, details, hint: null, message });
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function splitTopLevel(input, separator = ',') {
  const out = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
      continue;
    }
    if (!quoted) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === separator && depth === 0) {
        out.push(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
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
  const names = splitTopLevel(text).map((part) => part.trim());
  const columns = [];
  for (const name of names) {
    if (name === '*') return { sql: '*', columns: null };
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
      throw fail(400, `Unsupported select expression "${name}"`);
    }
    if (!table.columnNames.has(name)) {
      throw fail(400, `column ${table.name}.${name} does not exist`, '42703');
    }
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
    if (!table.columnNames.has(column)) {
      throw fail(400, `column ${table.name}.${column} does not exist`, '42703');
    }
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
  if (rest.toLowerCase().startsWith('not.')) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot = rest.indexOf('.');
  if (dot < 0) throw fail(400, `Invalid filter for ${column}: ${spec}`);
  const op = rest.slice(0, dot).toLowerCase();
  const value = rest.slice(dot + 1);

  if (op === 'is') {
    const target = value.toLowerCase();
    if (target === 'null') return `${columnSql} is${negate ? ' not' : ''} null`;
    if (target === 'true' || target === 'false') {
      return `${columnSql} is${negate ? ' not' : ''} ${target}`;
    }
    throw fail(400, `Unsupported is filter for ${column}: ${value}`);
  }

  if (op === 'in') {
    const list = parseList(value);
    if (list.length === 0) return negate ? 'true' : 'false';
    const placeholders = list.map((item) => {
      params.push(item);
      return `$${params.length}`;
    });
    return `${columnSql} ${negate ? 'not ' : ''}in (${placeholders.join(', ')})`;
  }

  const operators = {
    eq: '=',
    neq: '<>',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
    like: 'like',
    ilike: 'ilike',
  };
  const sqlOp = operators[op];
  if (!sqlOp) throw fail(400, `Unsupported filter operator "${op}"`);

  let parsed = unquote(value);
  if (parsed === 'null') {
    return `${columnSql} is${negate ? ' not' : ''} null`;
  }
  if (parsed === 'true' || parsed === 'false') {
    // Let PostgreSQL cast the literal to the column's real type.
  }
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
    if (dot < 0) throw fail(400, `Invalid or() filter: ${part}`);
    const column = part.slice(0, dot).trim();
    if (!table.columnNames.has(column)) {
      throw fail(400, `column ${table.name}.${column} does not exist`, '42703');
    }
    return buildCondition(quoteIdent(column), part.slice(dot + 1), params, table, column);
  });
  return `(${conditions.join(' or ')})`;
}

function buildWhere(url, table, ctx, action, params) {
  const conditions = [];

  // Row-level scoping for the browser roles.
  if (ctx.role !== 'service') {
    if (table.name === 'profiles') conditions.push(`${quoteIdent('id')} = $${params.push(ctx.sub)}`);
    if (table.name === 'addresses') conditions.push(`${quoteIdent('user_id')} = $${params.push(ctx.sub)}`);
    if (table.name === 'orders') conditions.push(`${quoteIdent('user_id')} = $${params.push(ctx.sub)}`);
  }

  for (const [key, value] of url.searchParams) {
    if (RESERVED.has(key)) continue;
    if (key === 'or' || key === 'and') continue;
    if (!table.columnNames.has(key)) {
      throw fail(400, `column ${table.name}.${key} does not exist`, '42703');
    }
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
      if (dot < 0) throw fail(400, `Invalid and() filter: ${part}`);
      const column = part.slice(0, dot);
      if (!table.columnNames.has(column)) {
        throw fail(400, `column ${table.name}.${column} does not exist`, '42703');
      }
      conditions.push(buildCondition(quoteIdent(column), part.slice(dot + 1), params, table, column));
    }
  }

  return conditions.length ? ` where ${conditions.join(' and ')}` : '';
}

function assertAllowed(table, action, ctx) {
  if (ctx.role === 'service') return;
  const allowed = POLICIES[table.name]?.[ctx.role] ?? [];
  if (!allowed.includes(action)) {
    throw fail(403, `permission denied for table ${table.name}`, '42501');
  }
  if (ctx.role === 'authenticated' && !ctx.sub) {
    throw fail(401, 'JWT subject missing', 'PGRST301');
  }
}

function encodeValue(table, column, value) {
  if (value === null || value === undefined) return value;
  if (isJsonColumn(table, column) && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

function parsePrefer(req) {
  const raw = String(req.headers.prefer ?? '');
  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  const set = new Set(parts);
  return {
    representation: set.has('return=representation'),
    missingDefault: set.has('missing=default'),
    mergeDuplicates: set.has('resolution=merge-duplicates'),
    ignoreDuplicates: set.has('resolution=ignore-duplicates'),
    count: parts.find((part) => part.startsWith('count='))?.slice(6) ?? '',
  };
}

function wantsObject(req) {
  return String(req.headers.accept ?? '').includes('application/vnd.pgrst.object+json');
}

function contentRange(offset, returned, count) {
  const end = returned > 0 ? offset + returned - 1 : 0;
  const range = returned > 0 ? `${offset}-${end}` : '*';
  return `${range}/${count}`;
}

function postgrestError(error) {
  if (error instanceof HttpError) return error;
  const code = error?.code ?? '';
  if (code === '23505') return new HttpError(409, { code, details: error.detail, hint: null, message: error.message });
  if (code === '23503') return new HttpError(409, { code, details: error.detail, hint: null, message: error.message });
  if (code === '23502') return new HttpError(400, { code, details: error.detail, hint: null, message: error.message });
  if (code === '23514') return new HttpError(400, { code, details: error.detail, hint: null, message: error.message });
  if (code === '22P02') return new HttpError(400, { code, details: error.detail, hint: null, message: error.message });
  return new HttpError(500, {
    code: code || 'XX000',
    details: error?.detail ?? null,
    hint: error?.hint ?? null,
    message: error?.message ?? 'Database error',
  });
}

async function handleSelect(req, res, url, table, ctx, prefer, select) {
  const params = [];
  const where = buildWhere(url, table, ctx, 'select', params);
  const order = parseOrder(url.searchParams.get('order'), table);
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  const limit = limitRaw === null ? null : Math.max(0, Number(limitRaw) || 0);
  const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

  let total = null;
  if (prefer.count) {
    const countResult = await query(
      `select count(*)::int as n from "public".${quoteIdent(table.name)}${where}`,
      params,
    );
    total = countResult.rows[0]?.n ?? 0;
  }

  let sql = `select ${select.sql} from "public".${quoteIdent(table.name)}${where}${order}`;
  if (limit !== null) sql += ` limit ${limit}`;
  if (offset > 0) sql += ` offset ${offset}`;

  const result = await query(sql, params);
  const headers = {};
  if (total !== null) headers['Content-Range'] = contentRange(offset, result.rowCount, total);

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }

  if (wantsObject(req)) {
    if (result.rowCount === 0) {
      throw fail(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', 'The result contains 0 rows');
    }
    if (result.rowCount > 1) {
      throw fail(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.rowCount} rows`);
    }
    sendJson(res, 200, result.rows[0], headers);
    return;
  }

  sendJson(res, 200, result.rows, headers);
}

async function handleInsert(req, res, url, table, ctx, prefer, select) {
  const body = await readJson(req);
  const rows = Array.isArray(body) ? body : [body];
  if (rows.length === 0) {
    sendJson(res, 201, prefer.representation ? [] : undefined);
    return;
  }

  const columns = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw fail(400, 'Insert body must be an object or an array of objects');
    }
    for (const key of Object.keys(row)) {
      if (!table.columnNames.has(key)) {
        throw fail(400, `column ${table.name}.${key} does not exist`, '42703');
      }
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  if (columns.length === 0) throw fail(400, 'Insert body has no columns');

  // The browser never chooses whose address row it writes.
  if (ctx.role !== 'service' && table.name === 'addresses') {
    if (!seen.has('user_id')) {
      columns.push('user_id');
      seen.add('user_id');
    }
    for (const row of rows) row.user_id = ctx.sub;
  }

  const params = [];
  const valuesSql = rows.map((row) => {
    const cells = columns.map((column) => {
      if (!Object.prototype.hasOwnProperty.call(row, column)) {
        return prefer.missingDefault ? 'default' : 'null';
      }
      params.push(encodeValue(table, column, row[column]));
      return `$${params.length}`;
    });
    return `(${cells.join(', ')})`;
  });

  const onConflictRaw = url.searchParams.get('on_conflict');
  const conflictColumns = onConflictRaw
    ? splitTopLevel(onConflictRaw).map(unquote)
    : table.primaryKey;
  for (const column of conflictColumns) {
    if (!table.columnNames.has(column)) {
      throw fail(400, `column ${table.name}.${column} does not exist`, '42703');
    }
  }

  let sql = `insert into "public".${quoteIdent(table.name)} (${columns.map(quoteIdent).join(', ')}) values ${valuesSql.join(', ')}`;

  if (prefer.mergeDuplicates || prefer.ignoreDuplicates) {
    if (conflictColumns.length === 0) {
      throw fail(400, `no primary key or on_conflict target for ${table.name}`);
    }
    sql += ` on conflict (${conflictColumns.map(quoteIdent).join(', ')})`;
    if (prefer.ignoreDuplicates) {
      sql += ' do nothing';
    } else {
      const updatable = columns.filter((column) => !conflictColumns.includes(column));
      sql += updatable.length
        ? ` do update set ${updatable.map((column) => `${quoteIdent(column)} = excluded.${quoteIdent(column)}`).join(', ')}`
        : ' do nothing';
    }
  }

  if (prefer.representation) sql += ` returning ${select.sql}`;

  const result = await query(sql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.rowCount, result.rowCount);

  if (!prefer.representation) {
    res.writeHead(201, headers);
    res.end();
    return;
  }

  if (wantsObject(req)) {
    if (result.rowCount !== 1) {
      throw fail(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.rowCount} rows`);
    }
    sendJson(res, 201, result.rows[0], headers);
    return;
  }
  sendJson(res, 201, result.rows, headers);
}

async function handleUpdate(req, res, url, table, ctx, prefer, select) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw fail(400, 'Update body must be an object');
  }

  const columns = Object.keys(body);
  if (columns.length === 0) throw fail(400, 'Update body has no columns');
  for (const column of columns) {
    if (!table.columnNames.has(column)) {
      throw fail(400, `column ${table.name}.${column} does not exist`, '42703');
    }
  }

  // Browser users may not move a row to another owner or change its id.
  if (ctx.role !== 'service') {
    if (table.name === 'profiles' && columns.includes('id')) {
      throw fail(403, 'permission denied for column profiles.id', '42501');
    }
    if (table.name === 'addresses' && columns.includes('user_id')) {
      throw fail(403, 'permission denied for column addresses.user_id', '42501');
    }
  }

  const params = [];
  const sets = columns.map((column) => {
    params.push(encodeValue(table, column, body[column]));
    return `${quoteIdent(column)} = $${params.length}`;
  });
  const where = buildWhere(url, table, ctx, 'update', params);

  let sql = `update "public".${quoteIdent(table.name)} set ${sets.join(', ')}${where}`;
  if (prefer.representation) sql += ` returning ${select.sql}`;

  const result = await query(sql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.rowCount, result.rowCount);

  if (!prefer.representation) {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (wantsObject(req)) {
    if (result.rowCount !== 1) {
      throw fail(406, 'JSON object requested, multiple (or no) rows returned', 'PGRST116', `The result contains ${result.rowCount} rows`);
    }
    sendJson(res, 200, result.rows[0], headers);
    return;
  }
  sendJson(res, 200, result.rows, headers);
}

async function handleDelete(req, res, url, table, ctx, prefer, select) {
  const params = [];
  const where = buildWhere(url, table, ctx, 'delete', params);
  let sql = `delete from "public".${quoteIdent(table.name)}${where}`;
  if (prefer.representation) sql += ` returning ${select.sql}`;

  const result = await query(sql, params);
  const headers = {};
  if (prefer.count) headers['Content-Range'] = contentRange(0, result.rowCount, result.rowCount);

  if (!prefer.representation) {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  sendJson(res, 200, result.rows, headers);
}

async function handleRpc(req, res, url, ctx) {
  if (req.method !== 'POST') throw fail(405, 'RPC requires POST');
  if (ctx.role !== 'service') throw fail(403, 'permission denied for function', '42501');

  const name = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\/rpc\//, '').replace(/\/+$/, ''));
  if (name !== 'decrement_variant_stock') {
    throw fail(404, `function public.${name} does not exist`, 'PGRST202');
  }

  const body = await readJson(req);
  const args = body && typeof body === 'object' ? body : {};
  const result = await query(
    'select public.decrement_variant_stock($1, $2, $3, $4) as result',
    [
      args.p_product_id ?? null,
      args.p_color ?? null,
      args.p_size ?? null,
      Number(args.p_qty ?? 0),
    ],
  );
  sendJson(res, 200, result.rows[0]?.result ?? null);
}

export async function handlePostgrest(req, res, url, ctx) {
  try {
    const path = url.pathname.replace(/^\/rest\/v1\/?/, '');
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'rpc') {
      await handleRpc(req, res, url, ctx);
      return;
    }
    if (parts.length !== 1) throw fail(404, 'Not found');

    const tableName = decodeURIComponent(parts[0]);
    const table = await getTable(tableName);
    if (!table) throw fail(404, `relation "public.${tableName}" does not exist`, '42P01');

    const action = ACTION[req.method];
    if (!action) throw fail(405, `Unsupported method ${req.method}`);
    assertAllowed(table, action, ctx);

    const prefer = parsePrefer(req);
    const select = parseSelect(url.searchParams.get('select'), table);

    if (action === 'select') await handleSelect(req, res, url, table, ctx, prefer, select);
    else if (action === 'insert') await handleInsert(req, res, url, table, ctx, prefer, select);
    else if (action === 'update') await handleUpdate(req, res, url, table, ctx, prefer, select);
    else await handleDelete(req, res, url, table, ctx, prefer, select);
  } catch (error) {
    const mapped = postgrestError(error);
    sendJson(res, mapped.status ?? 500, mapped.body ?? { message: mapped.message });
  }
}
