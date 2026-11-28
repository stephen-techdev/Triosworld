/**
 * Load exported Supabase Storage files into Neon's public.storage_objects.
 *
 *   node scripts/import-neon-storage.mjs
 *
 * The files come from scripts/export-supabase.mjs and remain on disk as a
 * backup. Nothing here touches Supabase; it only writes DATABASE_URL.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { env, local } from '../local/env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUCKETS = {
  'product-images': true,
  'product-images-opt': true,
  'product-images-originals': false,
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

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
  connectionTimeoutMillis: 20_000,
  idleTimeoutMillis: 1_000,
});

pool.on('error', (error) => {
  console.error(`storage pool: ${error.message}`);
});

async function run(sql, params) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await pool.query(sql, params);
    } catch (error) {
      lastError = error;
      const retryable = ['ECONNRESET', 'ECONNEND', 'ETIMEDOUT', '08006', '08003'].includes(error.code);
      if (!retryable || attempt === 4) throw error;
      await delay(500 * (attempt + 1));
    }
  }
  throw lastError;
}

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

try {
  await run('select 1');
  console.log('connected to Neon');

  const files = [];
  for (const [bucket, isPublic] of Object.entries(BUCKETS)) {
    const base = join(local.storageDir, bucket);
    let present = false;
    try {
      present = (await stat(base)).isDirectory();
    } catch {
      present = false;
    }
    if (!present) {
      console.log(`bucket ${bucket}: missing local export directory`);
      continue;
    }
    for await (const file of walk(base)) {
      const bytes = await readFile(file);
      if (bytes.length === 0) continue;
      files.push({
        bucket,
        name: relative(base, file).split('\\').join('/'),
        bytes,
        contentType: MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        isPublic,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
  }

  let inserted = 0;
  for (const file of files) {
    const result = await run(
      `insert into public.storage_objects (bucket, name, bytes, content_type, is_public, created_at, updated_at)
       values ($1, $2, $3, $4, $5, now(), now())
       on conflict (bucket, name) do update
         set bytes = excluded.bytes,
             content_type = excluded.content_type,
             is_public = excluded.is_public,
             updated_at = now()
       returning (xmax = 0) as inserted`,
      [file.bucket, file.name, file.bytes, file.contentType, file.isPublic],
    );
    if (result.rows[0]?.inserted) inserted += 1;
  }

  const counts = await run(
    `select bucket, count(*)::int as objects, sum(octet_length(bytes))::bigint as bytes
       from public.storage_objects group by bucket order by bucket`,
  );

  const report = {
    generatedAt: new Date().toISOString(),
    filesScanned: files.length,
    newlyInserted: inserted,
    totalBytes: files.reduce((sum, f) => sum + f.bytes.length, 0),
    perBucket: counts.rows.map((r) => ({
      bucket: r.bucket,
      objects: Number(r.objects),
      bytes: Number(r.bytes),
    })),
    objects: files.map((f) => ({
      bucket: f.bucket,
      name: f.name,
      bytes: f.bytes.length,
      sha256: f.sha256,
      contentType: f.contentType,
      isPublic: f.isPublic,
    })),
  };

  const reportPath = join(local.dataDir, '_storage_import_report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(`storage import: ${files.length} files, ${inserted} new rows, ${report.totalBytes} bytes`);
  for (const row of report.perBucket) {
    console.log(`  ${row.bucket}: ${row.objects} objects, ${row.bytes} bytes`);
  }
  console.log(`report: ${reportPath}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => undefined);
}
