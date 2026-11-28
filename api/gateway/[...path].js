/**
 * Vercel Node catch-all function exposing the Supabase-compatible Neon gateway.
 *
 * vercel.json rewrites /rest/v1, /auth/v1, /storage/v1 and /functions/v1 to
 * this function. The application keeps its existing supabase-js URLs, so no
 * client code change and no cross-origin call is needed on the live site.
 */
import { handleGatewayRequest } from '../../local/handler.mjs';

export const config = {
  runtime: 'nodejs',
  maxDuration: 60,
};

const PREFIX = '/api/gateway';

export default async function handler(req, res) {
  const original = String(req.url ?? '/');
  req.url = original.startsWith(PREFIX) ? original.slice(PREFIX.length) || '/' : original;
  return handleGatewayRequest(req, res);
}
