import fs from 'node:fs';
import { Pool } from 'pg';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';

function loadEnv(file) {
  const env = { ...process.env };
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

const env = loadEnv('.env.neon.local');
const required = ['DATABASE_URL', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];
for (const key of required) {
  if (!env[key]) {
    console.error(`Missing ${key}. Add it to .env.neon.local or the environment.`);
    process.exit(1);
  }
}

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const client = new S3Client({
  region: 'auto',
  endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

const { rows } = await pool.query(
  'select bucket, name, bytes, content_type from public.storage_objects order by bucket, name'
);

console.log(`Found ${rows.length} Neon storage objects to migrate.`);

let uploaded = 0;
let skipped = 0;
let failed = 0;
const concurrency = 8;
const queue = [...rows];

async function worker() {
  while (queue.length) {
    const row = queue.shift();
    const key = `${row.bucket}/${row.name}`;
    const bytes = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
    try {
      try {
        await client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
        skipped += 1;
      } catch (error) {
        if (error?.name !== 'NotFound' && error?.$metadata?.httpStatusCode !== 404) throw error;
        await client.send(
          new PutObjectCommand({
            Bucket: env.R2_BUCKET,
            Key: key,
            Body: bytes,
            ContentType: row.content_type || 'application/octet-stream',
            ContentLength: bytes.length,
          })
        );
        uploaded += 1;
      }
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

console.log(`Migration complete: ${uploaded} uploaded, ${skipped} already present, ${failed} failed.`);

if (failed > 0) {
  await pool.end();
  process.exit(1);
}

await pool.end();
