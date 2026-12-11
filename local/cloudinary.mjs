/**
 * Cloudinary signed uploads for product photography.
 *
 * Product photos used to be stored as D1 blobs and re-served through this
 * gateway, which meant every card view cost a function invocation, a D1 read,
 * and a full-size payload. They now go to Cloudinary: the gateway uploads the
 * bytes once (signed, server-side, so the API secret never reaches a browser)
 * and the storefront then reads the photo from Cloudinary's CDN at whatever
 * width a slot needs.
 *
 * The URLs written to `products.images` are Cloudinary's own `secure_url`
 * values. `src/lib/imgUrl.ts` knows how to insert a width transform into them,
 * and `publicIdFromUrl()` here reverses that so deleting a product can remove
 * the asset. Legacy `/storage/v1/object/public/product-images/...` rows keep
 * working through Cloudinary's fetch mode — no migration is required.
 *
 * Everything is optional: when the three Cloudinary variables are absent the
 * image-upload endpoint reports "not configured" and the admin function falls
 * back to the D1 gateway path.
 */
import { createHash } from 'node:crypto';
import { local } from './env.mjs';
import { HttpError, readJson, readRaw, sendJson } from './http.mjs';

const API_ROOT = 'https://api.cloudinary.com/v1_1';

export function cloudinaryConfig() {
  const cfg = local.cloudinary ?? {};
  return {
    cloudName: String(cfg.cloudName ?? '').trim(),
    apiKey: String(cfg.apiKey ?? '').trim(),
    apiSecret: String(cfg.apiSecret ?? '').trim(),
    folder: String(cfg.folder ?? 'triosworld/product-images').replace(/^\/+|\/+$/g, ''),
  };
}

export function cloudinaryReady() {
  const { cloudName, apiKey, apiSecret } = cloudinaryConfig();
  return Boolean(cloudName && apiKey && apiSecret);
}

function requireCloudinary() {
  if (!cloudinaryReady()) {
    throw new HttpError(501, {
      statusCode: '501',
      error: 'CloudinaryNotConfigured',
      message: 'Cloudinary is not configured on this deployment',
    });
  }
  return cloudinaryConfig();
}

/** Cloudinary signs every param except file/cloud_name/resource_type/api_key. */
function sign(params, apiSecret) {
  const payload = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return createHash('sha1').update(payload + apiSecret).digest('hex');
}

function cloudinaryError(status, action, detail) {
  return new HttpError(status, {
    statusCode: String(status),
    error: 'CloudinaryError',
    message: `Cloudinary ${action} failed: ${String(detail).slice(0, 300)}`,
  });
}

/** Strip a transformation component and the version from a delivery path. */
function deliveryPathToPublicId(pathname, cloudName) {
  const prefix = `/${cloudName}/image/upload/`;
  if (!pathname.startsWith(prefix)) return null;
  let rest = pathname.slice(prefix.length);
  // Delivery URLs look like `f_auto,q_auto,w_700/v123/<public id>.webp`; the
  // version marker is the only reliable boundary, because public ids may
  // themselves contain slashes.
  const versioned = rest.match(/^(?:.+\/)?v\d+\/(.+)$/);
  if (versioned) rest = versioned[1];
  else if (rest.includes(',')) return null; // transformed but unversioned
  rest = rest.replace(/\.[a-z0-9]+$/i, '');
  return rest || null;
}

/**
 * Public id behind one of our delivery URLs, or null for anything else.
 * Guarantees the result sits under the configured folder, so a malformed URL
 * can never make us delete outside our own product photos.
 */
export function publicIdFromUrl(url) {
  const { cloudName, folder } = cloudinaryConfig();
  if (!cloudName) return null;
  try {
    const u = new URL(url);
    if (u.hostname !== 'res.cloudinary.com') return null;
    const id = deliveryPathToPublicId(u.pathname, cloudName);
    if (!id || !id.startsWith(`${folder}/`)) return null;
    return id;
  } catch {
    return null;
  }
}

async function postForm(pathname, form) {
  const res = await fetch(`${API_ROOT}/${pathname}`, { method: 'POST', body: form });
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { ok: res.ok, status: res.status, body, text };
}

/**
 * Upload one image and return the delivery URL the storefront should store.
 * `key` is the same `<date>/<uuid>-<slug>.<ext>` path the D1 driver used, so a
 * photo's origin is still readable from its public id.
 */
export async function uploadImage(bytes, { contentType, key }) {
  const { cloudName, apiKey, apiSecret, folder } = requireCloudinary();

  const cleanKey = String(key ?? '').replace(/^\/+/, '');
  if (!cleanKey || cleanKey.includes('..')) throw cloudinaryError(400, 'upload', 'Invalid object key');

  const publicId = `${folder}/${cleanKey.replace(/\.[^./]+$/, '')}`;
  const params = {
    timestamp: String(Math.floor(Date.now() / 1000)),
    public_id: publicId,
  };

  const form = new FormData();
  const filename = cleanKey.split('/').pop() || 'upload';
  form.set('file', new Blob([bytes], { type: contentType || 'application/octet-stream' }), filename);
  form.set('api_key', apiKey);
  for (const [name, value] of Object.entries(params)) form.set(name, value);
  form.set('signature', sign(params, apiSecret));

  const result = await postForm(`${cloudName}/image/upload`, form);
  if (!result.ok || !result.body?.secure_url) {
    const detail = result.body?.error?.message ?? result.text ?? `HTTP ${result.status}`;
    throw cloudinaryError(result.status >= 400 && result.status < 600 ? result.status : 502, 'upload', detail);
  }

  return {
    ok: true,
    publicId: String(result.body.public_id),
    url: String(result.body.secure_url),
    width: Number(result.body.width) || undefined,
    height: Number(result.body.height) || undefined,
    bytes: Number(result.body.bytes) || undefined,
    format: String(result.body.format ?? ''),
  };
}

/** Remove delivery assets by public id. Missing assets are not an error. */
export async function destroyImages(publicIds) {
  const { cloudName, apiKey, apiSecret, folder } = requireCloudinary();
  const results = [];

  for (const raw of publicIds.slice(0, 40)) {
    const publicId = String(raw ?? '').trim();
    // Only ever touch our own folder, and never accept a traversal.
    if (!publicId.startsWith(`${folder}/`) || publicId.includes('..')) {
      results.push({ publicId, result: 'rejected' });
      continue;
    }

    const params = {
      timestamp: String(Math.floor(Date.now() / 1000)),
      public_id: publicId,
      // Purge the CDN copy too; otherwise a deleted photo stays reachable at
      // its old URL until the edge cache expires.
      invalidate: 'true',
    };
    const form = new FormData();
    form.set('api_key', apiKey);
    for (const [name, value] of Object.entries(params)) form.set(name, value);
    form.set('signature', sign(params, apiSecret));

    try {
      const result = await postForm(`${cloudName}/image/destroy`, form);
      results.push({ publicId, result: String(result.body?.result ?? (result.ok ? 'ok' : 'error')) });
    } catch (error) {
      results.push({ publicId, result: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  return results;
}

function requireService(req) {
  if (
    req.headers.apikey !== local.serviceKey &&
    req.headers.authorization !== `Bearer ${local.serviceKey}`
  ) {
    throw new HttpError(403, {
      statusCode: '403',
      error: 'Unauthorized',
      message: 'new row violates row-level security policy',
    });
  }
}

/**
 * Routes under /storage/v1/cloudinary/*. The admin function calls these with
 * the service key; browsers never see a Cloudinary secret.
 */
export async function handleCloudinary(req, res, url) {
  const path = url.pathname;

  if (path === '/storage/v1/cloudinary/status') {
    const { cloudName, folder } = cloudinaryConfig();
    sendJson(res, 200, {
      ok: true,
      configured: cloudinaryReady(),
      cloudName: cloudName || null,
      folder,
    });
    return;
  }

  requireService(req);

  if (path === '/storage/v1/cloudinary/upload') {
    if (req.method !== 'POST') throw new HttpError(405, { error: 'Method not allowed' });
    const key = String(req.headers['x-object-key'] ?? '').trim();
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim();
    if (!key) throw new HttpError(400, { error: 'X-Object-Key header is required' });

    const bytes = await readRaw(req, 8 * 1024 * 1024);
    if (bytes.length === 0) throw new HttpError(400, { error: 'The object is empty' });

    const uploaded = await uploadImage(bytes, { contentType, key });
    sendJson(res, 200, uploaded);
    return;
  }

  if (path === '/storage/v1/cloudinary/delete') {
    if (req.method !== 'POST') throw new HttpError(405, { error: 'Method not allowed' });
    const body = await readJson(req);
    const ids = Array.isArray(body.publicIds) ? body.publicIds : [];
    const results = await destroyImages(ids.filter((id) => typeof id === 'string' && id));
    sendJson(res, 200, { ok: true, results });
    return;
  }

  throw new HttpError(404, { error: 'Not found' });
}
