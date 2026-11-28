import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { local } from './env.mjs';

const base64url = (value) => Buffer.from(value).toString('base64url');

export function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function signJwt(payload, expiresInSeconds = 60 * 60) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
  };
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify(body));
  const data = `${header}.${claims}`;
  const signature = crypto
    .createHmac('sha256', local.jwtSecret)
    .update(data)
    .digest('base64url');
  return { token: `${data}.${signature}`, expiresAt: body.exp };
}

export function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, claims, signature] = parts;
  const expected = crypto
    .createHmac('sha256', local.jwtSecret)
    .update(`${header}.${claims}`)
    .digest('base64url');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function bearerToken(req) {
  const header = String(req.headers.authorization ?? '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

export function apiKey(req) {
  return String(req.headers.apikey ?? '').trim();
}

/**
 * Resolve the request's effective role. The local anon/service keys are plain
 * strings, not JWTs, exactly like the new Supabase publishable/secret keys.
 */
export function resolveRole(req) {
  const token = bearerToken(req);
  const key = apiKey(req);

  if (token && token === local.serviceKey) return { role: 'service' };
  if (key && key === local.serviceKey && !token) return { role: 'service' };
  if (token && token === local.anonKey) return { role: 'anon' };
  if (key && key === local.anonKey && !token) return { role: 'anon' };

  if (token) {
    const claims = verifyJwt(token);
    if (claims?.sub) {
      return { role: 'authenticated', sub: claims.sub, claims };
    }
    return { role: 'invalid' };
  }

  return { role: 'anon' };
}

export function requireService(ctx) {
  return ctx.role === 'service';
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password, hash) {
  if (!hash) return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}
