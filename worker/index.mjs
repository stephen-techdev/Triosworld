/**
 * TriosWorld edge worker.
 *
 * Serves the built storefront from Cloudflare Workers Static Assets and
 * forwards the Supabase-compatible API to the Node gateway, which still runs
 * on Vercel under api.triosworld.in.
 *
 * Why the API is not in this worker yet: the gateway is built around Node's
 * `req`/`res` streams and the `pg` TCP driver. Moving it here is a separate
 * change; until then the browser keeps talking to one origin (www) and this
 * worker streams the four API prefixes to the same functions the site used
 * before the Cloudflare move, so checkout, auth and storage behave identically.
 */
const API_PREFIXES = ['/rest/v1/', '/auth/v1/', '/storage/v1/', '/functions/v1/'];

function wantsApi(pathname) {
  if (pathname === '/health' || pathname === '/gateway-health') return true;
  return API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * Forward one API request to the Node gateway.
 *
 * The public origin stays in `Origin` (the payment function checks it), the
 * client IP is forwarded so the gateway can still log/rate-limit per visitor,
 * and redirects are passed through untouched rather than followed. Response
 * headers are copied with the API hostname rewritten out of `Location`, so a
 * redirect from the gateway never leaks `api.triosworld.in` to a browser.
 */
async function proxyToGateway(request, url, env) {
  const origin = env.API_ORIGIN || 'https://api.triosworld.in';

  // /gateway-health exists on the gateway but has no Vercel rewrite; the
  // function is reachable through the documented /api/gateway.js entry.
  let target;
  if (url.pathname === '/gateway-health') {
    target = new URL('/api/gateway.js?__gateway_path=/gateway-health', origin);
  } else {
    target = new URL(url.pathname + url.search, origin);
  }

  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('content-length');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', 'https');
  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) headers.set('x-real-ip', clientIp);

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }

  const response = await fetch(target, init);
  const out = new Headers(response.headers);

  const location = out.get('location');
  if (location && location.startsWith(origin)) {
    out.set('location', location.replace(origin, url.origin));
  }

  // Cookies must belong to the public host, never to the API host.
  const cookies = typeof out.getSetCookie === 'function' ? out.getSetCookie() : [];
  if (cookies.length > 0) {
    out.delete('set-cookie');
    for (const cookie of cookies) {
      out.append(
        'set-cookie',
        cookie.replace(/;\s*Domain=[^;]+/i, ''),
      );
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: out,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    // One canonical public host. The apex keeps working, but every page,
    // cookie and payment origin lives on www.
    if (host === 'triosworld.in') {
      url.hostname = 'www.triosworld.in';
      return Response.redirect(url.toString(), 308);
    }

    if (wantsApi(url.pathname)) {
      return proxyToGateway(request, url, env);
    }

    // Everything else is a static asset. `not_found_handling` in
    // wrangler.toml serves index.html for client-side routes.
    return env.ASSETS.fetch(request);
  },
};
