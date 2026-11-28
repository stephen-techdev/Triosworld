/**
 * Export the current Supabase database rows and storage objects for the local
 * Neon backend.
 *
 *   node scripts/export-supabase.mjs
 *   node scripts/export-supabase.mjs --force   # re-download existing files
 *
 * Requires SUPABASE_ACCESS_TOKEN (a Supabase personal access token). The
 * service-role key is fetched from the Management API and used only to read
 * the private storage bucket; it is never written to disk.
 *
 * Output (git-ignored):
 *   local/data/*.json
 *   local/storage/<bucket>/<object path>
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from '../local/env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'local', 'data');
const storageDir = join(root, 'local', 'storage');
const force = process.argv.includes('--force');

const fileEnv = readEnvFile(join(root, '.env.neon.local'));
const token = process.env.SUPABASE_ACCESS_TOKEN || fileEnv.SUPABASE_ACCESS_TOKEN;
const ref = process.env.SUPABASE_PROJECT_REF || fileEnv.SUPABASE_PROJECT_REF || 'clvwowrplnkwkiotriiu';
const sourceUrl = `https://${ref}.supabase.co`;

if (!token) {
  console.error('SUPABASE_ACCESS_TOKEN is required (Supabase Dashboard -> Account -> Access Tokens).');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

async function query(sql) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query/read-only`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: sql }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Management API ${res.status}: ${text.slice(0, 800)}`);
  return JSON.parse(text);
}

async function apiKeys() {
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/api-keys`, { headers });
  if (!res.ok) throw new Error(`Could not read API keys: ${res.status} ${await res.text()}`);
  const keys = await res.json();
  const service = keys.find((k) => k.id === 'service_role' || k.name === 'service_role');
  if (!service?.api_key) throw new Error('No service_role API key returned by the Management API.');
  return service.api_key;
}

const publicTables = [
  'profiles',
  'addresses',
  'orders',
  'order_events',
  'products',
  'product_overrides',
  'store_settings',
  'admins',
  'feedback',
  'admin_actions',
  'password_resets',
  'auth_rate_limits',
];

await mkdir(dataDir, { recursive: true });
await mkdir(storageDir, { recursive: true });

const counts = {};

for (const table of publicTables) {
  const rows = await query(`select * from public.${table}`);
  await writeFile(join(dataDir, `${table}.json`), JSON.stringify(rows, null, 2));
  counts[table] = rows.length;
  console.log(`exported public.${table}: ${rows.length}`);
}

// auth.users: only the columns the local schema recreates. Keeping the bcrypt
// hashes means existing customer passwords still work locally.
const authColumns = await query(`
  select column_name
  from information_schema.columns
  where table_schema = 'auth' and table_name = 'users'
`);
const available = new Set(authColumns.map((c) => c.column_name));
const wanted = [
  'id', 'aud', 'role', 'email', 'encrypted_password', 'email_confirmed_at',
  'phone', 'phone_confirmed_at', 'confirmed_at', 'last_sign_in_at',
  'raw_app_meta_data', 'raw_user_meta_data', 'is_super_admin',
  'created_at', 'updated_at', 'banned_until', 'deleted_at',
];
const authSelect = wanted.filter((c) => available.has(c));
const authUsers = await query(`select ${authSelect.join(', ')} from auth.users order by created_at`);
await writeFile(join(dataDir, 'auth_users.json'), JSON.stringify(authUsers, null, 2));
counts['auth.users'] = authUsers.length;
console.log(`exported auth.users: ${authUsers.length}`);

const buckets = await query(
  'select id, name, public, file_size_limit, allowed_mime_types from storage.buckets order by id',
);
await writeFile(join(dataDir, '_buckets.json'), JSON.stringify(buckets, null, 2));

const objects = await query(`
  select bucket_id, name, metadata, created_at, updated_at, last_accessed_at
  from storage.objects
  order by bucket_id, name
`);
await writeFile(join(dataDir, '_storage_objects.json'), JSON.stringify(objects, null, 2));
console.log(`storage objects listed: ${objects.length}`);

await writeFile(
  join(dataDir, '_meta.json'),
  JSON.stringify(
    {
      sourceUrl,
      projectRef: ref,
      exportedAt: new Date().toISOString(),
      counts,
      storageObjects: objects.length,
      buckets,
    },
    null,
    2,
  ),
);

const serviceKey = await apiKeys();
const encoded = (p) => p.split('/').map(encodeURIComponent).join('/');
let downloaded = 0;
let skipped = 0;
let failed = 0;

async function download(object) {
  const target = join(storageDir, object.bucket_id, object.name);
  if (!force) {
    try {
      const s = await stat(target);
      if (s.size > 0) {
        skipped += 1;
        return;
      }
    } catch {
      /* not there yet */
    }
  }

  const url = `${sourceUrl}/storage/v1/object/${encodeURIComponent(object.bucket_id)}/${encoded(object.name)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
  });
  if (!res.ok) {
    failed += 1;
    console.error(`FAIL ${object.bucket_id}/${object.name}: ${res.status}`);
    return;
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  downloaded += 1;
}

const queue = [...objects];
const workers = Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const object = queue.shift();
    if (object) await download(object);
  }
});
await Promise.all(workers);

console.log(`storage: ${downloaded} downloaded, ${skipped} already present, ${failed} failed`);
console.log(`\nExport complete: ${join(root, 'local', 'data')}`);
