/**
 * Verify that Neon matches the last Supabase export, including every image.
 *
 *   node scripts/verify-migration.mjs
 *
 * Writes local/CUTOVER_REPORT.md and local/data/_verification.json.
 * No secrets are written to either file.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { env, local } from '../local/env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const client = new pg.Client({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const dataFile = (table) => (table === 'auth.users' ? 'auth_users.json' : `${table}.json`);
const tables = [
  'auth.users',
  'profiles',
  'addresses',
  'products',
  'product_overrides',
  'store_settings',
  'admins',
  'orders',
  'order_events',
  'feedback',
  'admin_actions',
  'password_resets',
  'auth_rate_limits',
];

async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function count(table) {
  const [schema, name] = table.includes('.') ? table.split('.') : ['public', table];
  const { rows } = await client.query(`select count(*)::int as n from "${schema}"."${name}"`);
  return Number(rows[0].n);
}

try {
  await client.connect();

  const meta = (await readJson(join(local.dataDir, '_meta.json'), {})) ?? {};
  const storageReport = (await readJson(join(local.dataDir, '_storage_import_report.json'), {})) ?? {};
  const expectedBase = (env.PUBLIC_BACKEND_URL || env.LOCAL_SUPABASE_URL || local.supabaseUrl).replace(/\/+$/, '');
  const sourceUrl = String(meta.sourceUrl ?? '').replace(/\/+$/, '');

  const rowChecks = [];
  for (const table of tables) {
    const expectedRows = (await readJson(join(local.dataDir, dataFile(table)), [])) ?? [];
    const actual = await count(table);
    const expected = table === 'store_settings' ? 1 : expectedRows.length;
    rowChecks.push({
      table,
      expected,
      actual,
      ok: table === 'store_settings' ? actual === 1 : actual >= expected,
    });
  }

  const replacementColumns = [
    ['public.products', 'images'],
    ['public.products', 'image_url'],
    ['public.products', 'description'],
    ['public.store_settings', 'content'],
    ['public.orders', 'items'],
    ['public.orders', 'shipping_address'],
    ['public.order_events', 'detail'],
    ['public.admin_actions', 'detail'],
    ['public.profiles', 'avatar_url'],
  ];

  let oldUrlRows = 0;
  if (sourceUrl) {
    for (const [table, column] of replacementColumns) {
      const { rows } = await client.query(
        `select count(*)::int as n from ${table} where "${column}"::text like '%' || $1 || '%'`,
        [sourceUrl],
      );
      oldUrlRows += Number(rows[0].n);
    }
  }

  const imageRows = await client.query(
    "select count(*)::int as n from public.products where images::text like '%' || $1 || '%'",
    [`${expectedBase}/storage/v1/object/public/`],
  );
  const productsWithImages = Number(imageRows.rows[0].n);

  const storageDb = await client.query(
    `select bucket, count(*)::int as objects, sum(octet_length(bytes))::bigint as bytes
       from public.storage_objects group by bucket order by bucket`,
  );
  const storageDbRows = storageDb.rows.map((r) => ({
    bucket: r.bucket,
    objects: Number(r.objects),
    bytes: Number(r.bytes),
  }));

  const expectedObjects = Array.isArray(storageReport.objects) ? storageReport.objects : [];
  let hashMatches = 0;
  let hashMismatches = 0;
  let missingObjects = 0;
  for (const object of expectedObjects) {
    const result = await client.query(
      'select encode(digest(bytes, \'sha256\'), \'hex\') as hash from public.storage_objects where bucket = $1 and name = $2',
      [object.bucket, object.name],
    );
    const actual = result.rows[0]?.hash;
    if (!actual) missingObjects += 1;
    else if (actual === object.sha256) hashMatches += 1;
    else hashMismatches += 1;
  }

  const ok = rowChecks.every((r) => r.ok)
    && oldUrlRows === 0
    && missingObjects === 0
    && hashMismatches === 0
    && expectedObjects.length === storageDbRows.reduce((s, r) => s + r.objects, 0);

  const report = {
    generatedAt: new Date().toISOString(),
    ok,
    sourceUrl,
    publicBackendUrl: expectedBase,
    rowChecks,
    storage: {
      expectedObjects: expectedObjects.length,
      databaseObjects: storageDbRows.reduce((s, r) => s + r.objects, 0),
      expectedBytes: expectedObjects.reduce((s, o) => s + Number(o.bytes || 0), 0),
      databaseBytes: storageDbRows.reduce((s, r) => s + r.bytes, 0),
      perBucket: storageDbRows,
      hashMatches,
      hashMismatches,
      missingObjects,
    },
    imageUrls: {
      productsUsingPublicBackend: productsWithImages,
      rowsStillUsingSupabaseUrl: oldUrlRows,
    },
  };

  await writeFile(join(local.dataDir, '_verification.json'), JSON.stringify(report, null, 2));

  const lines = [
    '# Neon cutover verification',
    '',
    `Generated: ${report.generatedAt}`,
    `Result: **${ok ? 'PASS' : 'FAIL'}**`,
    '',
    '## Database rows',
    '',
    '| Table | Export | Neon | Status |',
    '|---|---:|---:|---|',
    ...rowChecks.map((r) => `| ${r.table} | ${r.expected} | ${r.actual} | ${r.ok ? 'ok' : 'BAD'} |`),
    '',
    '## Storage',
    '',
    `- Objects in export: ${report.storage.expectedObjects}`,
    `- Objects in Neon: ${report.storage.databaseObjects}`,
    `- Bytes in export: ${report.storage.expectedBytes}`,
    `- Bytes in Neon: ${report.storage.databaseBytes}`,
    `- SHA-256 matches: ${hashMatches}`,
    `- SHA-256 mismatches: ${hashMismatches}`,
    `- Missing objects: ${missingObjects}`,
    '',
    '| Bucket | Objects | Bytes |',
    '|---|---:|---:|',
    ...storageDbRows.map((r) => `| ${r.bucket} | ${r.objects} | ${r.bytes} |`),
    '',
    '## Image URLs',
    '',
    `- Public backend base: ${expectedBase}`,
    `- Products with public-backend image URLs: ${productsWithImages}`,
    `- Rows still containing the old Supabase URL: ${oldUrlRows}`,
    '',
  ];

  await writeFile(join(root, 'local', 'CUTOVER_REPORT.md'), lines.join('\n'));
  console.log(`verification: ${ok ? 'PASS' : 'FAIL'}`);
  console.log(`report: ${join(root, 'local', 'CUTOVER_REPORT.md')}`);
  if (!ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
