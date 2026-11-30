/**
 * Copy every Neon storage object into Cloudflare D1 (Workers KV alternative
 * with 5 GB free storage on the Workers Free plan — no card required).
 *
 * Objects larger than D1's 2,000,000 byte per-row BLOB limit are split into
 * chunks that are reassembled transparently by the storage driver.
 *
 * Usage:
 *   node scripts/migrate-neon-to-d1.mjs [--force]
 */
import fs from 'node:fs';
import { Pool } from 'pg';

function loadEnv(file) {
  const env = { ...process.env };
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

const env = loadEnv('.env.neon.local');
const required = ['DATABASE_URL', 'CF_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_D1_DATABASE_ID'];
for (const key of required) {
  if (!env[key]) {
    console.error(`Missing ${key}. Add it to .env.neon.local or the environment.`);
    process.exit(1);
  }
}

const D1_DATABASE_ID = env.CF_D1_DATABASE_ID;
const D1_BASE_URL = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${D1_DATABASE_ID}`;
const auth = { Authorization: `Bearer ${env.CF_D1_API_TOKEN || env.CF_API_TOKEN}`, 'Content-Type': 'application/json' };
const D1_MAX_BLOB_BYTES = 2_000_000;
const D1_SQL_BLOB_CHUNK = 32 * 1024;

async function d1Query(sql, params = []) {
  const res = await fetch(`${D1_BASE_URL}/query`, { method: 'POST', headers: auth, body: JSON.stringify({ sql, params }) });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`D1 query ${res.status}: ${text.slice(0, 300)}`);
  }
  const body = text ? JSON.parse(text) : null;
  const first = Array.isArray(body?.result) ? body.result[0] : null;
  if (!body?.success || !first?.success) {
    throw new Error(`D1 query failed: ${JSON.stringify(body?.errors ?? body ?? {})}`.slice(0, 300));
  }
  return first;
}

const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

const { rows } = await pool.query(
  `select bucket, name, bytes, content_type, created_at, octet_length(bytes)::int as size
     from public.storage_objects
    order by bucket, name`,
);

await d1Query(
  `create table if not exists storage_files (
     key text not null,
     chunk integer not null default 0,
     data blob not null,
     content_type text not null default 'application/octet-stream',
     created_at text not null,
     updated_at text not null,
     size integer not null default 0,
     primary key (key, chunk)
   )`,
);

console.log(`Found ${rows.length} Neon storage objects to migrate.`);
let uploaded = 0;
let skipped = 0;
let failed = 0;
const concurrency = Number(env.KV_MIGRATION_CONCURRENCY || 5);
const queue = [...rows];

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function putWithRetry(key, bytes, contentType, now, size) {
  const subChunkCount = Math.max(1, Math.ceil(bytes.length / D1_SQL_BLOB_CHUNK));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await d1Query('delete from storage_files where key = ?', [key]);
    let ok = true;
    for (let i = 0; i < subChunkCount; i += 1) {
      const chunkBytes = bytes.subarray(i * D1_SQL_BLOB_CHUNK, (i + 1) * D1_SQL_BLOB_CHUNK);
      const hex = chunkBytes.toString('hex');
      const res = await fetch(`${D1_BASE_URL}/query`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          sql: `insert into storage_files (key, chunk, data, content_type, created_at, updated_at, size) values (?, ?, X'${hex}', ?, ?, ?, ?)`,
          params: [key, String(i), contentType, now, now, String(chunkBytes.length)],
        }),
      });
      const resText = await res.text().catch(() => '');
      if (res.ok) continue;
      if (res.status === 429 && attempt < 4) {
        const retry = Number(res.headers.get('retry-after') || 2);
        await sleep(Math.max(1, retry) * 1000);
        ok = false;
        break;
      }
      throw new Error(`D1 write ${res.status}: ${resText.slice(0, 300)}`);
    }
    if (ok) return;
  }
}

async function worker() {
  while (queue.length) {
    const row = queue.shift();
    const key = `${row.bucket}/${row.name}`;
    const bytes = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    const contentType = row.content_type || 'application/octet-stream';
    const now = row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString();
    const size = Number(row.size) > 0 ? Number(row.size) : bytes.length;
    try {
      await putWithRetry(key, bytes, contentType, now, size);
      uploaded += 1;
      if ((uploaded + skipped) % 25 === 0) {
        console.log(`Progress: ${uploaded + skipped}/${rows.length} (${uploaded} uploaded, ${skipped} already present)`);
      }
    } catch (error) {
      failed += 1;
      console.error(`FAILED ${key}: ${error.message}`);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

console.log(`Migration complete: ${uploaded} uploaded, ${skipped} skipped, ${failed} failed.`);
await pool.end();
if (failed > 0) process.exit(1);
