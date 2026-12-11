/**
 * Supabase Storage-compatible file layer.
 *
 * file driver  -> local/storage/<bucket>/<path> (localhost testing)
 * neon driver  -> public.storage_objects bytea rows (hosted/Vercel mode)
 * kv driver    -> Cloudflare Workers KV (card-free hosted mode)
 * r2 driver    -> Cloudflare R2 via the S3 API (when a payment method exists)
 *
 * Vercel functions have an ephemeral/read-only filesystem, so production must
 * use the Neon driver. Both drivers expose the same subset of Storage used by
 * the storefront and the order-image function.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { query } from './db.mjs';
import { local } from './env.mjs';
import { handleCloudinary } from './cloudinary.mjs';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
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

const useNeon = () => local.storageDriver === 'neon';
const useR2 = () => local.storageDriver === 'r2';
const useKv = () => local.storageDriver === 'kv';
const useD1 = () => local.storageDriver === 'd1';

let r2ClientInstance = null;
function r2Client() {
  if (r2ClientInstance) return r2ClientInstance;
  if (!local.r2?.accountId || !local.r2?.accessKeyId || !local.r2?.secretAccessKey || !local.r2?.bucket) {
    throw storageError(500, 'R2 storage is not configured', 'StorageNotConfigured');
  }
  r2ClientInstance = new S3Client({
    region: 'auto',
    endpoint: `https://${local.r2.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: local.r2.accessKeyId,
      secretAccessKey: local.r2.secretAccessKey,
    },
  });
  return r2ClientInstance;
}

function r2Key(bucket, objectPath) {
  return `${bucket}/${objectPath}`;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// ── Cloudflare Workers KV ───────────────────────────────────────────────────
// R2 needs a payment method even on the free tier, so KV is the card-free
// option: the same Cloudflare account, 1 GB free, and objects are served
// same-origin through this gateway (so the CSP does not change).

function kvConfig() {
  const { accountId, apiToken, namespaceId } = local.kv || {};
  if (!accountId || !apiToken || !namespaceId) {
    throw storageError(500, 'Cloudflare KV storage is not configured', 'StorageNotConfigured');
  }
  return { accountId, apiToken, namespaceId };
}

function kvKey(bucket, objectPath) {
  return `${bucket}/${objectPath}`;
}

function kvUrl(pathname) {
  const { accountId, namespaceId } = kvConfig();
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}${pathname}`;
}

function kvHeaders(extra = {}) {
  const { apiToken } = kvConfig();
  return { Authorization: `Bearer ${apiToken}`, ...extra };
}

async function kvResponseError(res, action) {
  const text = await res.text().catch(() => '');
  return storageError(
    res.status >= 400 && res.status < 600 ? res.status : 500,
    `Cloudflare KV ${action} failed (${res.status}): ${text.slice(0, 240)}`,
    'CloudflareKVError',
  );
}

async function kvGetValue(key) {
  const res = await fetch(kvUrl(`/values/${encodeURIComponent(key)}`), {
    headers: kvHeaders(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await kvResponseError(res, 'read');
  return Buffer.from(await res.arrayBuffer());
}

async function kvExists(key) {
  const res = await fetch(kvUrl(`/metadata/${encodeURIComponent(key)}`), {
    headers: kvHeaders(),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw await kvResponseError(res, 'metadata');
  return true;
}

async function kvPutValue(key, bytes, metadata) {
  // KV keeps arbitrary JSON metadata (≤1 KB) next to the value. The list API
  // returns it, which is how the order-image cleanup still sees created_at.
  const form = new FormData();
  if (metadata) form.set('metadata', JSON.stringify(metadata));
  form.set('value', new Blob([bytes], { type: 'application/octet-stream' }));
  const res = await fetch(kvUrl(`/values/${encodeURIComponent(key)}`), {
    method: 'PUT',
    headers: kvHeaders(),
    body: form,
  });
  if (!res.ok) throw await kvResponseError(res, 'write');
}

// ── Cloudflare D1 ───────────────────────────────────────────────────────────
// D1 is Cloudflare's native SQL database (SQLite). The Workers Free plan gives
// 5 GB of storage per account with no card required (unlike R2). Blobs are stored
// as rows; the platform caps a single row/BLOB at 2,000,000 bytes, so large
// objects are split into chunks that are reassembled on read.

const D1_MAX_BLOB_BYTES = 2_000_000;
// D1 caps SQL statements at ~100 KB, and a BLOB is written as an X'hex' literal
// (2 bytes → 4 chars), so blobs are inserted in small sub-chunks to stay safe.
const D1_SQL_BLOB_CHUNK = 32 * 1024;

function d1Config() {
  const { accountId, apiToken, databaseId } = local.d1 || {};
  if (!accountId || !apiToken || !databaseId) {
    throw storageError(500, 'Cloudflare D1 storage is not configured', 'StorageNotConfigured');
  }
  return { accountId, apiToken, databaseId };
}

function d1Key(bucket, objectPath) {
  return `${bucket}/${objectPath}`;
}

async function d1Query(sql, params = []) {
  const { accountId, apiToken, databaseId } = d1Config();
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    },
  );
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw storageError(
      res.status >= 400 && res.status < 600 ? res.status : 500,
      `Cloudflare D1 query failed (${res.status}): ${text.slice(0, 240)}`,
      'CloudflareD1Error',
    );
  }
  const body = text ? JSON.parse(text) : null;
  const first = Array.isArray(body?.result) ? body.result[0] : null;
  if (!body?.success || !first?.success) {
    throw storageError(
      500,
      `Cloudflare D1 query failed: ${JSON.stringify(body?.errors ?? body ?? {})}`.slice(0, 300),
      'CloudflareD1Error',
    );
  }
  return first;
}

function blobFrom(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value == null) return Buffer.alloc(0);
  if (Array.isArray(value)) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  return Buffer.from(String(value), 'base64');
}

function storageError(status, message, code = 'StorageError') {
  return new HttpError(status, { statusCode: String(status), error: code, message });
}

function bucketConfig(name) {
  return BUCKETS[name] ?? null;
}

function contentTypeFor(file) {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function decodePath(parts) {
  return parts.map((part) => decodeURIComponent(part)).join('/');
}

function safeObjectPath(bucket, objectPath) {
  const bucketDir = resolve(local.storageDir, bucket);
  const target = resolve(bucketDir, objectPath);
  if (target !== bucketDir && !target.startsWith(bucketDir + sep)) {
    throw storageError(400, 'Invalid object path');
  }
  return target;
}

async function readStored(bucket, objectPath) {
  if (useKv()) {
    const bytes = await kvGetValue(kvKey(bucket, objectPath));
    if (!bytes) return null;
    return {
      bytes,
      contentType: contentTypeFor(objectPath),
      isPublic: BUCKETS[bucket]?.public ?? false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  if (useD1()) {
    const key = d1Key(bucket, objectPath);
    const { results } = await d1Query(
      'select key, chunk, data, content_type, created_at, updated_at, size from storage_files where key = ? order by chunk',
      [key],
    );
    const rows = results ?? [];
    if (!rows.length) return null;
    const bytes = Buffer.concat(rows.map((row) => blobFrom(row.data)));
    return {
      bytes,
      contentType: rows[0].content_type,
      isPublic: BUCKETS[bucket]?.public ?? false,
      createdAt: new Date(rows[0].created_at),
      updatedAt: new Date(rows[rows.length - 1].updated_at),
    };
  }

  if (useR2()) {
    const client = r2Client();
    const key = r2Key(bucket, objectPath);
    try {
      const result = await client.send(new GetObjectCommand({ Bucket: local.r2.bucket, Key: key }));
      const bytes = await streamToBuffer(result.Body);
      return {
        bytes,
        contentType: result.ContentType || contentTypeFor(objectPath),
        isPublic: BUCKETS[bucket]?.public ?? false,
        createdAt: result.LastModified ? new Date(result.LastModified) : new Date(),
        updatedAt: result.LastModified ? new Date(result.LastModified) : new Date(),
      };
    } catch (error) {
      if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
      throw error;
    }
  }

  if (useNeon()) {
    const { rows } = await query(
      `select bytes, content_type, is_public, created_at, updated_at
         from public.storage_objects
        where bucket = $1 and name = $2`,
      [bucket, objectPath],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      bytes: Buffer.from(row.bytes),
      contentType: row.content_type,
      isPublic: row.is_public,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  const file = safeObjectPath(bucket, objectPath);
  let info;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  return {
    bytes: await readFile(file),
    contentType: contentTypeFor(file),
    isPublic: BUCKETS[bucket]?.public ?? false,
    createdAt: info.birthtimeMs > 0 ? info.birthtime : info.mtime,
    updatedAt: info.mtime,
  };
}

async function writeStored(bucket, objectPath, bytes, contentType, upsert) {
  if (useKv()) {
    const key = kvKey(bucket, objectPath);
    if (!upsert && (await kvExists(key))) {
      throw storageError(409, 'The resource already exists', 'Duplicate');
    }
    await kvPutValue(key, bytes, {
      contentType,
      createdAt: new Date().toISOString(),
      size: bytes.length,
    });
    return;
  }

  if (useD1()) {
    const key = d1Key(bucket, objectPath);
    if (!upsert) {
      const check = await d1Query('select key from storage_files where key = ? limit 1', [key]);
      if ((check.results ?? [])[0]) {
        throw storageError(409, 'The resource already exists', 'Duplicate');
      }
    }
    const now = new Date().toISOString();
    await d1Query('delete from storage_files where key = ?', [key]);
    const subChunkCount = Math.max(1, Math.ceil(bytes.length / D1_SQL_BLOB_CHUNK));
    for (let i = 0; i < subChunkCount; i += 1) {
      const chunkBytes = bytes.subarray(i * D1_SQL_BLOB_CHUNK, (i + 1) * D1_SQL_BLOB_CHUNK);
      const hex = chunkBytes.toString('hex');
      await d1Query(
        `insert into storage_files (key, chunk, data, content_type, created_at, updated_at, size) values (?, ?, X'${hex}', ?, ?, ?, ?)`,
        [key, String(i), contentType, now, now, String(chunkBytes.length)],
      );
    }
    return;
  }

  if (useR2()) {
    const client = r2Client();
    const key = r2Key(bucket, objectPath);
    if (!upsert) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: local.r2.bucket, Key: key }));
        throw storageError(409, 'The resource already exists', 'Duplicate');
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error?.name !== 'NotFound' && error?.$metadata?.httpStatusCode !== 404) throw error;
      }
    }
    await client.send(
      new PutObjectCommand({
        Bucket: local.r2.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.length,
      })
    );
    return;
  }

  if (useNeon()) {
    const exists = await query(
      'select 1 from public.storage_objects where bucket = $1 and name = $2',
      [bucket, objectPath],
    );
    if (!upsert && exists.rowCount > 0) {
      throw storageError(409, 'The resource already exists', 'Duplicate');
    }
    await query(
      `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, created_at, updated_at)
       values ($1, $2, $3, $4, $5, now(), now())
       on conflict (bucket, name) do update
         set bytes = excluded.bytes,
             content_type = excluded.content_type,
             is_public = excluded.is_public,
             updated_at = now()`,
      [bucket, objectPath, bytes, contentType, BUCKETS[bucket]?.public ?? false],
    );
    return;
  }

  const file = safeObjectPath(bucket, objectPath);
  if (!upsert) {
    try {
      await stat(file);
      throw storageError(409, 'The resource already exists', 'Duplicate');
    } catch (error) {
      if (error instanceof HttpError) throw error;
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
}

async function removeStored(bucket, paths) {
  if (paths.length === 0) return paths;
  if (useKv()) {
    const keys = paths.map((name) => kvKey(bucket, name));
    // KV bulk delete accepts up to 10,000 keys per call.
    for (let i = 0; i < keys.length; i += 10000) {
      const res = await fetch(kvUrl('/bulk/delete'), {
        method: 'POST',
        headers: kvHeaders({ 'Content-Type': 'application/json' }),
        // The KV bulk endpoint takes a bare JSON array, not { keys: [...] }.
        body: JSON.stringify(keys.slice(i, i + 10000)),
      });
      if (!res.ok) throw await kvResponseError(res, 'delete');
    }
    return paths;
  }
  if (useD1()) {
    const keys = paths.map((name) => d1Key(bucket, name));
    // D1 allows at most 100 bound parameters per query.
    for (let i = 0; i < keys.length; i += 50) {
      const chunkKeys = keys.slice(i, i + 50);
      const placeholders = chunkKeys.map(() => '?').join(', ');
      await d1Query(`delete from storage_files where key in (${placeholders})`, chunkKeys);
    }
    return paths;
  }

  if (useR2()) {
    const client = r2Client();
    const objects = paths.map((name) => ({ Key: r2Key(bucket, name) }));
    await client.send(
      new DeleteObjectsCommand({
        Bucket: local.r2.bucket,
        Delete: { Objects: objects, Quiet: true },
      })
    );
    return paths;
  }
  if (useNeon()) {
    await query(
      `delete from public.storage_objects
        where bucket = $1 and name = any($2::text[])`,
      [bucket, paths],
    );
    return paths;
  }

  const removed = [];
  for (const path of paths) {
    try {
      await unlink(safeObjectPath(bucket, path));
      removed.push(path);
    } catch {
      // Removing an already-missing object is not an error for the caller.
    }
  }
  return removed;
}

async function listStored(bucket, prefix) {
  if (useKv()) {
    const cleanPrefix = prefix ? prefix.replace(/\/+$/, '') : '';
    const basePrefix = cleanPrefix ? `${bucket}/${cleanPrefix}/` : `${bucket}/`;
    const rows = [];
    let cursor = '';

    do {
      const params = new URLSearchParams({ prefix: basePrefix, limit: '1000' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(kvUrl(`/keys?${params.toString()}`), { headers: kvHeaders() });
      if (!res.ok) throw await kvResponseError(res, 'list');
      const body = await res.json();
      for (const item of body.result || []) {
        const full = String(item.name || '');
        if (!full.startsWith(basePrefix) || full.endsWith('/')) continue;
        const name = full.slice(basePrefix.length);
        if (!name) continue;
        const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
        const createdAt = meta.createdAt || new Date().toISOString();
        const size = Number(meta.size) > 0 ? Number(meta.size) : 0;
        rows.push({
          name,
          updated_at: createdAt,
          created_at: createdAt,
          last_accessed_at: createdAt,
          metadata: {
            size,
            mimetype: meta.contentType || contentTypeFor(name),
            cacheControl: 'max-age=3600',
            eTag: createHash('md5').update(`${bucket}/${full}`).digest('hex'),
            lastModified: createdAt,
            contentLength: size,
            httpStatusCode: 200,
          },
        });
      }
      cursor = body.result_info?.cursor || '';
    } while (cursor);

    return rows;
  }

  if (useD1()) {
    const cleanPrefix = prefix ? prefix.replace(/\/+$/, '') : '';
    const basePrefix = cleanPrefix ? `${bucket}/${cleanPrefix}/` : `${bucket}/`;
    const pattern = cleanPrefix ? `${bucket}/${cleanPrefix}%` : `${bucket}/%`;
    const { results } = await d1Query(
      'select key, chunk, data, content_type, created_at, updated_at, size from storage_files where key like ? order by key, chunk',
      [pattern],
    );
    const rows = [];
    const prefixLen = basePrefix.length;
    for (const row of results ?? []) {
      const full = String(row.key ?? '');
      if (!full.startsWith(basePrefix)) continue;
      const name = full.slice(prefixLen);
      if (!name) continue;
      rows.push({
        name,
        updated_at: new Date(row.updated_at).toISOString(),
        created_at: new Date(row.created_at).toISOString(),
        last_accessed_at: new Date(row.updated_at).toISOString(),
        metadata: {
          size: Number(row.size) || 0,
          mimetype: row.content_type,
          cacheControl: 'max-age=3600',
          eTag: createHash('md5').update(`${bucket}/${full}`).digest('hex'),
          lastModified: new Date(row.updated_at).toUTCString(),
          contentLength: Number(row.size) || 0,
          httpStatusCode: 200,
        },
      });
    }
    return rows;
  }

  if (useR2()) {
    const client = r2Client();
    const cleanPrefix = prefix ? prefix.replace(/\/+$/, '') : '';
    const basePrefix = cleanPrefix ? `${bucket}/${cleanPrefix}/` : `${bucket}/`;
    const result = await client.send(
      new ListObjectsV2Command({
        Bucket: local.r2.bucket,
        Prefix: basePrefix,
      })
    );

    const rows = [];
    for (const item of result.Contents || []) {
      if (!item.Key || !item.Key.startsWith(basePrefix) || item.Key.endsWith('/')) continue;
      const name = item.Key.slice(basePrefix.length);
      if (!name) continue;
      rows.push({
        name: cleanPrefix ? name : item.Key.slice(`${bucket}/`.length),
        updated_at: (item.LastModified || new Date()).toISOString(),
        created_at: (item.LastModified || new Date()).toISOString(),
        last_accessed_at: (item.LastModified || new Date()).toISOString(),
        metadata: {
          size: item.Size || 0,
          mimetype: contentTypeFor(name),
          cacheControl: 'max-age=3600',
          eTag: String(item.ETag || '').replace(/"/g, ''),
          lastModified: (item.LastModified || new Date()).toUTCString(),
          contentLength: item.Size || 0,
          httpStatusCode: 200,
        },
      });
    }

    // Keep the same relative-name behavior as the Neon/file drivers.
    return rows.map((row) => {
      if (!cleanPrefix) return row;
      return {
        ...row,
        name: row.name,
      };
    });
  }

  if (useNeon()) {
    const pattern = prefix ? `${prefix.replace(/\/+$/, '')}/%` : '%';
    const { rows } = await query(
      `select name, content_type, octet_length(bytes)::int as size, created_at, updated_at
         from public.storage_objects
        where bucket = $1 and name like $2
        order by name`,
      [bucket, pattern],
    );
    // Supabase Storage list() returns names relative to the requested prefix.
    // The cleanup function appends the prefix again before removing files.
    return rows.map((row) => ({
      name: prefix ? row.name.slice(prefix.replace(/\/+$/, '').length + 1) : row.name,
      updated_at: new Date(row.updated_at).toISOString(),
      created_at: new Date(row.created_at).toISOString(),
      last_accessed_at: new Date(row.updated_at).toISOString(),
      metadata: {
        size: row.size,
        mimetype: row.content_type,
        cacheControl: 'max-age=3600',
        eTag: createHash('md5').update(`${bucket}/${row.name}`).digest('hex'),
        lastModified: new Date(row.updated_at).toUTCString(),
        contentLength: row.size,
        httpStatusCode: 200,
      },
    }));
  }

  const dir = safeObjectPath(bucket, prefix || '.');
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = resolve(dir, entry.name);
    const info = await stat(full).catch(() => null);
    if (!info) continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    rows.push({
      name: entry.name,
      id: createHash('sha1').update(`${bucket}/${name}`).digest('hex'),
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
  return rows;
}

async function serveObject(req, res, bucket, objectPath, { isPublic }) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');

  // For public R2 objects, redirect to the R2 public URL so bytes are served
  // directly by Cloudflare instead of through this Vercel function.
  if (useR2() && (isPublic || config.public) && local.r2.publicBaseUrl) {
    const key = `${bucket}/${objectPath}`.split('/').map((part) => encodeURIComponent(part)).join('/');
    const location = `${local.r2.publicBaseUrl}/${key}`;
    res.writeHead(302, {
      Location: location,
      'Cache-Control': config.public ? 'public, max-age=3600' : 'private, max-age=0, no-store',
      'CDN-Cache-Control': config.public
        ? 'public, s-maxage=86400, stale-while-revalidate=604800'
        : 'no-store',
    });
    res.end();
    return;
  }

  if (!isPublic && !config.public) {
    // The private bucket is only read by the service role in production.
    const key = String(req.headers.apikey ?? '');
    const auth = String(req.headers.authorization ?? '');
    if (key !== local.serviceKey && auth !== `Bearer ${local.serviceKey}`) {
      throw storageError(400, 'Object not found', 'NotFound');
    }
  }

  const stored = await readStored(bucket, objectPath);
  if (!stored) throw storageError(404, 'Object not found', 'NotFound');

  res.writeHead(200, {
    'Content-Type': stored.contentType,
    'Content-Length': stored.bytes.length,
    // Public product thumbnails are immutable (content-addressed uploads), so
    // browsers can keep them for 30 days and never re-fetch on repeat visits.
    // The CDN edge holds them longer and serves stale while revalidating,
    // which hides the Vercel cold start on the first hit after expiry.
    'Cache-Control': config.public
      ? 'public, max-age=2592000, immutable'
      : 'private, max-age=0, no-store',
    'CDN-Cache-Control': config.public
      ? 'public, s-maxage=604800, stale-while-revalidate=604800'
      : 'no-store',
    'Last-Modified': stored.updatedAt.toUTCString(),
    'Accept-Ranges': 'none',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(stored.bytes);
}

function requireService(req) {
  if (req.headers.apikey !== local.serviceKey && req.headers.authorization !== `Bearer ${local.serviceKey}`) {
    throw storageError(403, 'new row violates row-level security policy', 'Unauthorized');
  }
}

async function uploadObject(req, res, bucket, objectPath) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  requireService(req);

  const bytes = await readRaw(req, 8 * 1024 * 1024);
  if (bytes.length === 0) throw storageError(400, 'The object is empty', 'EmptyObject');
  await writeStored(bucket, objectPath, bytes, contentTypeFor(objectPath), String(req.headers['x-upsert'] ?? 'false') === 'true');

  sendJson(res, 200, {
    Id: randomUUID(),
    Key: `${bucket}/${objectPath}`,
  });
}

async function removeObjects(req, res, bucket) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  requireService(req);

  const body = await readJson(req);
  const prefixes = Array.isArray(body.prefixes) ? body.prefixes : [];
  const removed = await removeStored(bucket, prefixes.filter((p) => typeof p === 'string' && p));
  sendJson(res, 200, removed.map((name) => ({ name })));
}

async function listObjects(req, res, bucket) {
  const config = bucketConfig(bucket);
  if (!config) throw storageError(404, 'Bucket not found', 'BucketNotFound');
  requireService(req);

  const body = await readJson(req);
  const prefix = String(body.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const limit = Math.max(0, Math.min(Number(body.limit ?? 100) || 100, 1000));
  const offset = Math.max(0, Number(body.offset ?? 0) || 0);
  const search = String(body.search ?? '').toLowerCase();
  const sortBy = body.sortBy && typeof body.sortBy === 'object' ? body.sortBy : { column: 'name', order: 'asc' };

  let rows = await listStored(bucket, prefix);
  if (search) rows = rows.filter((row) => row.name.toLowerCase().includes(search));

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
    // Cloudinary upload/delete endpoints share the /storage/v1 prefix so the
    // storefront keeps one origin for everything backend-related.
    if (url.pathname.startsWith('/storage/v1/cloudinary')) {
      await handleCloudinary(req, res, url);
      return;
    }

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
