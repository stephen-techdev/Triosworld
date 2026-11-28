/**
 * Vercel Node function exposing the Supabase-compatible Neon gateway.
 *
 * vercel.json rewrites /rest/v1, /auth/v1, /storage/v1 and /functions/v1 to
 * this exact function with the original path in __gateway_path. Vercel's
 * generated catch-all file route only matches one segment here, so passing the
 * path as a query parameter keeps every Supabase-compatible depth working.
 */
import { handleGatewayRequest } from '../local/handler.mjs';

export const config = {
  runtime: 'nodejs',
  maxDuration: 60,
};

export default async function handler(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const gatewayPath = url.searchParams.get('__gateway_path') || '/';
  url.searchParams.delete('__gateway_path');
  req.url = `${gatewayPath}${url.search}`;
  return handleGatewayRequest(req, res);
}
