/**
 * TriosWorld local backend gateway.
 *
 *   node local/server.mjs
 *
 * Serves the Supabase-compatible URLs the app already uses:
 *   /rest/v1      PostgREST over Neon
 *   /auth/v1      local sessions and admin user calls
 *   /storage/v1   Neon-backed files (or local files in file mode)
 *   /functions/v1 the existing Deno edge functions, bundled for Node
 */
import http from 'node:http';
import { local } from './env.mjs';
import { handleGatewayRequest } from './handler.mjs';

const server = http.createServer(handleGatewayRequest);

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
  console.log('  /storage/v1 -> Neon-backed files');
  console.log('  /functions/v1 -> existing edge functions (Node)');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
