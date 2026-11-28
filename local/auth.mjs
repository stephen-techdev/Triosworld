/**
 * Local GoTrue-compatible auth endpoints.
 *
 * The storefront uses the custom trios-auth function for mobile + password
 * sign-in, but supabase-js still drives session storage, refresh, getUser and
 * the admin user calls. Those are the endpoints implemented here.
 */
import { randomUUID } from 'node:crypto';
import { query } from './db.mjs';
import { env, local } from './env.mjs';
import { HttpError, readJson, readJsonOrForm, sendJson } from './http.mjs';
import {
  bearerToken,
  comparePassword,
  hashPassword,
  randomHex,
  signJwt,
  verifyJwt,
} from './security.mjs';

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL_DAYS = 30;

function authError(status, message, code = 'invalid_request') {
  return new HttpError(status, { code: status, error_code: code, msg: message });
}

function publicUser(row) {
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

async function issueSession(row) {
  const sessionId = randomUUID();
  const access = signJwt(
    {
      sub: row.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: row.email ?? undefined,
      phone: row.phone ?? undefined,
      app_metadata: row.raw_app_meta_data ?? {},
      user_metadata: row.raw_user_meta_data ?? {},
      session_id: sessionId,
    },
    ACCESS_TTL,
  );
  const refreshToken = randomHex(32);

  await query(
    `insert into auth.refresh_tokens (token, user_id, expires_at)
     values ($1, $2, now() + ($3 || ' days')::interval)`,
    [refreshToken, row.id, String(REFRESH_TTL_DAYS)],
  );

  return {
    access_token: access.token,
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    expires_at: access.expiresAt,
    refresh_token: refreshToken,
    user: publicUser(row),
  };
}

async function loadUserByToken(token) {
  const claims = verifyJwt(token);
  if (!claims?.sub) return null;
  const result = await query('select * from auth.users where id = $1', [claims.sub]);
  return result.rows[0] ?? null;
}

function isBanned(row) {
  return Boolean(row?.banned_until && new Date(row.banned_until).getTime() > Date.now());
}

async function handlePasswordGrant(body) {
  const password = String(body.password ?? '');
  if (!password) throw authError(400, 'Password is required');

  let row = null;
  if (body.phone) {
    const phone = String(body.phone);
    const digits = phone.replace(/\D/g, '');
    const result = await query(
      `select * from auth.users
        where phone = $1
           or regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = $2
        limit 1`,
      [phone, digits],
    );
    row = result.rows[0] ?? null;
  } else if (body.email) {
    const result = await query('select * from auth.users where lower(email) = lower($1) limit 1', [
      String(body.email),
    ]);
    row = result.rows[0] ?? null;
  } else {
    throw authError(400, 'Email or phone is required');
  }

  if (!row || !row.encrypted_password) {
    // Burn a comparison anyway so timing does not reveal a missing account.
    await comparePassword(password, '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinv');
    throw authError(400, 'Invalid login credentials', 'invalid_credentials');
  }

  if (isBanned(row)) throw authError(400, 'User is banned', 'user_banned');

  const ok = await comparePassword(password, row.encrypted_password);
  if (!ok) throw authError(400, 'Invalid login credentials', 'invalid_credentials');

  await query('update auth.users set last_sign_in_at = now(), updated_at = now() where id = $1', [
    row.id,
  ]);
  row.last_sign_in_at = new Date();
  return issueSession(row);
}

async function handleRefreshGrant(body) {
  const token = String(body.refresh_token ?? '');
  if (!token) throw authError(400, 'Refresh token is required', 'refresh_token_not_found');

  const result = await query(
    `select rt.*, u.*
       from auth.refresh_tokens rt
       join auth.users u on u.id = rt.user_id
      where rt.token = $1
        and rt.revoked_at is null
        and rt.expires_at > now()
      limit 1`,
    [token],
  );
  const row = result.rows[0];
  if (!row) throw authError(400, 'Invalid Refresh Token: Refresh Token Not Found', 'refresh_token_not_found');
  if (isBanned(row)) throw authError(400, 'User is banned', 'user_banned');

  await query('update auth.refresh_tokens set revoked_at = now() where token = $1', [token]);
  return issueSession(row);
}

async function handleGetUser(req, res, ctx) {
  const token = bearerToken(req);
  const row = await loadUserByToken(token);
  if (!row) throw authError(401, 'Invalid token', 'bad_jwt');
  sendJson(res, 200, publicUser(row));
}

async function handleUpdateUser(req, res) {
  const token = bearerToken(req);
  const claims = verifyJwt(token);
  if (!claims?.sub) throw authError(401, 'Invalid token', 'bad_jwt');

  const body = await readJson(req);
  const sets = [];
  const params = [];
  const set = (column, value) => {
    params.push(value);
    sets.push(`"${column}" = $${params.length}`);
  };

  if (body.email !== undefined) set('email', body.email);
  if (body.phone !== undefined) set('phone', body.phone);
  if (body.password) set('encrypted_password', await hashPassword(String(body.password)));
  if (body.data && typeof body.data === 'object') {
    params.push(JSON.stringify(body.data));
    sets.push(`"raw_user_meta_data" = coalesce("raw_user_meta_data", '{}'::jsonb) || $${params.length}::jsonb`);
  }
  if (sets.length === 0) throw authError(400, 'Nothing to update');

  params.push(claims.sub);
  const result = await query(
    `update auth.users set ${sets.join(', ')}, updated_at = now() where id = $${params.length} returning *`,
    params,
  );
  if (!result.rows[0]) throw authError(401, 'User not found', 'user_not_found');
  sendJson(res, 200, { user: publicUser(result.rows[0]) });
}

async function handleLogout(req, res) {
  const token = bearerToken(req);
  const claims = verifyJwt(token);
  if (claims?.sub) {
    await query(
      'update auth.refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null',
      [claims.sub],
    );
  }
  res.writeHead(204);
  res.end();
}

async function handleAdminCreateUser(req, res, ctx) {
  if (ctx.role !== 'service') throw authError(403, 'Administrative privileges required', 'not_admin');

  const body = await readJson(req);
  const email = body.email ? String(body.email).trim().toLowerCase() : null;
  const phone = body.phone ? String(body.phone).trim() : null;
  const password = body.password ? String(body.password) : null;

  if (email) {
    const dup = await query('select id from auth.users where lower(email) = lower($1) limit 1', [email]);
    if (dup.rowCount) throw authError(422, 'A user with this email address has already been registered', 'user_already_exists');
  }
  if (phone) {
    const dup = await query('select id from auth.users where phone = $1 limit 1', [phone]);
    if (dup.rowCount) throw authError(422, 'A user with this phone number has already been registered', 'user_already_exists');
  }

  const encrypted = password ? await hashPassword(password) : null;
  const metadata = body.user_metadata && typeof body.user_metadata === 'object' ? body.user_metadata : {};
  const appMetadata = body.app_metadata && typeof body.app_metadata === 'object' ? body.app_metadata : { provider: 'email', providers: ['email'] };

  const result = await query(
    `insert into auth.users
       (email, encrypted_password, email_confirmed_at, phone, phone_confirmed_at,
        raw_app_meta_data, raw_user_meta_data)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
     returning *`,
    [
      email,
      encrypted,
      body.email_confirm ? new Date() : null,
      phone,
      body.phone_confirm ? new Date() : null,
      JSON.stringify(appMetadata),
      JSON.stringify(metadata),
    ],
  );

  sendJson(res, 200, { user: publicUser(result.rows[0]) });
}

async function handleAdminUpdateUser(req, res, url, ctx) {
  if (ctx.role !== 'service') throw authError(403, 'Administrative privileges required', 'not_admin');

  const id = decodeURIComponent(url.pathname.replace(/^\/auth\/v1\/admin\/users\//, '').replace(/\/+$/, ''));
  if (!id) throw authError(400, 'User id is required');

  const body = await readJson(req);
  const sets = [];
  const params = [];
  const set = (column, value) => {
    params.push(value);
    sets.push(`"${column}" = $${params.length}`);
  };

  if (body.password) set('encrypted_password', await hashPassword(String(body.password)));
  if (body.email !== undefined) {
    set('email', body.email ? String(body.email).trim().toLowerCase() : null);
    if (body.email_confirm) set('email_confirmed_at', new Date());
  }
  if (body.phone !== undefined) {
    set('phone', body.phone ? String(body.phone).trim() : null);
    if (body.phone_confirm) set('phone_confirmed_at', new Date());
  }
  if (body.user_metadata && typeof body.user_metadata === 'object') {
    params.push(JSON.stringify(body.user_metadata));
    sets.push(`"raw_user_meta_data" = coalesce("raw_user_meta_data", '{}'::jsonb) || $${params.length}::jsonb`);
  }
  if (body.app_metadata && typeof body.app_metadata === 'object') {
    params.push(JSON.stringify(body.app_metadata));
    sets.push(`"raw_app_meta_data" = coalesce("raw_app_meta_data", '{}'::jsonb) || $${params.length}::jsonb`);
  }
  if (body.data && typeof body.data === 'object') {
    params.push(JSON.stringify(body.data));
    sets.push(`"raw_user_meta_data" = coalesce("raw_user_meta_data", '{}'::jsonb) || $${params.length}::jsonb`);
  }
  if (body.ban_duration !== undefined) {
    const duration = String(body.ban_duration ?? '').trim();
    if (!duration || duration === 'none') {
      sets.push('"banned_until" = null');
    } else {
      params.push(duration);
      sets.push(`"banned_until" = now() + $${params.length}::interval`);
    }
  }
  if (body.password || body.email !== undefined || body.phone !== undefined) {
    sets.push('"updated_at" = now()');
  }
  if (sets.length === 0) throw authError(400, 'Nothing to update');

  params.push(id);
  const result = await query(
    `update auth.users set ${sets.join(', ')} where id = $${params.length} returning *`,
    params,
  );
  if (!result.rows[0]) throw authError(404, 'User not found', 'user_not_found');
  sendJson(res, 200, { user: publicUser(result.rows[0]) });
}

async function handleAdminDeleteUser(req, res, url, ctx) {
  if (ctx.role !== 'service') throw authError(403, 'Administrative privileges required', 'not_admin');
  const id = decodeURIComponent(url.pathname.replace(/^\/auth\/v1\/admin\/users\//, '').replace(/\/+$/, ''));
  if (!id) throw authError(400, 'User id is required');
  await query('delete from auth.users where id = $1', [id]);
  sendJson(res, 200, { user: { id } });
}

function handleAuthorize(req, res, url) {
  const site = String(env.VITE_SITE_URL || local.publicUrl || 'http://localhost:5173').replace(/\/+$/, '');
  const message = encodeURIComponent('Google sign-in is not enabled for this store yet.');
  res.writeHead(302, { Location: `${site}/login?error=${message}` });
  res.end();
}

function handleSettings(res) {
  // Mirrors the production Supabase project: Google is switched off, email
  // sign-in (the synthetic e-mail behind mobile/password auth) is on.
  sendJson(res, 200, {
    external: {
      google: env.GOOGLE_OAUTH_ENABLED === 'true',
      email: true,
      phone: false,
    },
    disable_signup: false,
    autoconfirm: true,
    sms: { enable_signup: false },
  });
}

export async function handleAuth(req, res, url, ctx) {
  try {
    const path = url.pathname.replace(/^\/auth\/v1\/?/, '');

    if (path === '' || path === 'health') {
      sendJson(res, 200, { version: 'local', name: 'triosworld-gateway-auth' });
      return;
    }

    if (path === 'settings' && req.method === 'GET') {
      handleSettings(res);
      return;
    }

    if (path === 'authorize' && req.method === 'GET') {
      handleAuthorize(req, res, url);
      return;
    }

    if (path === 'token' && req.method === 'POST') {
      const grant = url.searchParams.get('grant_type');
      const body = await readJsonOrForm(req);
      if (grant === 'password') {
        sendJson(res, 200, await handlePasswordGrant(body));
        return;
      }
      if (grant === 'refresh_token') {
        sendJson(res, 200, await handleRefreshGrant(body));
        return;
      }
      throw authError(400, `Unsupported grant_type ${grant ?? ''}`, 'unsupported_grant_type');
    }

    if (path === 'user' && req.method === 'GET') {
      await handleGetUser(req, res, ctx);
      return;
    }
    if (path === 'user' && req.method === 'PUT') {
      await handleUpdateUser(req, res);
      return;
    }

    if (path === 'logout' && req.method === 'POST') {
      await handleLogout(req, res);
      return;
    }

    if (path === 'admin/users' && req.method === 'POST') {
      await handleAdminCreateUser(req, res, ctx);
      return;
    }
    if (path.startsWith('admin/users/') && req.method === 'PUT') {
      await handleAdminUpdateUser(req, res, url, ctx);
      return;
    }
    if (path.startsWith('admin/users/') && req.method === 'DELETE') {
      await handleAdminDeleteUser(req, res, url, ctx);
      return;
    }

    throw authError(404, 'Not found', 'not_found');
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status ?? 500, error.body ?? { msg: error.message });
      return;
    }
    console.error('auth error:', error);
    sendJson(res, 500, { code: 500, error_code: 'unexpected_failure', msg: error.message ?? 'Auth error' });
  }
}
