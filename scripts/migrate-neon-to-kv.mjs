/**
 * Copy every Neon storage object into Cloudflare Workers KV.
 *
 * R2 is the better long-term home (10 GB free), but Cloudflare requires a
 * payment method even for the free tier. KV needs no card and fits the current
 * catalog several times over, so it is the card-free bridge until a card is
 * added. The script is idempotent: existing keys are skipped.
 *
 * Usage:
 *   node scripts/migrate-neon-to-kv.mjs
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
const required = ['DATABASE_URL', 'CF_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_KV_NAMESPACE_ID'];
for (const key of required) {
  if (!env[key]) {
    console.error(`Missing ${key}. Add it to .env.neon.local or the environment.`);
    process.exit(1);
  }
}

const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/storage/kv/namespaces/${env.CF_KV_NAMESPACE_ID}`;
const auth = { Authorization: `Bearer ${env.CF_API_TOKEN}` };

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const { rows } = await pool.query(
  'select bucket, name, bytes, content_type, created_at from public.storage_objects order by bucket, name'
);

const force = process.argv.includes('--force');
console.log(`Found ${rows.length} Neon storage objects to migrate.${force ? ' (force overwrite)' : ''}`);

let uploaded = 0;
let skipped = 0;
let failed = 0;
const concurrency = Number(env.KV_MIGRATION_CONCURRENCY || 5);
const queue = [...rows];

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function putWithRetry(key, bytes, metadata) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const form = new FormData();
    form.set('metadata', JSON.stringify(metadata));
    form.set('value', new Blob([bytes], { type: 'application/octet-stream' }));
    const res = await fetch(`${baseUrl}/values/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: auth,
      body: form,
    });
    if (res.ok) return;
    if (res.status === 429 && attempt < 4) {
      const retry = Number(res.headers.get('retry-after') || 2);
      await sleep(Math.max(1, retry) * 1000);
      continue;
    }
    const text = await res.text().catch(() => '');
    throw new Error(`KV write ${res.status}: ${text.slice(0, 300)}`);
  }
}

async function worker() {
  while (queue.length) {
    const row = queue.shift();
    const key = `${row.bucket}/${row.name}`;
    const bytes = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    try {
      const head = await fetch(`${baseUrl}/metadata/${encodeURIComponent(key)}`, { headers: auth });
      if (head.ok && !force) {
        skipped += 1;
      } else if (head.ok || head.status === 404) {
        const createdAt = row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString();
        await putWithRetry(key, bytes, {
          contentType: row.content_type || 'application/octet-stream',
          createdAt,
          size: bytes.length,
        });
        uploaded += 1;
      } else {
        const text = await head.text().catch(() => '');
        throw new Error(`KV metadata ${head.status}: ${text.slice(0, 300)}`);
      }
      if ((uploaded + skipped) % 25 === 0) {
        console.log(
          `Progress: ${uploaded + skipped}/${rows.length} (${uploaded} uploaded, ${skipped} already present)`
        );
      }
    } catch (error) {
      failed += 1;
      console.error(`FAILED ${key}: ${error.message}`);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

console.log(
  `Migration complete: ${uploaded} uploaded, ${skipped} already present, ${failed} failed.`
);

await pool.end();
if (failed > 0) process.exit(1);
