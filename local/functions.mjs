/**
 * Runs the existing Supabase edge functions under Node.
 *
 * Each function is bundled with esbuild (the same parser used by
 * scripts/check-functions.mjs) so the Deno-only `npm:` specifiers resolve to
 * the installed packages. A small Deno shim supplies env access and captures
 * the handler registered by Deno.serve.
 */
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { env, readEnvFile, local } from './env.mjs';
import { HttpError, readRaw, sendJson } from './http.mjs';

const FUNCTIONS_DIR = resolve(local.root, 'supabase', 'functions');
const BUILD_DIR = resolve(local.root, 'local', '.build');

// Literal dynamic imports are needed so Vercel's function tracer includes the
// prebuilt bundles in the lambda. They only run after installDeno() below.
const PREBUILT_FUNCTIONS = {
  'trios-admin': () => import('./.build/trios-admin.mjs'),
  'trios-auth': () => import('./.build/trios-auth.mjs'),
  'trios-order-image': () => import('./.build/trios-order-image.mjs'),
  'trios-pay': () => import('./.build/trios-pay.mjs'),
};

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const fileEnv = readEnvFile(resolve(local.root, '.env.neon.local'));
const functionEnv = {
  ...fileEnv,
  ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
  SUPABASE_URL: local.publicUrl.replace(/\/+$/, ''),
  SUPABASE_ANON_KEY: local.anonKey,
  SUPABASE_SERVICE_ROLE_KEY: local.serviceKey,
  ADMIN_SESSION_SECRET: local.adminSessionSecret,
  PAYMENT_DEMO_MODE: env.PAYMENT_DEMO_MODE || 'true',
  CHECKOUT_ORIGIN: env.CHECKOUT_ORIGIN || 'http://localhost:5173',
};

let capturedHandler = null;

function installDeno() {
  if (globalThis.Deno?.env?.get) return;
  globalThis.Deno = {
    env: {
      get(key) {
        return Object.prototype.hasOwnProperty.call(functionEnv, key) ? functionEnv[key] : undefined;
      },
      set(key, value) {
        functionEnv[key] = String(value);
      },
      has(key) {
        return Object.prototype.hasOwnProperty.call(functionEnv, key);
      },
      delete(key) {
        delete functionEnv[key];
      },
      toObject() {
        return { ...functionEnv };
      },
    },
    serve(handlerOrOptions, maybeHandler) {
      capturedHandler =
        typeof handlerOrOptions === 'function' ? handlerOrOptions : maybeHandler;
      return {
        finished: Promise.resolve(),
        shutdown: async () => undefined,
        ref() {},
        unref() {},
        addr: { transport: 'tcp', hostname: '127.0.0.1', port: local.port },
      };
    },
    cwd: () => local.root,
    args: [],
    exit(code = 0) {
      throw new Error(`Deno.exit(${code})`);
    },
    version: { deno: 'local', v8: process.versions.v8, typescript: '5' },
  };
}

const npmPlugin = {
  name: 'npm-specifiers',
  setup(build) {
    build.onResolve({ filter: /^npm:/ }, (args) => {
      let specifier = args.path.slice(4);
      const versionAt = specifier.lastIndexOf('@');
      if (versionAt > 0) specifier = specifier.slice(0, versionAt);
      return { path: specifier, external: true };
    });
  },
};

const buildCache = new Map();
let loadChain = Promise.resolve();

async function newestSourceMtime() {
  let newest = 0;
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        await walk(full);
      } else if (entry.name.endsWith('.ts')) {
        const info = await stat(full);
        if (info.mtimeMs > newest) newest = info.mtimeMs;
      }
    }
  };
  try {
    await walk(FUNCTIONS_DIR);
  } catch (error) {
    // Vercel only ships the prebuilt bundles, not the TypeScript source tree.
    if (error?.code !== 'ENOENT') throw error;
  }
  return newest;
}

async function ensureBundle(slug) {
  if (!/^[a-z0-9-]+$/.test(slug)) throw new HttpError(404, { error: 'Function not found' });

  const entry = resolve(FUNCTIONS_DIR, slug, 'index.ts');
  const outfile = resolve(BUILD_DIR, `${slug}.mjs`);

  // On Vercel there is no TypeScript source tree; newestSourceMtime() returns 0
  // and the prebuilt bundle is used as-is. Locally, rebuild when source changed.
  let newest = 0;
  try {
    await stat(entry);
    newest = await newestSourceMtime();
  } catch {
    newest = 0;
  }

  let bundleMtime = 0;
  try {
    bundleMtime = (await stat(outfile)).mtimeMs;
  } catch {
    bundleMtime = 0;
  }

  const cached = buildCache.get(slug);
  if (cached && cached.newest === newest) return cached;

  if (newest > bundleMtime) {
    await esbuild.build({
      absWorkingDir: local.root,
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      logLevel: 'silent',
      plugins: [npmPlugin],
    });
  } else if (!bundleMtime) {
    throw new HttpError(404, { error: `Function ${slug} not found` });
  }

  const info = {
    outfile,
    newest,
    loadedAt: 0,
    handler: null,
  };
  buildCache.set(slug, info);
  return info;
}

async function loadFunction(slug) {
  const run = async () => {
    const info = await ensureBundle(slug);
    if (info.handler) return info.handler;

    installDeno();
    capturedHandler = null;
    const prebuilt = PREBUILT_FUNCTIONS[slug];
    if (prebuilt) {
      await prebuilt();
    } else {
      const url = `${pathToFileURL(info.outfile).href}?v=${info.newest}-${randomUUID()}`;
      await import(url);
    }
    if (typeof capturedHandler !== 'function') {
      throw new Error(`Function ${slug} did not register a Deno.serve handler`);
    }
    info.handler = capturedHandler;
    info.loadedAt = Date.now();
    return info.handler;
  };

  const next = loadChain.then(run, run);
  loadChain = next.catch(() => undefined);
  return next;
}

function toRequest(req, body) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value || HOP_BY_HOP.has(key)) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  const init = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = body;
  return new Request(`${local.publicUrl.replace(/\/+$/, '')}${req.url}`, init);
}

export async function handleFunction(req, res, url) {
  const slug = decodeURIComponent(url.pathname.replace(/^\/functions\/v1\/?/, '').split('/')[0] ?? '');
  if (!slug) {
    sendJson(res, 404, { error: 'Function not found' });
    return;
  }

  try {
    const handler = await loadFunction(slug);
    const body = req.method === 'GET' || req.method === 'HEAD'
      ? undefined
      : await readRaw(req, 12 * 1024 * 1024);
    const request = toRequest(req, body);
    const response = await handler(request);

    const headers = {};
    response.headers.forEach((value, key) => {
      if (key === 'content-length' || key === 'content-encoding' || key === 'transfer-encoding') return;
      headers[key] = value;
    });

    const bytes = Buffer.from(await response.arrayBuffer());
    headers['Content-Length'] = bytes.length;
    res.writeHead(response.status, headers);
    res.end(bytes);
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status ?? 500, error.body ?? { error: error.message });
      return;
    }
    console.error(`function ${slug} failed:`, error);
    sendJson(res, 503, {
      error: 'Function failed to start',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
