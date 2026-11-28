/**
 * Apply the local schema to Neon and import the exported Supabase rows.
 *
 *   node scripts/import-neon.mjs            # fill empty tables, keep local data
 *   node scripts/import-neon.mjs --fresh    # wipe imported tables first
 *
 * The export is produced by scripts/export-supabase.mjs. Nothing here touches
 * Supabase; it only writes to DATABASE_URL from .env.neon.local.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { env, local } from '../local/env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fresh = process.argv.includes('--fresh');

const client = new pg.Client({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const quote = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;

const importOrder = [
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

const dataFile = {
  'auth.users': 'auth_users.json',
};

async function readRows(name) {
  const file = join(local.dataDir, dataFile[name] ?? `${name}.json`);
  try {
    const rows = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function tableColumns(schema, table) {
  const res = await client.query(
    `select column_name from information_schema.columns
     where table_schema = $1 and table_name = $2 order by ordinal_position`,
    [schema, table],
  );
  return new Set(res.rows.map((r) => r.column_name));
}

async function count(table) {
  const [schema, name] = table.includes('.') ? table.split('.') : ['public', table];
  const res = await client.query(`select count(*)::int as n from ${quote(schema)}.${quote(name)}`);
  return res.rows[0].n;
}

function cleanRows(rows, columns) {
  return rows.map((row) => {
    const out = {};
    for (const key of Object.keys(row)) {
      if (columns.has(key)) out[key] = row[key];
    }
    return out;
  });
}

async function insertRows(table, rows, { upsert = false } = {}) {
  if (rows.length === 0) return 0;

  const [schema, name] = table.includes('.') ? table.split('.') : ['public', table];
  const columns = await tableColumns(schema, name);
  const cleaned = cleanRows(rows, columns);
  const keys = Object.keys(cleaned[0]);
  const columnList = keys.map(quote).join(', ');

  let conflict = 'on conflict do nothing';
  let update = '';
  if (upsert) {
    conflict = 'on conflict (id) do update set ';
    update = keys
      .filter((k) => k !== 'id')
      .map((k) => `${quote(k)} = excluded.${quote(k)}`)
      .join(', ');
    if (!update) conflict = 'on conflict (id) do nothing';
    else conflict += update;
  }

  const sql = `
    insert into ${quote(schema)}.${quote(name)} (${columnList})
    select ${columnList}
    from jsonb_populate_recordset(null::${quote(schema)}.${quote(name)}, $1::jsonb)
    ${conflict}
  `;

  await client.query(sql, [JSON.stringify(cleaned)]);
  return cleaned.length;
}

try {
  await client.connect();
  console.log('connected to Neon');

  const schemaSql = await readFile(join(root, 'local', 'schema.sql'), 'utf8');
  await client.query(schemaSql);
  console.log('schema applied');

  if (fresh) {
    await client.query(`
      truncate table
        public.auth_rate_limits,
        public.password_resets,
        public.admin_actions,
        public.feedback,
        public.order_events,
        public.orders,
        public.admins,
        public.store_settings,
        public.product_overrides,
        public.products,
        public.addresses,
        public.profiles,
        public.storage_objects,
        auth.refresh_tokens,
        auth.users
      cascade
    `);
    console.log('existing local rows cleared (--fresh)');
  }

  for (const table of importOrder) {
    const rows = await readRows(table);
    const existing = await count(table);

    if (rows.length === 0) {
      console.log(`skip ${table}: export is empty`);
      continue;
    }

    if (table === 'store_settings') {
      // The schema seeds one row. Importing the production row must update it,
      // not be skipped by the singleton.
      await insertRows(table, rows, { upsert: true });
      console.log(`imported ${table}: ${rows.length} (upserted)`);
      continue;
    }

    if (existing > 0) {
      console.log(`skip ${table}: ${existing} local rows already present`);
      continue;
    }

    await insertRows(table, rows);
    console.log(`imported ${table}: ${rows.length}`);
  }

  // ---------------------------------------------------------------------
  // Point stored image URLs at the local gateway.
  // ---------------------------------------------------------------------
  let meta = {};
  try {
    meta = JSON.parse(await readFile(join(local.dataDir, '_meta.json'), 'utf8'));
  } catch {
    /* optional */
  }

  const oldBases = new Set(
    [
      meta.sourceUrl,
      meta.sourceUrl?.replace('https://', 'http://'),
    ].filter(Boolean),
  );
  // In hosted mode this is the real site origin (same-origin gateway), so all
  // imported image URLs work without Supabase Storage.
  const newBase = (env.PUBLIC_BACKEND_URL || env.LOCAL_SUPABASE_URL || local.supabaseUrl).replace(/\/+$/, '');

  let rewritten = 0;
  for (const oldBase of oldBases) {
    const replacements = [
      ['public.products', 'images', 'jsonb'],
      ['public.products', 'image_url', 'text'],
      ['public.products', 'description', 'text'],
      ['public.store_settings', 'content', 'jsonb'],
      ['public.orders', 'items', 'jsonb'],
      ['public.orders', 'shipping_address', 'jsonb'],
      ['public.order_events', 'detail', 'jsonb'],
      ['public.admin_actions', 'detail', 'jsonb'],
      ['public.profiles', 'avatar_url', 'text'],
    ];

    for (const [table, column, kind] of replacements) {
      const result = await client.query(
        kind === 'jsonb'
          ? `update ${table}
                set ${quote(column)} = replace(${quote(column)}::text, $1, $2)::jsonb
              where ${quote(column)}::text like '%' || $1 || '%'`
          : `update ${table}
                set ${quote(column)} = replace(${quote(column)}, $1, $2)
              where ${quote(column)} like '%' || $1 || '%'`,
        [oldBase, newBase],
      );
      rewritten += result.rowCount ?? 0;
    }
  }
  console.log(`rewrote image URLs in ${rewritten} row/column updates`);

  // ---------------------------------------------------------------------
  // Verify the imported counts.
  // ---------------------------------------------------------------------
  console.log('\nlocal counts:');
  let mismatch = 0;
  for (const table of importOrder) {
    const rows = await readRows(table);
    const n = await count(table);
    const expected = rows.length;
    const ok = table === 'store_settings' ? n === 1 : n >= expected;
    if (!ok) mismatch += 1;
    console.log(`  ${ok ? 'ok  ' : 'BAD '} ${table}: ${n} (export ${expected})`);
  }

  const images = await client.query(
    "select images->>0 as first_image from public.products where jsonb_array_length(images) > 0 order by created_at desc limit 1",
  );
  if (images.rows[0]?.first_image) {
    console.log(`\nsample image URL: ${images.rows[0].first_image}`);
  }

  if (mismatch > 0) {
    console.error(`\n${mismatch} table(s) did not import completely.`);
    process.exitCode = 1;
  } else {
    console.log('\nImport complete.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
