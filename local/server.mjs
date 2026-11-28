/**
 * TriosWorld local backend gateway.
 *
 *   node local/server.mjs
 *
 * Serves the Supabase-compatible URLs the app already uses:
 *   /rest/v1      PostgREST over Neon
 *   /auth/v1      local sessions and admin user calls
 *   /storage/v1   local files
 *   /functions/v1 the existing Deno edge functions, bundled for Node
 */
import http from 'node:http';
import { handleAuth } from './auth.mjs';
import { local } from './env.mjs';
import { handleFunction } from './functions.mjs';
import { applyCors, sendJson } from './http.mjs';
import { handlePostgrest } from './postgrest.mjs';
import { resolveRole } from './security.mjs';
import { handleStorage } from './storage.mjs';

const server = http.createServer(async (req, res) => {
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
    url = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }

  const path = url.pathname;

  if (path === '/' || path === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'triosworld-local-gateway',
      database: 'neon',
      functions: 'node',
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
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${local.port} is already in use. Stop the other process or set LOCAL_PORT.`);
  } else {
    console.error('Local gateway error:', error);
  }
  process.exitCode = 1;
});

server.listen(local.port, () => {
  console.log(`TriosWorld local gateway listening on ${local.supabaseUrl}`);
  console.log('  /rest/v1  -> Neon Postgres');
  console.log('  /auth/v1  -> local sessions');
  console.log('  /storage/v1 -> local files');
  console.log('  /functions/v1 -> existing edge functions (Node)');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
