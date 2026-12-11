/**
 * Shared request handler for the TriosWorld Supabase-compatible gateway.
 *
 * local/server.mjs uses it for the localhost Node server; api/gateway.js uses
 * the same code inside a Vercel Node function, so production and localhost run
 * identical logic.
 */
import { handleAuth } from './auth.mjs';
import { cloudinaryReady } from './cloudinary.mjs';
import { local } from './env.mjs';
import { handleFunction } from './functions.mjs';
import { applyCors, sendJson } from './http.mjs';
import { handlePostgrest } from './postgrest.mjs';
import { resolveRole } from './security.mjs';
import { handleStorage } from './storage.mjs';

export async function handleGatewayRequest(req, res) {
  const started = Date.now();
  applyCors(res, req);

  res.on('finish', () => {
    const path = String(req.url ?? '').split('?')[0];
    console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host || new URL(local.publicUrl).host}`);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }

  const path = url.pathname;

  if (path === '/' || path === '/health' || path === '/gateway-health') {
    sendJson(res, 200, {
      ok: true,
      service: 'triosworld-gateway',
      database: 'neon',
      functions: 'node',
      storage: local.storageDriver,
      cloudinary: cloudinaryReady(),
      publicUrl: local.publicUrl,
    });
    return;
  }

  try {
    if (path.startsWith('/rest/v1')) {
      const ctx = resolveRole(req);
      if (ctx.role === 'invalid') {
        sendJson(res, 401, { code: 'PGRST301', message: 'Invalid authentication token' });
        return;
      }
      await handlePostgrest(req, res, url, ctx);
      return;
    }

    if (path.startsWith('/auth/v1')) {
      await handleAuth(req, res, url, resolveRole(req));
      return;
    }

    if (path.startsWith('/storage/v1')) {
      await handleStorage(req, res, url);
      return;
    }

    if (path.startsWith('/functions/v1')) {
      await handleFunction(req, res, url);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error('gateway error:', error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Gateway error' });
    } else {
      res.end();
    }
  }
}
