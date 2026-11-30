import pg from 'pg';
import { env } from './env.mjs';

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Vercel creates one pool per warm instance; keeping it small avoids
  // exhausting Neon's connection limit during a traffic burst.
  max: env.VERCEL ? 1 : 5,
  // A 1s idle timeout drops the Neon connection between nearly every request,
  // making cold starts much more frequent. Keep warm instances connected longer.
  idleTimeoutMillis: env.VERCEL ? 30_000 : 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (error) => {
  console.error('Neon pool error:', error.message);
});

export function query(text, params) {
  return pool.query(text, params);
}

const tableCache = new Map();

/**
 * Column metadata for a public table, cached for the process lifetime.
 * The table name is validated against information_schema before it is ever
 * interpolated, and every identifier is quoted by the caller.
 */
export async function getTable(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) return null;
  if (tableCache.has(name)) return tableCache.get(name);

  const result = await query(
    `select column_name, data_type, udt_name
       from information_schema.columns
      where table_schema = 'public' and table_name = $1
      order by ordinal_position`,
    [name],
  );

  if (result.rowCount === 0) {
    tableCache.set(name, null);
    return null;
  }

  const columns = new Map();
  for (const row of result.rows) {
    columns.set(row.column_name, {
      dataType: row.data_type,
      udtName: row.udt_name,
    });
  }

  const pk = await query(
    `select a.attname
       from pg_index i
       join pg_attribute a
         on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = to_regclass($1) and i.indisprimary`,
    [`public.${name}`],
  );

  const table = {
    name,
    columns,
    columnNames: new Set(columns.keys()),
    primaryKey: pk.rows.map((r) => r.attname),
  };
  tableCache.set(name, table);
  return table;
}

export function isJsonColumn(table, column) {
  const type = table.columns.get(column);
  return type?.dataType === 'jsonb' || type?.dataType === 'json';
}

export function isArrayColumn(table, column) {
  return Boolean(table.columns.get(column)?.udtName?.startsWith('_'));
}
