import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal .env reader. Values may contain '=', so split on the first one only. */
export function readEnvFile(path) {
  const out = {};
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Local Neon settings. Process env wins so a one-off override stays possible. */
export const env = {
  ...readEnvFile(resolve(root, '.env.neon.local')),
  ...Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined),
  ),
};

const isHosted = Boolean(env.VERCEL || env.NODE_ENV === 'production' && env.LOCAL_SUPABASE_URL);

export const local = {
  root,
  storageDir: resolve(root, 'local', 'storage'),
  dataDir: resolve(root, 'local', 'data'),
  port: Number(env.LOCAL_PORT || 54321),
  supabaseUrl: env.LOCAL_SUPABASE_URL || 'http://localhost:54321',
  // The public base used in storage URLs and redirects. On Vercel this is the
  // real site origin, so the app talks to the gateway same-origin.
  publicUrl: env.PUBLIC_BACKEND_URL || env.LOCAL_SUPABASE_URL || 'http://localhost:54321',
  storageDriver: env.STORAGE_DRIVER || (isHosted ? 'neon' : 'file'),
  r2: {
    accountId: env.R2_ACCOUNT_ID || '',
    accessKeyId: env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: env.R2_SECRET_ACCESS_KEY || '',
    bucket: env.R2_BUCKET || '',
    publicBaseUrl: String(env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  },
  // Cloudflare Workers KV. Card-free fallback while R2 needs a payment method.
  kv: {
    accountId: env.CF_ACCOUNT_ID || '',
    apiToken: env.CF_API_TOKEN || '',
    namespaceId: env.CF_KV_NAMESPACE_ID || '',
  },
  // Cloudflare D1. Free 5 GB storage on the Workers Free plan, no card needed
  // (unlike R2). Objects are stored as rows (blobs) in a SQLite database.
  d1: {
    accountId: env.CF_ACCOUNT_ID || '',
    apiToken: env.CF_D1_API_TOKEN || env.CF_API_TOKEN || '',
    databaseId: env.CF_D1_DATABASE_ID || env.D1_DATABASE_ID || '',
  },
  // Cloudinary holds product photography and serves it from its own CDN.
  // Uploads are signed server-side (see local/cloudinary.mjs), so the secret
  // stays in the deployment environment. The cloud name is shared with the
  // browser build through VITE_CLOUDINARY_CLOUD_NAME.
  cloudinary: {
    cloudName: env.CLOUDINARY_CLOUD_NAME || env.VITE_CLOUDINARY_CLOUD_NAME || '',
    apiKey: env.CLOUDINARY_API_KEY || '',
    apiSecret: env.CLOUDINARY_API_SECRET || '',
    folder: env.CLOUDINARY_UPLOAD_FOLDER || 'triosworld/product-images',
  },
  allowedOrigins: String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  anonKey: env.LOCAL_ANON_KEY || 'local-anon-key',
  serviceKey: env.LOCAL_SERVICE_ROLE_KEY || 'local-service-role-key',
  jwtSecret: env.LOCAL_JWT_SECRET || 'local-jwt-secret',
  adminSessionSecret: env.ADMIN_SESSION_SECRET || env.LOCAL_SERVICE_ROLE_KEY || 'local-admin-session',
};
