/**
 * Local file storage with the small slice of the Supabase Storage API the app
 * uses: public/private object reads, upload, remove and list.
 *
 * Files live under local/storage/<bucket>/<path>. The bucket list mirrors the
 * three production buckets exported from Supabase.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { local } from './env.mjs';
import { HttpError, readJson, readRaw, sendJson } from './http.mjs';

const BUCKETS = {
  'product-images': { public: true },
  'product-images-opt': { public: true },
  'product-images-originals': { public: false },
};

const MIME = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
};

function storageError(status, message, code = 'StorageError') {
  return new HttpError(status, { statusCode: String(status), error: code, message });
}

function bucketConfig(name) {
  return BUCKETS[name] ?? null;
}

function safeObjectPath(bucket, objectPath) {
  const bucketDir = resolve(local.storageDir, bucket);
  const target = resolve(bucketDir, objectPath);
  if (target !== bucketDir && !target.startsWith(bucketDir + sep)) {
    throw storageError(400, 'Invalid object path');
  }
  return target;
}

function contentTypeFor(file) {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function decodePath(parts) {
  return parts.map((part) => decodeURIComponent(part)).join('/');
}

async function serveObject(req, res, bucket, objectPath, { isPublic }) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  if (!isPublic && !config.public) {
    // The private bucket is only read by the service role in production.
    const key = String(req.headers.apikey ?? '');
    const auth = String(req.headers.authorization ?? '');
    if (key !== local.serviceKey && auth !== `Bearer ${local.serviceKey}`) {
      throw storageError(400, 'Object not found', 'NotFound');
    }
  }

  const file = safeObjectPath(bucket, objectPath);
  let info;
  try {
    info = await stat(file);
  } catch {
    throw storageError(404, 'Object not found', 'NotFound');
  }
  if (!info.isFile()) throw storageError(404, 'Object not found', 'NotFound');

  const bytes = await readFile(file);
  res.writeHead(200, {
    'Content-Type': contentTypeFor(file),
    'Content-Length': bytes.length,
    'Cache-Control': config.public ? 'public, max-age=3600' : 'private, max-age=0, no-store',
    'Last-Modified': info.mtime.toUTCString(),
    'Accept-Ranges': 'none',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(bytes);
}

async function uploadObject(req, res, bucket, objectPath) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  if (req.headers.apikey !== local.serviceKey && req.headers.authorization !== `Bearer ${local.serviceKey}`) {
    throw storageError(403, 'new row violates row-level security policy', 'Unauthorized');
  }

  const file = safeObjectPath(bucket, objectPath);
  const upsert = String(req.headers['x-upsert'] ?? 'false') === 'true';
  if (!upsert) {
    try {
      await stat(file);
      throw storageError(409, 'The resource already exists', 'Duplicate');
    } catch (error) {
      if (error instanceof HttpError) throw error;
    }
  }

  const bytes = await readRaw(req, 8 * 1024 * 1024);
  if (bytes.length === 0) throw storageError(400, 'The object is empty', 'EmptyObject');

  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);

  sendJson(res, 200, {
    Id: randomUUID(),
    Key: `${bucket}/${objectPath}`,
  });
}

async function removeObjects(req, res, bucket) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  if (req.headers.apikey !== local.serviceKey && req.headers.authorization !== `Bearer ${local.serviceKey}`) {
    throw storageError(403, 'new row violates row-level security policy', 'Unauthorized');
  }

  const body = await readJson(req);
  const prefixes = Array.isArray(body.prefixes) ? body.prefixes : [];
  const removed = [];
  for (const prefix of prefixes) {
    if (typeof prefix !== 'string' || !prefix) continue;
    try {
      await unlink(safeObjectPath(bucket, prefix));
      removed.push({ name: prefix });
    } catch {
      // Removing an already-missing object is not an error for the caller.
    }
  }
  sendJson(res, 200, removed);
}

async function listObjects(req, res, bucket) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  if (req.headers.apikey !== local.serviceKey && req.headers.authorization !== `Bearer ${local.serviceKey}`) {
    throw storageError(403, 'new row violates row-level security policy', 'Unauthorized');
  }

  const body = await readJson(req);
  const prefix = String(body.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const limit = Math.max(0, Math.min(Number(body.limit ?? 100) || 100, 1000));
  const offset = Math.max(0, Number(body.offset ?? 0) || 0);
  const search = String(body.search ?? '').toLowerCase();
  const sortBy = body.sortBy && typeof body.sortBy === 'object' ? body.sortBy : { column: 'name', order: 'asc' };

  const dir = safeObjectPath(bucket, prefix || '.');
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    sendJson(res, 200, []);
    return;
  }

  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (search && !entry.name.toLowerCase().includes(search)) continue;
    const info = await stat(resolve(dir, entry.name)).catch(() => null);
    if (!info) continue;
    rows.push({
      name: entry.name,
      id: createHash('sha1').update(`${bucket}/${prefix}/${entry.name}`).digest('hex'),
      updated_at: info.mtime.toISOString(),
      created_at: (info.birthtimeMs > 0 ? info.birthtime : info.mtime).toISOString(),
      last_accessed_at: info.atime.toISOString(),
      metadata: {
        size: info.size,
        mimetype: contentTypeFor(entry.name),
        cacheControl: 'max-age=3600',
        eTag: createHash('md5').update(entry.name).digest('hex'),
        lastModified: info.mtime.toUTCString(),
        contentLength: info.size,
        httpStatusCode: 200,
      },
    });
  }

  const column = sortBy.column === 'created_at' || sortBy.column === 'updated_at' ? sortBy.column : 'name';
  const direction = String(sortBy.order ?? 'asc').toLowerCase() === 'desc' ? -1 : 1;
  rows.sort((a, b) => {
    if (column === 'name') return a.name.localeCompare(b.name) * direction;
    return String(a[column]).localeCompare(String(b[column])) * direction;
  });

  sendJson(res, 200, rows.slice(offset, offset + limit));
}

export async function handleStorage(req, res, url) {
  try {
    const path = url.pathname.replace(/^\/storage\/v1\/object\/?/, '');
    const parts = path.split('/').filter(Boolean);

    if (parts[0] === 'public' && parts.length >= 3) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw storageError(405, 'Method not allowed');
      await serveObject(req, res, parts[1], decodePath(parts.slice(2)), { isPublic: true });
      return;
    }

    if (parts[0] === 'list' && parts.length === 2) {
      if (req.method !== 'POST') throw storageError(405, 'Method not allowed');
      await listObjects(req, res, parts[1]);
      return;
    }

    if (parts.length === 1 && req.method === 'DELETE') {
      await removeObjects(req, res, parts[0]);
      return;
    }

    if (parts.length >= 2) {
      const bucket = parts[0];
      const objectPath = decodePath(parts.slice(1));
      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveObject(req, res, bucket, objectPath, { isPublic: false });
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        await uploadObject(req, res, bucket, objectPath);
        return;
      }
    }

    throw storageError(404, 'Not found', 'NotFound');
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status ?? 500, error.body ?? { message: error.message });
      return;
    }
    console.error('storage error:', error);
    sendJson(res, 500, { statusCode: '500', error: 'StorageError', message: error.message ?? 'Storage error' });
  }
}
