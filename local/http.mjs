import { Buffer } from 'node:buffer';
import { local } from './env.mjs';

export class HttpError extends Error {
  constructor(status, body) {
    super(typeof body === 'string' ? body : body?.message ?? 'Request failed');
    this.status = status;
    this.body = body;
  }
}

export function corsHeaders(req) {
  // Echo the browser's preflight list so every supabase-js version passes,
  // including headers newer than this file (e.g. x-supabase-api-version).
  const requested = req?.headers?.['access-control-request-headers'];
  const origin = String(req?.headers?.origin ?? '').replace(/\/+$/, '');
  const allowed = local.allowedOrigins;
  let allowOrigin = '*';

  if (allowed.length > 0) {
    // Never reflect an unknown origin in production. Returning the first
    // allowed origin makes the browser block a disallowed caller outright.
    allowOrigin = origin && allowed.includes(origin) ? origin : allowed[0];
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      requested ||
      'Content-Type, Authorization, apikey, x-client-info, x-upsert, x-cleanup-secret, Prefer, Accept, Accept-Profile, Content-Profile, Range, X-Client-Info',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Content-Type',
    Vary: 'Origin',
  };
}

export function applyCors(res, req) {
  for (const [key, value] of Object.entries(corsHeaders(req))) res.setHeader(key, value);
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = data === undefined ? '' : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function sendEmpty(res, status, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Length': '0', ...extraHeaders });
  res.end();
}

export async function readRaw(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, { message: 'Request body too large' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  const raw = await readRaw(req);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, { message: 'Invalid JSON body' });
  }
}

/** GoTrue accepts JSON, but some clients still post form-encoded bodies. */
export async function readJsonOrForm(req) {
  const raw = await readRaw(req);
  if (raw.length === 0) return {};
  const text = raw.toString('utf8');
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, { message: 'Invalid request body' });
  }
}

export function queryParam(url, name, fallback = '') {
  return url.searchParams.get(name) ?? fallback;
}
